import type { CardData, HttpClient, HttpResult } from '../../types.js'
import { isHostAllowed, validateSafeUrl } from '../http.js'
import { DEFAULT_AUTO_DELETE_DELAY_MS, DownloadWorkspace, MediaDownloadError } from './cleanup.js'
import {
  DEFAULT_MAX_DURATION_SECONDS, DEFAULT_MAX_FILE_SIZE_BYTES, checkDuration, fetchMedia,
  knownDuration, mp4Duration, positiveLimit, requireMp4, writeMedia,
} from './transfer.js'

const XHS_REFERER = 'https://www.xiaohongshu.com/'
const XHS_COOKIE_HOSTS = ['.xiaohongshu.com', '.xhscdn.com']
const DOUYIN_REFERER = 'https://www.douyin.com/'
const MAX_IMAGES = 9
const MAX_LIVE_PHOTOS = 4
const MAX_IMAGE_BYTES = 10 * 1024 ** 2
const MAX_LIVE_VIDEO_BYTES = 30 * 1024 ** 2
const IMAGE_EXTENSIONS = new Map([
  ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'],
  ['image/gif', '.gif'], ['image/avif', '.avif'], ['image/heic', '.heic'],
])

export interface ExternalMediaOptions {
  xiaohongshuCookie?: string | null
  maxDurationSeconds?: number
  maxFileSizeBytes?: number
  autoDeleteDelayMs?: number
}

export interface ExternalMediaRequest {
  signal?: AbortSignal
  maxDurationSeconds?: number
  maxFileSizeBytes?: number
}

export interface LivePhotoFiles { coverPath: string; videoPath: string }
export interface ExternalMediaFailure { index: number; error: unknown }

export type ExternalMediaDownloadResult = (
  | { kind: 'video'; filePath: string }
  | { kind: 'images'; filePaths: readonly string[]; failures: readonly ExternalMediaFailure[] }
  | { kind: 'livePhotos'; groups: readonly LivePhotoFiles[]; failures: readonly ExternalMediaFailure[] }
) & { scheduleDelete(): void }

type ExternalCard = Pick<CardData, 'type' | 'media' | 'images' | 'duration'>

type ExternalSources =
  | { kind: 'video'; urls: string[]; xhs: boolean }
  | { kind: 'images'; urls: string[] }
  | { kind: 'livePhotos'; groups: { poster: string; url: string }[] }

function mediaSources(card: ExternalCard): ExternalSources | undefined {
  const media = card.media ?? []
  if (card.type === 'xhs_video' || card.type === 'xhs_note' || card.type === 'douyin_video') {
    const urls = media.filter(item => item.type === 'video').map(item => item.url)
    if (urls.length) return { kind: 'video', urls, xhs: card.type !== 'douyin_video' }
  }
  if (card.type === 'douyin_live_photo' || card.type === 'douyin_note' || card.type === 'douyin') {
    const groups = media.flatMap(item => item.type === 'live_photo' && item.poster ? [{ poster: item.poster, url: item.url }] : [])
    if (groups.length) return { kind: 'livePhotos', groups: groups.slice(0, MAX_LIVE_PHOTOS) }
    const images = media.filter(item => item.type === 'image').map(item => item.url)
    const urls = images.length ? images : card.images?.map(image => image.url) ?? []
    if (urls.length) return { kind: 'images', urls: [...new Set(urls)].slice(0, MAX_IMAGES) }
  }
}

