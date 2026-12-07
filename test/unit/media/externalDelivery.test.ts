import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DownloadWorkspace, ExternalMediaDownloader } from '../../../src/core/media/index.js'
import { NetworkError, SafeHttpClient } from '../../../src/core/http.js'
import type { CardData } from '../../../src/types.js'
import { httpMock, mp4, response, temporaryStorage } from './fixtures.js'

const host = 'https://media.douyinvod.com'
const clipUrl = `${host}/clip.mp4`
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
const emptyStats = { fileCount: 0, totalBytes: 0 }
const video = { type: 'douyin_video', media: [{ type: 'video', url: clipUrl }] } satisfies Pick<CardData, 'type' | 'media'>
const note = (count: number) => ({ type: 'douyin_note' as const, images: Array.from({ length: count }, (_, index) => ({ url: `${host}/image-${index}` })) })
const livePhoto = (count: number, type: 'douyin_live_photo' | 'douyin_note' = 'douyin_live_photo') => ({
  type, media: Array.from({ length: count }, (_, index) => ({ type: 'live_photo' as const, poster: `${host}/cover-${index}`, url: `${host}/motion-${index}` })),
})

let temp: Awaited<ReturnType<typeof temporaryStorage>>
let workspace: DownloadWorkspace
beforeEach(async () => {
  temp = await temporaryStorage()
  workspace = new DownloadWorkspace(temp.storage)
})
afterEach(async () => {
  await workspace.stop()
  await temp.remove()
})

