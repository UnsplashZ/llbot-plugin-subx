import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import type { CardVideoPage, HttpClient, StorageProvider } from '../../types.js'
import type { CredentialStore } from '../bilibili/credentials.js'
import { WbiClient } from '../bilibili/wbi.js'
import { DEFAULT_AUTO_DELETE_DELAY_MS, DownloadWorkspace, MediaDownloadError } from './cleanup.js'
import {
  DEFAULT_MAX_DURATION_SECONDS, DEFAULT_MAX_FILE_SIZE_BYTES, checkSize, fetchMedia,
  knownDuration, positiveLimit, requireMp4, writeMedia,
} from './transfer.js'

const QUALITY = { '360p': 16, '480p': 32, '720p': 64, '1080p': 80, '1080p+': 116 } as const
const FALLBACKS = ['720p', '480p', '360p'] as const
const API = 'https://api.bilibili.com'
const REFERER = 'https://www.bilibili.com/'
const RECENT_VIDEO_LIMIT = 256

export type VideoResolution = keyof typeof QUALITY

export interface VideoDownloadOptions {
  enabled: boolean
  resolution: VideoResolution
  maxDurationSeconds: number
  maxFileSizeBytes: number
  maxConcurrency: number
  autoDeleteDelayMs: number
}

export const DEFAULT_VIDEO_DOWNLOAD_OPTIONS: Readonly<VideoDownloadOptions> = Object.freeze({
  enabled: false,
  resolution: '1080p',
  maxDurationSeconds: DEFAULT_MAX_DURATION_SECONDS,
  maxFileSizeBytes: DEFAULT_MAX_FILE_SIZE_BYTES,
  maxConcurrency: 3,
  autoDeleteDelayMs: DEFAULT_AUTO_DELETE_DELAY_MS,
})

export function getLowerResolutions(current: VideoResolution): VideoResolution[] {
  return FALLBACKS.filter(resolution => QUALITY[resolution] < QUALITY[current])
}

export interface RecentVideo {
  bvid: string
  title: string
  pages: readonly CardVideoPage[]
}

export interface VideoDownloadTarget {
  channelKey: string
  enabled?: boolean
  resolution?: VideoResolution
  maxDurationSeconds?: number
}

export interface VideoDownloadDetails {
  /** CID and duration of the requested page, if already resolved by the caller. */
  cid?: number
  durationSeconds?: number
  maxFileSizeBytes?: number
  signal?: AbortSignal
}

export interface VideoDownloadRequest extends VideoDownloadTarget, VideoDownloadDetails {
  bvid: string
  /** Zero-based page index. */
  pageIndex?: number
}

export interface VideoDownloadResult {
  filePath: string
  sizeBytes: number
  durationSeconds: number
  bvid: string
  pageIndex: number
  /** Actual rendition, or the requested cap when the progressive API omits quality. */
  resolution: VideoResolution
  /** Call once the upload, or all fan-out uploads, have finished. */
  scheduleDelete(): void
}

export interface GroupVideoDownloadResult extends VideoDownloadResult {
  targets: readonly VideoDownloadTarget[]
}

export type FfmpegRunner = (args: readonly string[], signal: AbortSignal) => Promise<void>

