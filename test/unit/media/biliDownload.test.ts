import { mkdir, readFile, readdir, truncate, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BiliVideoDownloader, DEFAULT_DOWNLOAD_QUOTA_BYTES, getLowerResolutions } from '../../../src/core/media/index.js'
import type { FfmpegRunner, VideoDownloadOptions } from '../../../src/core/media/index.js'
import { NetworkError } from '../../../src/core/http.js'
import { httpMock, mp4, response, temporaryStorage } from './fixtures.js'

const bvid = 'BV1xx411c7mD'
const video = 'https://video.bilivideo.com/main'
const backup = 'https://backup.bilivideo.com/main'
const audio = 'https://audio.bilivideo.com/main'
const single = 'https://video.bilivideo.com/single'
const cookies = { get: vi.fn(async () => ({ cookie: 'sid=test-bili-media', refreshToken: null })) }
const request = { bvid, channelKey: 'group:one', cid: 100, durationSeconds: 35 }
const nav = { data: { wbi_img: { img_url: `https://i0.hdslb.com/bfs/wbi/${'a'.repeat(32)}.png`, sub_url: `https://i0.hdslb.com/bfs/wbi/${'b'.repeat(32)}.png` } } }
const progressive = { durl: [{ url: single }] }
const dash = { dash: {
  video: [
    { id: 120, codecid: 7, baseUrl: 'https://video.bilivideo.com/above-cap' },
    { id: 116, codecs: 'hev1.1.6.L153', baseUrl: 'https://video.bilivideo.com/hevc' },
    { id: 112, codecs: 'avc1.640028', baseUrl: video, backupUrl: [backup, backup] },
    { id: 80, codecid: 7, baseUrl: 'https://video.bilivideo.com/lower' },
  ],
  audio: [{ id: 30216, bandwidth: 64_000, baseUrl: 'https://audio.bilivideo.com/lower' }, { id: 30280, bandwidth: 192_000, base_url: audio }],
} }

function unavailable(): FfmpegRunner { return vi.fn(async () => { throw Object.assign(new Error('ffmpeg missing'), { code: 'ENOENT' }) }) }

function configuredHttp(play: (query: URLSearchParams) => object = () => progressive, view: object = { pages: [] }) {
  const http = httpMock()
  http.json.mockImplementation(async (raw: string) => {
    const url = new URL(raw)
    if (url.pathname.endsWith('/nav')) return nav
    if (url.pathname.endsWith('/view')) return { code: 0, data: view }
    if (url.pathname.endsWith('/playurl')) return { code: 0, data: play(url.searchParams) }
    throw new Error(`Unexpected request: ${url.pathname}`)
  })
  http.request.mockImplementation(async url => response(url, mp4()))
  return http
}

function playQueries(http: ReturnType<typeof configuredHttp>) {
  return http.json.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/playurl')).map(([url]) => new URL(url).searchParams)
}

let temp: Awaited<ReturnType<typeof temporaryStorage>>
let engine: BiliVideoDownloader | undefined
beforeEach(async () => { temp = await temporaryStorage() })
afterEach(async () => {
  await engine?.stop()
  await temp.remove()
  engine = undefined
  vi.useRealTimers()
})

function makeEngine(http: ReturnType<typeof configuredHttp>, options: Partial<VideoDownloadOptions> = {}, runner: FfmpegRunner = unavailable()) {
  engine = new BiliVideoDownloader(http, cookies, temp.storage, { enabled: true, ...options }, runner)
  return engine
}