describe('External media downloads', () => {
  it('downloads a Douyin MP4 and checks duration from the MP4 when missing from the card', async () => {
    const http = httpMock()
    http.request.mockResolvedValue(response(clipUrl, mp4(28)))
    const result = await new ExternalMediaDownloader(http, workspace).download(video)
    expect(result?.kind).toBe('video')
    expect(result?.kind === 'video' && await readFile(result.filePath)).toEqual(mp4(28))
    expect(http.request).toHaveBeenCalledWith(clipUrl, expect.objectContaining({
      headers: { Referer: 'https://www.douyin.com/' }, maxBytes: 100 * 1024 ** 2,
    }))
  })

  it('enforces duration before a known overlong transfer and verifies the MP4 time against parsed metadata', async () => {
    const http = httpMock()
    http.request.mockResolvedValue(response(clipUrl, mp4(601)))
    const downloader = new ExternalMediaDownloader(http, workspace)
    await expect(downloader.download({ ...video, duration: 601 })).rejects.toMatchObject({ code: 'DURATION_LIMIT' })
    expect(http.request).not.toHaveBeenCalled()
    await expect(downloader.download({ ...video, duration: 50 })).rejects.toMatchObject({ code: 'DURATION_LIMIT' })
    expect(await workspace.getDownloadStats()).toEqual(emptyStats)
  })

  it('enforces bytes, duration availability, and MP4 format', async () => {
    const http = httpMock()
    http.request.mockResolvedValueOnce(response(clipUrl, mp4(30))).mockResolvedValueOnce(response(clipUrl, mp4()))
      .mockResolvedValueOnce(response(clipUrl, Buffer.from('<html>Error page</html>')))
    const downloader = new ExternalMediaDownloader(http, workspace)
    await expect(downloader.download(video, { maxFileSizeBytes: 10 })).rejects.toMatchObject({ code: 'FILE_SIZE_LIMIT' })
    await expect(downloader.download(video)).rejects.toMatchObject({ code: 'DURATION_UNKNOWN' })
    await expect(downloader.download(video)).rejects.toMatchObject({ code: 'INVALID_MEDIA' })
    expect(await workspace.getDownloadStats()).toEqual(emptyStats)
  })

  it.each(['xhs_video', 'xhs_note'] as const)('requests video for %s and scopes the optional Cookie to Xiaohongshu hosts', async type => {
    const http = httpMock()
    const primary = 'https://sns-video.xhscdn.com/clip.mp4'
    const alternate = 'https://public-video.example.org/clip.mp4'
    http.request.mockResolvedValueOnce(response(primary, Buffer.alloc(0), 403)).mockResolvedValueOnce(response(alternate, mp4(20)))
    const result = await new ExternalMediaDownloader(http, workspace, { xiaohongshuCookie: 'sid=test-xhs-media' }).download({
      type, media: [{ type: 'video', url: primary }, { type: 'video', url: alternate }],
    })
    expect(result?.kind).toBe('video')
    expect(http.request).toHaveBeenNthCalledWith(1, primary, expect.objectContaining({
      headers: { Referer: 'https://www.xiaohongshu.com/', Cookie: 'sid=test-xhs-media' },
    }))
    expect(http.request).toHaveBeenNthCalledWith(2, alternate, expect.objectContaining({ headers: { Referer: 'https://www.xiaohongshu.com/' } }))
  })

  it('ignores image-only Xiaohongshu notes and uses the SSRF-protected client for media URLs', async () => {
    const http = new SafeHttpClient({ lookup: vi.fn(async () => [{ address: '127.0.0.1', family: 4 as const }]) })
    const downloader = new ExternalMediaDownloader(http, workspace)
    await expect(downloader.download({ type: 'xhs_note', images: [{ url: 'https://image.example.org/image' }] })).resolves.toBeUndefined()
    await expect(downloader.download({ ...video, media: [{ type: 'video', url: 'https://private.example.org/clip' }] })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
    expect(await workspace.getDownloadStats()).toEqual(emptyStats)
  })

  it('returns at most nine gallery files and skips an oversized image without creating a residual file', async () => {
    const http = httpMock()
    http.request.mockImplementation(async url => {
      if (url.endsWith('-4')) throw new NetworkError('RESPONSE_TOO_LARGE', 'Image too large')
      return response(url, jpeg)
    })
    const result = await new ExternalMediaDownloader(http, workspace).download(note(12))
    expect(result).toMatchObject({ kind: 'images', filePaths: Array.from({ length: 8 }, () => expect.stringMatching(/\.jpg$/)),
      failures: [{ index: 4, error: expect.objectContaining({ code: 'FILE_SIZE_LIMIT' }) }] })
    expect(http.request).toHaveBeenCalledTimes(9)
    expect(http.request.mock.calls.every(([, options]) => options?.maxBytes === 10 * 1024 ** 2)).toBe(true)
    expect(await workspace.getDownloadStats()).toEqual({ fileCount: 8, totalBytes: jpeg.length * 8 })
  })

  it.each(['douyin_live_photo', 'douyin_note'] as const)('downloads at most four complete Live Photo pairs from %s', async type => {
    const http = httpMock()
    http.request.mockImplementation(async url => response(url, url.includes('/cover') ? jpeg : mp4()))
    const result = await new ExternalMediaDownloader(http, workspace).download(livePhoto(5, type))
    if (result?.kind !== 'livePhotos') throw new Error('Expected Live Photo groups')
    expect(result.groups).toHaveLength(4)
    expect(result.failures).toHaveLength(0)
    await Promise.all(result.groups.map(async ({ coverPath, videoPath }) => {
      expect(await readFile(coverPath)).toEqual(jpeg)
      expect(await readFile(videoPath)).toEqual(mp4())
    }))
    expect(http.request.mock.calls.map(([, options]) => options?.maxBytes)).toEqual(Array.from({ length: 4 }, () => [10 * 1024 ** 2, 30 * 1024 ** 2]).flat())
  })

  it('discards a Live Photo pair whose motion exceeds the limit and keeps other complete pairs', async () => {
    const http = httpMock()
    http.request.mockImplementation(async url => {
      if (url.endsWith('motion-0')) throw new NetworkError('RESPONSE_TOO_LARGE', 'Motion exceeds limit')
      return response(url, url.includes('/cover') ? jpeg : mp4())
    })
    const result = await new ExternalMediaDownloader(http, workspace).download(livePhoto(2))
    expect(result).toMatchObject({ kind: 'livePhotos', groups: [expect.any(Object)], failures: [{ index: 0, error: expect.objectContaining({ code: 'FILE_SIZE_LIMIT' }) }] })
    expect(await workspace.getDownloadStats()).toEqual({ fileCount: 2, totalBytes: jpeg.length + mp4().length })
  })

  it('removes files already saved by a cancelled gallery and blocks manual cleanup while it is active', async () => {
    const http = httpMock()
    const entered = Promise.withResolvers<void>()
    http.request.mockImplementation(async (url, options) => {
      if (url.endsWith('-0')) return response(url, jpeg)
      const signal = options!.signal!
      entered.resolve()
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    const controller = new AbortController()
    const task = new ExternalMediaDownloader(http, workspace).download(note(2), { signal: controller.signal })
    await entered.promise
    expect(await workspace.getDownloadStats()).toEqual({ fileCount: 1, totalBytes: jpeg.length })
    await expect(workspace.cleanDownloads()).resolves.toEqual({ status: 'busy', activeTasksCount: 1 })
    const rejected = expect(task).rejects.toThrow('Gallery cancelled')
    controller.abort(new Error('Gallery cancelled'))
    await rejected
    expect(await workspace.getDownloadStats()).toEqual(emptyStats)
  })
})