const runFfmpeg: FfmpegRunner = (args, signal) => new Promise((resolve, reject) => {
  signal.throwIfAborted()
  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'], signal, killSignal: 'SIGKILL', windowsHide: true })
  let failure: Error | undefined
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1024) })
  child.on('error', error => { failure = error })
  // Abort emits an error before the child has exited. Wait for close before touching its output.
  child.once('close', code => {
    if (failure) reject(failure)
    else if (code !== 0) reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`))
    else resolve()
  })
})

interface BiliResponse<T> { code: number; data?: T }
interface VideoView { cid?: number; duration?: number; pages?: CardVideoPage[] }
interface StreamUrls {
  url?: string
  baseUrl?: string
  base_url?: string
  backupUrl?: string[] | string
  backup_url?: string[] | string
}
interface DashTrack extends StreamUrls { id: number; codecs?: string; codecid?: number; bandwidth?: number }
interface PlayUrl {
  quality?: number
  timelength?: number
  dash?: { video?: DashTrack[]; audio?: DashTrack[] }
  durl?: (StreamUrls & { size?: number })[]
}

type EffectiveTarget = Required<VideoDownloadTarget>

function streamUrls(stream: StreamUrls): string[] {
  const backup = stream.backupUrl ?? stream.backup_url
  return [stream.baseUrl ?? stream.base_url ?? stream.url, ...(Array.isArray(backup) ? backup : [backup])]
    .filter((url): url is string => typeof url === 'string' && !!url.trim())
}

function resolutionFor(quality: number): VideoResolution {
  if (quality >= 112) return '1080p+'
  if (quality >= 80) return '1080p'
  if (quality >= 64) return '720p'
  if (quality >= 32) return '480p'
  return '360p'
}

function chooseDash(data: PlayUrl, maxQuality: number) {
  const video = data.dash?.video?.filter(track => track.id > 0 && track.id <= maxQuality
    && (track.codecid === 7 || /^avc[13](?:\.|$)/i.test(track.codecs ?? '')) && streamUrls(track).length)
    .sort((a, b) => b.id - a.id || (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0]
  const audio = data.dash?.audio?.filter(track => streamUrls(track).length)
    .sort((a, b) => (b.bandwidth ?? b.id) - (a.bandwidth ?? a.id))[0]
  return video && audio ? { video, audio } : undefined
}

export class BiliVideoDownloader {
  readonly workspace: DownloadWorkspace
  private readonly options: VideoDownloadOptions
  private readonly wbi: WbiClient
  private readonly inFlight = new Set<string>()
  private readonly recent = new Map<string, RecentVideo>()
  private ffmpegAvailable?: Promise<boolean>

  constructor(
    private readonly http: HttpClient,
    private readonly credentials: Pick<CredentialStore, 'get'>,
    storage: StorageProvider,
    options: Partial<VideoDownloadOptions> = {},
    private readonly ffmpeg: FfmpegRunner = runFfmpeg,
  ) {
    this.options = { ...DEFAULT_VIDEO_DOWNLOAD_OPTIONS, ...options }
    this.workspace = new DownloadWorkspace(storage, { maxConcurrency: this.options.maxConcurrency })
    this.wbi = new WbiClient(http, async () => (await credentials.get()).cookie ?? '', this.workspace.signal)
  }

  get activeTasksCount(): number { return this.workspace.activeTasksCount }

  recordRecentVideo(sessionKey: string, video: RecentVideo): void {
    this.recent.delete(sessionKey)
    this.recent.set(sessionKey, structuredClone(video))
    if (this.recent.size > RECENT_VIDEO_LIMIT) this.recent.delete(this.recent.keys().next().value!)
  }

  getRecentVideo(sessionKey: string): RecentVideo | undefined {
    const video = this.recent.get(sessionKey)
    if (!video) return
    this.recent.delete(sessionKey)
    this.recent.set(sessionKey, video)
    return structuredClone(video)
  }

  async downloadRecent(sessionKey: string, pageNumber: number, options: Omit<VideoDownloadRequest, 'channelKey' | 'bvid' | 'pageIndex' | 'cid' | 'durationSeconds'> = {}): Promise<VideoDownloadResult> {
    const video = this.getRecentVideo(sessionKey)
    const page = video?.pages.find(entry => entry.page === pageNumber)
    if (!video || !page || !Number.isSafeInteger(pageNumber) || pageNumber < 1) {
      throw new MediaDownloadError('INVALID_PAGE', `No recent video page P${pageNumber} in this session`)
    }
    return this.download({ ...options, channelKey: sessionKey, bvid: video.bvid, pageIndex: pageNumber - 1,
      cid: page.cid, durationSeconds: page.duration })
  }

  async download(request: VideoDownloadRequest): Promise<VideoDownloadResult> {
    const [target] = this.effectiveTargets([request])
    if (!target) throw new MediaDownloadError('DISABLED', 'Video download is disabled for this channel')
    const result = await this.start(request.bvid, request.pageIndex ?? 0, [target], request)
    if (!result) throw new MediaDownloadError('DUPLICATE', 'Video page download is already in progress for this channel')
    return result
  }

  /** The caller fans out the returned file to the selected targets and then schedules deletion. */
  async downloadForGroups(bvid: string, pageIndex: number, targets: readonly VideoDownloadTarget[], details: VideoDownloadDetails = {}): Promise<GroupVideoDownloadResult | undefined> {
    return this.start(bvid, pageIndex, this.effectiveTargets(targets), details)
  }

  async stop(): Promise<void> { await this.workspace.stop() }

  private effectiveTargets(targets: readonly VideoDownloadTarget[]): EffectiveTarget[] {
    const enabled = new Map<string, EffectiveTarget>()
    for (const target of targets) {
      if (!(target.enabled ?? this.options.enabled)) continue
      const resolution = target.resolution ?? this.options.resolution
      if (!Object.hasOwn(QUALITY, resolution)) throw new RangeError('Invalid video resolution')
      const maxDurationSeconds = positiveLimit(target.maxDurationSeconds ?? this.options.maxDurationSeconds, 'video duration limit')
      enabled.set(target.channelKey, { channelKey: target.channelKey, enabled: true, resolution, maxDurationSeconds })
    }
    return [...enabled.values()]
  }

  private async start(bvid: string, pageIndex: number, targets: EffectiveTarget[], details: VideoDownloadDetails): Promise<GroupVideoDownloadResult | undefined> {
    this.workspace.signal.throwIfAborted()
    details.signal?.throwIfAborted()
    if (!/^BV[\da-z]{10}$/i.test(bvid) || !Number.isSafeInteger(pageIndex) || pageIndex < 0) {
      throw new MediaDownloadError('INVALID_PAGE', 'Invalid Bilibili video ID or page index')
    }
    const available = new Map<string, EffectiveTarget>()
    for (const target of targets) {
      const key = JSON.stringify([target.channelKey, bvid, pageIndex])
      if (!this.inFlight.has(key)) available.set(key, target)
    }
    if (!available.size) return
    const maxBytes = positiveLimit(details.maxFileSizeBytes ?? this.options.maxFileSizeBytes, 'video file size limit')
    for (const key of available.keys()) this.inFlight.add(key)
    try {
      return await this.workspace.run(async (allocate, signal) => {
        const suppliedDuration = knownDuration(details.durationSeconds)
        if (suppliedDuration) this.selectTargets([...available.values()], suppliedDuration)
        const { cookie } = await this.credentials.get()
        signal.throwIfAborted()
        const headers: Record<string, string> = { Referer: REFERER }
        if (cookie) headers.Cookie = cookie
        const page = await this.resolvePage(bvid, pageIndex, details, headers, signal)
        const selections = [...available.values()]
        let durationSeconds = page.duration ?? 0
        let { eligible, maxQuality } = this.selectTargets(selections, durationSeconds)
        const filePath = allocate('.mp4')
        const useDash = await this.detectFfmpeg()
        signal.throwIfAborted()
        const getStreams = async (dash: boolean) => {
          // Observed duration can only increase, so a reselection can only lower the cap.
          for (;;) {
            const data = await this.playUrl(bvid, page.cid, maxQuality, dash, headers, signal)
            durationSeconds = Math.max(durationSeconds, (knownDuration(data.timelength) ?? 0) / 1000)
            const selected = this.selectTargets(selections, durationSeconds)
            eligible = selected.eligible
            if (selected.maxQuality === maxQuality) return data
            maxQuality = selected.maxQuality
          }
        }
        let quality: number | undefined
        if (useDash) {
          const tracks = chooseDash(await getStreams(true), maxQuality)
          if (tracks) {
            if (!durationSeconds) throw new MediaDownloadError('DURATION_UNKNOWN', 'Bilibili page duration is unavailable')
            quality = tracks.video.id
            await this.mux(tracks, allocate, filePath, maxBytes, signal)
          }
        }
        if (quality === undefined) {
          const { durl, quality: progressiveQuality } = await getStreams(false)
          if (durl?.length !== 1 || (progressiveQuality !== undefined && progressiveQuality > maxQuality)) {
            throw new MediaDownloadError('NO_STREAMS', 'No single progressive MP4 stream at the permitted quality')
          }
          if (!durationSeconds) throw new MediaDownloadError('DURATION_UNKNOWN', 'Bilibili page duration is unavailable')
          checkSize(durl[0].size ?? 0, maxBytes)
          const media = await fetchMedia(this.http, streamUrls(durl[0]), { headers: { Referer: REFERER }, maxBytes, signal }, ({ body }) => requireMp4(body))
          await writeMedia(filePath, media.body, signal)
          quality = progressiveQuality ?? maxQuality
        }
        const { size: sizeBytes } = await stat(filePath)
        if (!sizeBytes) throw new MediaDownloadError('INVALID_MEDIA', 'Video output is empty')
        checkSize(sizeBytes, maxBytes)
        const value: GroupVideoDownloadResult = {
          filePath, sizeBytes, bvid, pageIndex, durationSeconds, resolution: resolutionFor(quality), targets: eligible,
          scheduleDelete: () => this.workspace.scheduleDelete(filePath, this.options.autoDeleteDelayMs),
        }
        return { value, keep: [filePath] }
      }, details.signal)
    } finally {
      for (const key of available.keys()) this.inFlight.delete(key)
    }
  }

  private selectTargets(targets: EffectiveTarget[], duration: number) {
    const eligible = targets.filter(target => duration <= target.maxDurationSeconds)
    if (!eligible.length) {
      const limit = Math.max(...targets.map(target => target.maxDurationSeconds))
      throw new MediaDownloadError('DURATION_LIMIT', `Video duration (${duration}s) exceeds ${limit}s`)
    }
    return { eligible, maxQuality: Math.max(...eligible.map(target => QUALITY[target.resolution])) }
  }

  private async resolvePage(bvid: string, pageIndex: number, details: VideoDownloadDetails, headers: Record<string, string>, signal: AbortSignal) {
    const { cid, durationSeconds } = details
    if (cid !== undefined && (!Number.isSafeInteger(cid) || cid <= 0)) throw new MediaDownloadError('INVALID_PAGE', 'Invalid Bilibili CID')
    const duration = knownDuration(durationSeconds)
    if (cid && duration) return { cid, duration }

    const data = await this.biliJson<VideoView>(`/x/web-interface/view?${new URLSearchParams({ bvid })}`, headers, signal)
    const page = data.pages?.find(entry => entry.page === pageIndex + 1)
    const resolvedCid = page?.cid ?? (!data.pages?.length && pageIndex === 0 ? data.cid : undefined)
    if (!resolvedCid || !Number.isSafeInteger(resolvedCid) || resolvedCid <= 0 || (cid !== undefined && cid !== resolvedCid)) {
      throw new MediaDownloadError('INVALID_PAGE', `Bilibili page P${pageIndex + 1} is unavailable for this video`)
    }
    return { cid: resolvedCid, duration: knownDuration(page?.duration) ?? (pageIndex === 0 && (data.pages?.length ?? 0) <= 1 ? knownDuration(data.duration) : undefined) ?? duration }
  }

  private async playUrl(bvid: string, cid: number, qn: number, dash: boolean, headers: Record<string, string>, signal: AbortSignal): Promise<PlayUrl> {
    const params = { bvid, cid, qn, fnver: 0, fnval: dash ? 16 : 1, fourk: 0 }
    const query = await this.wbi.sign(dash ? params : { ...params, platform: 'html5', high_quality: 1 })
    signal.throwIfAborted()
    return this.biliJson(`/x/player/wbi/playurl?${query}`, headers, signal)
  }

  private async biliJson<T>(path: string, headers: Record<string, string>, signal: AbortSignal): Promise<T> {
    const result = await this.http.json<BiliResponse<T>>(`${API}${path}`, { headers, allowedHosts: ['api.bilibili.com'], signal })
    signal.throwIfAborted()
    if (result.code !== 0 || !result.data) throw new MediaDownloadError('BILIBILI_API', `Bilibili ${path.split('?')[0]} returned code ${result.code}`)
    return result.data
  }

  private detectFfmpeg(): Promise<boolean> {
    return this.ffmpegAvailable ??= (async () => {
      try {
        await this.ffmpeg(['-version'], AbortSignal.any([this.workspace.signal, AbortSignal.timeout(3_000)]))
        return true
      } catch {
        this.workspace.signal.throwIfAborted()
        return false
      }
    })()
  }

  private async mux(tracks: { video: DashTrack; audio: DashTrack }, allocate: (extension: string) => string, output: string, maxBytes: number, signal: AbortSignal): Promise<void> {
    const video = allocate('.video.tmp')
    const audio = allocate('.audio.tmp')
    const cancelTracks = new AbortController()
    const trackSignal = AbortSignal.any([signal, cancelTracks.signal])
    const fetchTrack = async (track: DashTrack, path: string) => {
      const { body } = await fetchMedia(this.http, streamUrls(track), { headers: { Referer: REFERER }, maxBytes, signal: trackSignal }, ({ body }) => requireMp4(body))
      await writeMedia(path, body, trackSignal)
      return body.length
    }
    const downloads = [fetchTrack(tracks.video, video), fetchTrack(tracks.audio, audio)]
    try {
      const [videoBytes, audioBytes] = await Promise.all(downloads)
      checkSize(videoBytes + audioBytes, maxBytes)
    } catch (error) {
      cancelTracks.abort(error)
      await Promise.allSettled(downloads)
      signal.throwIfAborted()
      throw error
    }
    signal.throwIfAborted()
    try {
      // Force the ISO BMFF demuxer for remote inputs and prohibit network protocols.
      await this.ffmpeg(['-y', '-nostdin', '-f', 'mov', '-protocol_whitelist', 'file', '-i', video,
        '-f', 'mov', '-protocol_whitelist', 'file', '-i', audio, '-c', 'copy', '-movflags', '+faststart', output],
      AbortSignal.any([signal, AbortSignal.timeout(120_000)]))
    } catch (error) {
      signal.throwIfAborted()
      throw new MediaDownloadError('FFMPEG_FAILED', 'ffmpeg could not mux the Bilibili video', { cause: error })
    }
  }
}