describe('Bilibili media downloads', () => {
  it('signs playurl, fetches compatible DASH tracks from the primary and backup CDN, and muxes without re-encoding', async () => {
    const http = configuredHttp(() => dash)
    const bothTracks = Promise.withResolvers<void>()
    http.request.mockImplementation(async (url, options) => {
      expect(options?.headers).toEqual({ Referer: 'https://www.bilibili.com/' })
      if (url === video) throw new NetworkError('TIMEOUT', 'Primary timed out')
      if (url === audio) bothTracks.resolve()
      if (url === backup) await bothTracks.promise
      return response(url, mp4())
    })
    const ffmpeg = vi.fn<FfmpegRunner>(async args => {
      if (args[0] === '-version') return
      const inputs = args.flatMap((arg, index) => arg === '-i' ? [args[index + 1]] : [])
      expect(inputs.map(path => basename(path).split('.').slice(1).join('.'))).toEqual(['video.tmp', 'audio.tmp'])
      await Promise.all(inputs.map(async path => expect(await readFile(path)).toEqual(mp4())))
      expect(args.slice(-5, -1)).toEqual(['-c', 'copy', '-movflags', '+faststart'])
      await writeFile(args.at(-1)!, mp4(35))
    })
    const downloader = makeEngine(http, { resolution: '1080p+' }, ffmpeg)
    const result = await downloader.download(request)
    expect(result).toMatchObject({ bvid, resolution: '1080p+', pageIndex: 0, durationSeconds: 35, sizeBytes: mp4(35).length })
    const [query] = playQueries(http)
    expect(Object.fromEntries(query)).toMatchObject({ bvid, cid: '100', qn: '116', fnval: '16', w_rid: expect.stringMatching(/^[a-f\d]{32}$/) })
    expect(http.json).toHaveBeenCalledWith(expect.stringContaining('/x/player/wbi/playurl?'), expect.objectContaining({
      allowedHosts: ['api.bilibili.com'], headers: expect.objectContaining({ Cookie: 'sid=test-bili-media' }),
    }))
    expect(http.request.mock.calls.map(([url]) => url).sort()).toEqual([video, audio, backup].sort())
    expect(ffmpeg).toHaveBeenCalledTimes(2)
    expect(await readdir(await downloader.workspace.dir())).toEqual([basename(result.filePath)])
  })

  it.each([false, true])('requests a single progressive MP4 when DASH cannot be used (ffmpeg available: %s)', async available => {
    const http = configuredHttp(query => query.get('fnval') === '16' ? { dash: { video: [], audio: [] } } : progressive)
    const runner = available ? vi.fn<FfmpegRunner>(async () => {}) : unavailable()
    const downloader = makeEngine(http, { resolution: '480p' }, runner)
    const result = await downloader.download(request)
    expect(playQueries(http).map(q => [q.get('fnval'), q.get('qn')])).toEqual(available ? [['16', '32'], ['1', '32']] : [['1', '32']])
    expect(runner).toHaveBeenCalledTimes(1)
    expect(await readFile(result.filePath)).toEqual(mp4())
  })

  it('reports lower retry resolutions in descending order', () => {
    expect(getLowerResolutions('1080p+')).toEqual(['720p', '480p', '360p'])
    expect(getLowerResolutions('1080p')).toEqual(['720p', '480p', '360p'])
    expect(getLowerResolutions('720p')).toEqual(['480p', '360p'])
    expect(getLowerResolutions('480p')).toEqual(['360p'])
    expect(getLowerResolutions('360p')).toEqual([])
  })

  it('rejects disabled downloads and an overlong page before any API call', async () => {
    const http = configuredHttp()
    const downloader = makeEngine(http, { enabled: false })
    await expect(downloader.download(request)).rejects.toMatchObject({ code: 'DISABLED' })
    await expect(downloader.download({ ...request, enabled: true, durationSeconds: 601 })).rejects.toMatchObject({ code: 'DURATION_LIMIT' })
    expect(http.json).not.toHaveBeenCalled()
    expect(http.request).not.toHaveBeenCalled()
  })

  it('uses the playurl duration when view omitted it and denies transfers exceeding the limit', async () => {
    const http = configuredHttp(() => ({ ...progressive, timelength: 600_001 }), { duration: 800, pages: [{ page: 1, cid: 20 }, { page: 2, cid: 21 }] })
    await expect(makeEngine(http).download({ bvid, channelKey: 'p2', pageIndex: 1 })).rejects.toMatchObject({ code: 'DURATION_LIMIT' })
    expect(playQueries(http)[0].get('cid')).toBe('21')
    expect(http.request).not.toHaveBeenCalled()
  })

  it.each(['declared', 'network', 'actual'] as const)('rejects a progressive download beyond the %s size limit', async mode => {
    const http = configuredHttp(() => ({ durl: [{ url: single, size: mode === 'declared' ? 21 : undefined }] }))
    if (mode === 'network') http.request.mockRejectedValue(new NetworkError('RESPONSE_TOO_LARGE', 'Server body is too large'))
    const downloader = makeEngine(http, { maxFileSizeBytes: 19 })
    await expect(downloader.download(request)).rejects.toMatchObject({ code: 'FILE_SIZE_LIMIT' })
    expect(http.request).toHaveBeenCalledTimes(mode === 'declared' ? 0 : 1)
    expect(await downloader.workspace.getDownloadStats()).toEqual({ fileCount: 0, totalBytes: 0 })
  })

  it.each(['tracks', 'output', 'ffmpeg'] as const)('removes all DASH files after a %s failure', async mode => {
    const http = configuredHttp(() => dash)
    const runner = vi.fn<FfmpegRunner>(async args => {
      if (args[0] === '-version') return
      await writeFile(args.at(-1)!, mp4(35))
      if (mode === 'ffmpeg') throw new Error('Mux error')
    })
    const downloader = makeEngine(http, { resolution: '1080p+', maxFileSizeBytes: mode === 'tracks' ? 30 : 45 }, runner)
    await expect(downloader.download(request)).rejects.toMatchObject({ code: mode === 'ffmpeg' ? 'FFMPEG_FAILED' : 'FILE_SIZE_LIMIT' })
    expect(runner).toHaveBeenCalledTimes(mode === 'tracks' ? 1 : 2)
    expect(await readdir(await downloader.workspace.dir())).toEqual([])
  })

  it('rejects an incomplete progressive range and uses the backup URL', async () => {
    const http = configuredHttp(() => ({ durl: [{ url: single, backup_url: [backup] }] }))
    http.request.mockImplementation(async url => url === single
      ? response(url, mp4(), 206, { 'content-range': 'bytes 0-19/300' })
      : response(url, mp4()))
    await makeEngine(http).download(request)
    expect(http.request.mock.calls.map(([url]) => url)).toEqual([single, backup])
  })

  it('enforces the default 5 GiB preflight before requesting metadata', async () => {
    const http = configuredHttp()
    const downloader = makeEngine(http)
    const dir = await downloader.workspace.dir()
    await mkdir(dir)
    const file = join(dir, 'old.mp4')
    await writeFile(file, '')
    await truncate(file, DEFAULT_DOWNLOAD_QUOTA_BYTES)
    await expect(downloader.download(request)).rejects.toMatchObject({ code: 'DISK_QUOTA' })
    expect(http.json).not.toHaveBeenCalled()
  })

  it('limits concurrency, rejects duplicates and protects queued or running downloads from manual cleanup', async () => {
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const http = configuredHttp()
    http.request.mockImplementationOnce(async url => { await first.promise; return response(url, mp4()) })
    http.request.mockImplementationOnce(async url => { await second.promise; return response(url, mp4()) })
    const downloader = makeEngine(http, { maxConcurrency: 1 })
    const one = downloader.download(request)
    const two = downloader.download({ ...request, pageIndex: 1, cid: 101 })
    await expect(downloader.download(request)).rejects.toMatchObject({ code: 'DUPLICATE' })
    await vi.waitFor(() => expect(http.request).toHaveBeenCalledTimes(1))
    await expect(downloader.workspace.cleanDownloads()).resolves.toEqual({ status: 'busy', activeTasksCount: 2 })
    first.resolve()
    await one
    await vi.waitFor(() => expect(http.request).toHaveBeenCalledTimes(2))
    second.resolve()
    await two
    expect(downloader.activeTasksCount).toBe(0)
  })

  it('cancels queued tasks and drains running HTTP tasks on stop', async () => {
    const entered = Promise.withResolvers<void>()
    const http = configuredHttp()
    http.request.mockImplementation(async (_url, options) => {
      const signal = options!.signal!
      entered.resolve()
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    const downloader = makeEngine(http, { maxConcurrency: 1 })
    const active = downloader.download(request)
    const controller = new AbortController()
    const queued = downloader.download({ ...request, channelKey: 'queued', signal: controller.signal })
    controller.abort(new Error('Caller cancelled'))
    await expect(queued).rejects.toThrow('Caller cancelled')
    await entered.promise
    const rejected = expect(active).rejects.toMatchObject({ code: 'STOPPED' })
    await downloader.stop()
    await rejected
    await expect(downloader.download(request)).rejects.toMatchObject({ code: 'STOPPED' })
    expect(downloader.activeTasksCount).toBe(0)
    expect(http.request).toHaveBeenCalledTimes(1)
    expect(await readdir(await downloader.workspace.dir())).toEqual([])
  })

  it('waits for the mux runner to close before removing inputs and partial output on stop', async () => {
    const entered = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const runner = vi.fn<FfmpegRunner>(async (args, signal) => {
      if (args[0] === '-version') return
      const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      await writeFile(args.at(-1)!, mp4())
      entered.resolve()
      await aborted
      await closed.promise
      signal.throwIfAborted()
    })
    const downloader = makeEngine(configuredHttp(() => dash), { resolution: '1080p+' }, runner)
    const task = downloader.download(request)
    await entered.promise
    const rejected = expect(task).rejects.toMatchObject({ code: 'STOPPED' })
    const stopped = downloader.stop()
    expect((await readdir(await downloader.workspace.dir())).length).toBe(3)
    closed.resolve()
    await stopped
    await rejected
    expect(await readdir(await downloader.workspace.dir())).toEqual([])
  })

  it('validates, records and retrieves pages per session while evicting the least-recently-used record', async () => {
    const http = configuredHttp()
    const downloader = makeEngine(http)
    const record = { bvid, title: 'Video', pages: [{ page: 1, cid: 100, part: 'One', duration: 80 }, { page: 2, cid: 101, part: 'Two', duration: 10 }] }
    downloader.recordRecentVideo('keep', record)
    downloader.recordRecentVideo('evict', record)
    for (let index = 0; index < 254; index++) downloader.recordRecentVideo(`session:${index}`, record)
    record.pages[1].cid = 400
    expect(downloader.getRecentVideo('keep')?.pages[1].cid).toBe(101)
    downloader.recordRecentVideo('new', record)
    expect(downloader.getRecentVideo('evict')).toBeUndefined()
    await expect(downloader.downloadRecent('keep', 3)).rejects.toMatchObject({ code: 'INVALID_PAGE' })
    await expect(downloader.downloadRecent('keep', 2)).resolves.toMatchObject({ pageIndex: 1, durationSeconds: 10 })
    expect(playQueries(http).map(query => query.get('cid'))).toEqual(['101'])
    expect(http.json.mock.calls.some(([url]) => url.includes('/view'))).toBe(false)
  })

  it('downloads the highest eligible resolution once across groups and deletes only after delivery is scheduled', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'clearInterval', 'clearTimeout'] })
    const http = configuredHttp()
    const downloader = makeEngine(http, { autoDeleteDelayMs: 50 })
    const result = await downloader.downloadForGroups(bvid, 0, [
      { channelKey: 'low', resolution: '360p' }, { channelKey: 'high', resolution: '720p' },
      { channelKey: 'short-only', resolution: '1080p+', maxDurationSeconds: 30 }, { channelKey: 'off', enabled: false },
    ], request)
    expect(result?.targets.map(target => target.channelKey)).toEqual(['low', 'high'])
    expect(result?.resolution).toBe('720p')
    expect(playQueries(http).map(query => query.get('qn'))).toEqual(['64'])
    expect(http.request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(await readFile(result!.filePath)).toEqual(mp4())
    result!.scheduleDelete()
    await vi.advanceTimersByTimeAsync(50)
    await vi.waitFor(async () => expect(await downloader.workspace.getDownloadStats()).toEqual({ fileCount: 0, totalBytes: 0 }))
  })

  it('reselects the group resolution if playurl reveals longer page duration', async () => {
    const http = configuredHttp(() => ({ ...progressive, timelength: 45_000 }))
    const result = await makeEngine(http).downloadForGroups(bvid, 0, [
      { channelKey: 'low', resolution: '360p' },
      { channelKey: 'high', resolution: '1080p+', maxDurationSeconds: 40 },
    ], request)
    expect(result?.targets.map(target => target.channelKey)).toEqual(['low'])
    expect(playQueries(http).map(query => query.get('qn'))).toEqual(['116', '16'])
    expect(http.request).toHaveBeenCalledTimes(1)
  })
})