function imageExtension({ headers, body }: HttpResult): string {
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return '.jpg'
  if (body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return '.png'
  if (body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP') return '.webp'
  if (['GIF87a', 'GIF89a'].includes(body.toString('ascii', 0, 6))) return '.gif'
  const type = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  const extension = type && IMAGE_EXTENSIONS.get(type)
  if (!extension) throw new MediaDownloadError('INVALID_MEDIA', 'Expected a supported image media response')
  return extension
}

/** Downloads files for the caller to upload using the host transport. */
export class ExternalMediaDownloader {
  constructor(private readonly http: HttpClient, readonly workspace: DownloadWorkspace, private readonly options: ExternalMediaOptions = {}) {}

  async download(card: ExternalCard, request: ExternalMediaRequest = {}): Promise<ExternalMediaDownloadResult | undefined> {
    const sources = mediaSources(card)
    if (!sources) return
    const maxDurationSeconds = positiveLimit(request.maxDurationSeconds ?? this.options.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS, 'video duration limit')
    const maxFileSizeBytes = positiveLimit(request.maxFileSizeBytes ?? this.options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES, 'video file size limit')
    const declaredDuration = knownDuration(card.duration)
    if (sources.kind === 'video' && declaredDuration) checkDuration(declaredDuration, maxDurationSeconds)

    return this.workspace.run(async (allocate, signal) => {
      const keep: string[] = []
      const scheduleDelete = () => {
        for (const path of keep) this.workspace.scheduleDelete(path, this.options.autoDeleteDelayMs ?? DEFAULT_AUTO_DELETE_DELAY_MS)
      }
      const save = async (body: Buffer, extension: string) => {
        const path = allocate(extension)
        await writeMedia(path, body, signal)
        keep.push(path)
        return path
      }
      const douyin = { headers: { Referer: DOUYIN_REFERER }, signal }
      const fetchImage = async (url: string) => {
        const image = await fetchMedia(this.http, [url], { ...douyin, maxBytes: MAX_IMAGE_BYTES })
        return { body: image.body, extension: imageExtension(image) }
      }
      const failures: ExternalMediaFailure[] = []
      const attempt = async <T>(index: number, load: () => Promise<T>): Promise<T | undefined> => {
        try { return await load() }
        catch (error) {
          signal.throwIfAborted()
          failures.push({ index, error })
        }
      }

      let value: ExternalMediaDownloadResult
      if (sources.kind === 'video') {
        const media = await this.downloadVideo(sources, maxFileSizeBytes, signal, body => {
          requireMp4(body)
          const duration = Math.max(declaredDuration ?? 0, mp4Duration(body) ?? 0)
          if (!duration) throw new MediaDownloadError('DURATION_UNKNOWN', 'External video duration is unavailable')
          checkDuration(duration, maxDurationSeconds)
        })
        const filePath = await save(media.body, '.mp4')
        value = { kind: 'video', filePath, scheduleDelete }
      } else if (sources.kind === 'images') {
        for (const [index, url] of sources.urls.entries()) {
          const image = await attempt(index, () => fetchImage(url))
          if (image) await save(image.body, image.extension)
        }
        value = { kind: 'images', filePaths: [...keep], failures, scheduleDelete }
      } else {
        const groups: LivePhotoFiles[] = []
        for (const [index, { poster, url }] of sources.groups.entries()) {
          const pair = await attempt(index, async () => {
            const cover = await fetchImage(poster)
            const motion = await fetchMedia(this.http, [url], { ...douyin, maxBytes: MAX_LIVE_VIDEO_BYTES }, ({ body }) => requireMp4(body))
            return { cover, motion }
          })
          if (!pair) continue
          const coverPath = await save(pair.cover.body, pair.cover.extension)
          const videoPath = await save(pair.motion.body, '.mp4')
          groups.push({ coverPath, videoPath })
        }
        value = { kind: 'livePhotos', groups, failures, scheduleDelete }
      }
      if (!keep.length) {
        if (failures.length === 1) throw failures[0].error
        throw new AggregateError(failures.map(failure => failure.error), 'No external media could be downloaded')
      }
      return { value, keep }
    }, request.signal)
  }

  private async downloadVideo(sources: Extract<ExternalSources, { kind: 'video' }>, maxBytes: number, signal: AbortSignal, validate: (body: Buffer) => void): Promise<HttpResult> {
    const { xhs, urls } = sources
    const headers: Record<string, string> = { Referer: xhs ? XHS_REFERER : DOUYIN_REFERER }
    const cookie = xhs ? this.options.xiaohongshuCookie : undefined
    // Cookie scope is determined from each initial URL. SafeHttpClient strips it on cross-origin redirects.
    const headersForUrl = (url: string) => {
      if (!cookie) return headers
      const { hostname, parsed } = validateSafeUrl(url)
      return parsed.protocol === 'https:' && isHostAllowed(hostname, XHS_COOKIE_HOSTS) ? { ...headers, Cookie: cookie } : headers
    }
    return fetchMedia(this.http, urls, { headers: headersForUrl, maxBytes, signal }, ({ body }) => validate(body))
  }
}
