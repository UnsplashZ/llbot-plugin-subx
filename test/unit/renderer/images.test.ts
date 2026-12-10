import { EventEmitter } from 'node:events'
import type http from 'node:http'
import { PassThrough } from 'node:stream'
import { PNG } from 'pngjs'
import { describe, expect, it, vi } from 'vitest'
import { NetworkError, SafeHttpClient, type RequestFn } from '../../../src/core/http.js'
import { collectCardImages, collectCardImageUrls, ImageLoader, inspectRasterImage, type ImageLoaderOptions } from '../../../src/core/renderer/images.js'
import type { CardData, HttpClient, HttpResult } from '../../../src/types.js'
import { offlineHttp, webpFixtures } from '../../fixtures/renderer.js'

const original = 'https://i1.hdslb.com/bfs/new_dyn/long.jpg'
const limits = { maxBytes: 8 * 1024 * 1024, maxDimension: 4096, maxPixels: 16_000_000 }
const tinyPng = PNG.sync.write(new PNG({ width: 2, height: 2 }))

// Header inspection fixtures exercise large dimensions without allocating their pixel buffers.
function raster(width: number, height: number): Buffer {
  const body = Buffer.from(tinyPng)
  body.writeUInt32BE(width, 16)
  body.writeUInt32BE(height, 20)
  return body
}
function reply(body = tinyPng, status = 200, url = original): HttpResult {
  return { url, status, headers: new Headers(), body }
}
function loaderFor(responses: (HttpResult | Error)[], options: ImageLoaderOptions = {}) {
  const request = vi.fn<HttpClient['request']>()
  for (const response of responses) {
    if (response instanceof Error) request.mockRejectedValueOnce(response)
    else request.mockResolvedValueOnce(response)
  }
  const onFailure = vi.fn()
  const loader = new ImageLoader({ ...offlineHttp, request }, { onFailure, ...options })
  return { loader, request, onFailure, urls: () => request.mock.calls.map(([url]) => url) }
}

describe('Bilibili static image previews', () => {
  it.each(['jpg', 'jpeg', 'png', 'webp'])('leaves a safe small %s unchanged even with metadata', async extension => {
    const url = original.replace('.jpg', `.${extension}`)
    const body = extension === 'webp' ? Buffer.from(webpFixtures[2].base64, 'base64') : tinyPng
    const { loader, urls, onFailure } = loaderFor([reply(body)])
    expect(await loader.load(url, { width: 2, height: 2 })).toMatchObject({ width: 2, height: 2, mime: 'image/png' })
    expect(urls()).toEqual([url])
    expect(onFailure).not.toHaveBeenCalled()
  })
  it.each([10131, 13890, 15388])('uses the header preview first for the reported 1920 × %i image', async height => {
    const { loader, urls, onFailure } = loaderFor([reply(raster(1080, 1620))])
    const images = await loader.loadMany([{ url: original, width: 1920, height }])
    expect([...images.keys()]).toEqual([original])
    expect(images.get(original)).toMatchObject({ width: 1080, height: 1620, cropped: true, sourceDimensions: { width: 1920, height } })
    expect(urls()).toEqual([`${original}@1080w_1620h_!header.jpg`])
    expect(await loader.load(original)).toEqual(images.get(original))
    expect(urls()).toHaveLength(1)
    expect(onFailure).not.toHaveBeenCalled()
  })
  it('inspects JPEG SOF dimensions before selecting a header crop without metadata', async () => {
    const jpeg = Buffer.from('ffd8ffc00011080010001003011100021100031100ffd9', 'hex')
    jpeg.writeUInt16BE(15388, 7)
    jpeg.writeUInt16BE(1920, 9)
    expect(inspectRasterImage(jpeg, limits)).toBeNull()
    const { loader, urls } = loaderFor([reply(jpeg), reply(raster(1080, 1620))])
    expect(await loader.load(original)).toMatchObject({ cropped: true, sourceDimensions: { width: 1920, height: 15388 } })
    expect(urls()).toEqual([original, `${original}@1080w_1620h_!header.jpg`])
  })
  it.each([
    ['https://hdslb.com/x.jpeg', 'https://hdslb.com/x.jpeg@1080w_1620h_!header.jpg'],
    ['//i1.hdslb.com/x.jpg', 'https://i1.hdslb.com/x.jpg@1080w_1620h_!header.jpg'],
    ['https://I1.HDSLB.COM./x.PNG#private-fragment', 'https://i1.hdslb.com./x.PNG@1080w_1620h_!header.png'],
    ['https://i1.hdslb.com/x.webp', 'https://i1.hdslb.com/x.webp@1080w_1620h_!header.webp'],
  ])('supports eligible host and extension in %s while retaining the original map key', async (url, expected) => {
    const { loader, urls } = loaderFor([reply()])
    expect([...await loader.loadMany([{ url, width: 1920, height: 15388 }])].map(([key]) => key)).toEqual([url])
    expect(urls()).toEqual([expected])
  })
  it.each([
    'https://fakehdslb.com/x.jpg', 'https://hdslb.com.evil.test/x.jpg', 'https://example.test/x.jpg',
    `${original}?token=private-signature`, `${original}@640w.jpg`,
    'https://i1.hdslb.com/x%40640w.jpg', 'https://i1.hdslb.com/x.gif', 'https://i1.hdslb.com/x.GIF',
    'https://i1.hdslb.com/x.avif', 'https://i1.hdslb.com/x', 'https://user:private@i1.hdslb.com/x.jpg',
  ])('never rewrites ineligible URL %s', async url => {
    const { loader, urls, onFailure } = loaderFor([reply(raster(1920, 15388))])
    expect(await loader.load(url, { width: 1920, height: 15388 })).toBeNull()
    expect(urls()).toEqual([url])
    expect(onFailure).toHaveBeenCalledOnce()
    expect(JSON.stringify(onFailure.mock.calls)).not.toMatch(/private|token=|user:/)
  })
  it.each([
    { width: 8000, height: 4500, suffix: '1600w' },
    { width: 5000, height: 5000, suffix: '1600w' },
    { width: 3000, height: 5000, suffix: '1600h' },
    { width: 4096, height: 4000, suffix: '1600w' },
    { width: 3000, height: 5400, suffix: '1080w_1620h_!header' },
  ])('selects a bounded preview for $width × $height with or without metadata', async ({ width, height, suffix }) => {
    for (const known of [true, false]) {
      const { loader, urls, onFailure } = loaderFor([...(known ? [] : [reply(raster(width, height))]), reply()])
      expect(await loader.load(original, known ? { width, height } : undefined)).not.toBeNull()
      expect(urls()).toEqual([...(known ? [] : [original]), `${original}@${suffix}.jpg`])
      expect(onFailure).not.toHaveBeenCalled()
    }
  })
  it.each([
    { width: 4096, height: 3906 }, { width: 2000, height: 3600 },
    { width: NaN, height: 15388 }, { width: 1920, height: Infinity },
    { width: 0, height: 15388 }, { width: -1, height: 15388 }, { width: 1920 }, { height: 15388 },
  ])('does not preselect a CDN preview for safe or incomplete metadata %j', async dimensions => {
    const { loader, urls } = loaderFor([reply()])
    expect(await loader.load(original, dimensions)).not.toBeNull()
    expect(urls()).toEqual([original])
  })
  it.each([
    reply(Buffer.alloc(0), 404), new NetworkError('TIMEOUT', 'private-token'), reply(Buffer.from('bad raster')),
  ])('falls back to the original when the preferred preview fails', async failure => {
    const { loader, urls, onFailure } = loaderFor([failure, reply()])
    expect(await loader.load(original, { width: 1920, height: 15388 })).not.toBeNull()
    expect(urls()).toEqual([`${original}@1080w_1620h_!header.jpg`, original])
    expect(onFailure).not.toHaveBeenCalled()
  })
  it('does not retry the same crop when both the preferred preview and original fail', async () => {
    const { loader, urls, onFailure } = loaderFor([reply(Buffer.alloc(0), 404), reply(raster(1920, 15388))])
    expect(await loader.load(original, { width: 1920, height: 15388 })).toBeNull()
    expect(urls()).toEqual([`${original}@1080w_1620h_!header.jpg`, original])
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'max_dimension', width: 1920, height: 15388 }))
  })
  it('retries a timed-out preferred header preview once after fallback proves the original exceeds limits', async () => {
    const { loader, urls, onFailure } = loaderFor([
      new NetworkError('DNS_TIMEOUT', 'dns blip'),
      new NetworkError('RESPONSE_TOO_LARGE', 'too large', { bytes: 14 * 1024 * 1024 }),
      reply(raster(1080, 8656)),
      reply(raster(1080, 1620)),
    ])
    expect(await loader.load(original, { width: 1920, height: 15388 })).toMatchObject({ width: 1080, height: 1620, cropped: true })
    expect(urls()).toEqual([`${original}@1080w_1620h_!header.jpg`, original, `${original}@1080w.jpg`, `${original}@1080w_1620h_!header.jpg`])
    expect(onFailure).not.toHaveBeenCalled()
  })
  it.each([
    new NetworkError('RESPONSE_TOO_LARGE', 'too large', { bytes: 9 * 1024 * 1024 }),
    reply(Buffer.alloc(limits.maxBytes + 1)),
  ])('recovers unknown dimensions through width scaling and then header cropping', async oversized => {
    const { loader, request, urls, onFailure } = loaderFor([oversized, reply(raster(1080, 8656)), reply(raster(1080, 1620))])
    const [first, second] = await Promise.all([loader.load(original), loader.load(original)])
    expect(first).toMatchObject({ width: 1080, height: 1620, cropped: true, sourceDimensions: { width: 1080, height: 8656 } })
    expect(second).toEqual(first)
    expect(urls()).toEqual([original, `${original}@1080w.jpg`, `${original}@1080w_1620h_!header.jpg`])
    for (const [, options] of request.mock.calls) expect(options).toMatchObject({ maxBytes: limits.maxBytes, timeoutMs: 8000, headers: { Referer: 'https://www.bilibili.com/' } })
    expect(onFailure).not.toHaveBeenCalled()
  })
  it('accepts the first width preview when it is safe', async () => {
    const { loader, urls } = loaderFor([new NetworkError('RESPONSE_TOO_LARGE', 'large'), reply(raster(1080, 1080))])
    expect(await loader.load(original)).toMatchObject({ width: 1080, height: 1080, cropped: false })
    expect(urls()).toEqual([original, `${original}@1080w.jpg`])
  })
  it.each([
    reply(raster(4000, 4001)), new NetworkError('RESPONSE_TOO_LARGE', 'large'),
  ])('uses a header crop when the proportional preview still exceeds its limits', async oversized => {
    const { loader, urls, onFailure } = loaderFor([reply(raster(8000, 4500)), oversized, reply()])
    expect(await loader.load(original)).not.toBeNull()
    expect(urls()).toEqual([original, `${original}@1600w.jpg`, `${original}@1080w_1620h_!header.jpg`])
    expect(onFailure).not.toHaveBeenCalled()
  })
  it.each([
    { size: { width: 8000, height: 4500 }, options: { maxDimension: 600 }, suffix: '600w' },
    { size: { width: 5000, height: 5000 }, options: { maxPixels: 250_000 }, suffix: '500w' },
    { size: { width: 1920, height: 15388 }, options: { maxDimension: 810 }, suffix: '540w_810h_!header' },
    { size: { width: 1920, height: 15388 }, options: { maxPixels: 437_400 }, suffix: '540w_810h_!header' },
  ])('respects custom dimension and pixel limits when selecting $suffix', async ({ size, options, suffix }) => {
    const { loader, urls } = loaderFor([reply()], options)
    expect(await loader.load(original, size)).not.toBeNull()
    expect(urls()).toEqual([`${original}@${suffix}.jpg`])
  })
  it('preserves PNG alpha for ordinary artwork and cropped long images', async () => {
    const pngUrl = original.replace('.jpg', '.png')
    const png = new PNG({ width: 2, height: 3 })
    png.data.set([40, 180, 80, 0, 40, 180, 80, 128])
    const body = PNG.sync.write(png)
    for (const dimensions of [undefined, { width: 1920, height: 15388 }]) {
      const { loader, urls } = loaderFor([reply(body)])
      const image = await loader.load(pngUrl, dimensions)
      expect(image?.mime).toBe('image/png')
      expect(PNG.sync.read(Buffer.from(image!.dataUri.split(',')[1], 'base64')).data).toEqual(png.data)
      expect(urls()).toEqual([dimensions ? `${pngUrl}@1080w_1620h_!header.png` : pngUrl])
    }
  })
  it('preserves WebP alpha when the CDN preview is decoded to PNG', async () => {
    const fixture = webpFixtures[2]
    const url = original.replace('.jpg', '.webp')
    const { loader, urls } = loaderFor([reply(Buffer.from(fixture.base64, 'base64'))])
    const image = await loader.load(url, { width: 1920, height: 15388 })
    expect(urls()).toEqual([`${url}@1080w_1620h_!header.webp`])
    const decoded = PNG.sync.read(Buffer.from(image!.dataUri.split(',')[1], 'base64'))
    expect([...decoded.data.subarray(0, 4)]).toEqual(fixture.rgba)
  })
  it('collects metadata recursively, merges duplicate URLs and respects gallery limits', async () => {
    const image = { url: ` ${original} `, width: 1920, height: 15388 }
    const base: CardData = { type: 'dynamic', id: '1', title: '', url: '' }
    const card = { ...base, author: { name: 'Author', avatar: original },
      cover: { url: original }, images: [image], latestDynamic: { ...base, cover: { ...image, url: `${original}#latest` } },
      original: { ...base, images: Array.from({ length: 10 }, (_, i) => ({ ...image, url: `${original}#${i}` })) } }
    const images = collectCardImages(card)
    expect(images).toHaveLength(11)
    expect(images[0]).toEqual({ ...image, url: original })
    expect(images[1]).toMatchObject({ url: `${original}#latest`, width: 1920, height: 15388 })
    expect(images.map(({ url }) => url)).toEqual(collectCardImageUrls(card))
    expect(images.some(({ url }) => url.endsWith('#9'))).toBe(false)
    const { loader, request } = loaderFor([reply()])
    const results = await loader.loadMany([original, image, { url: original }])
    expect(results.size).toBe(1)
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0][0]).toBe(`${original}@1080w_1620h_!header.jpg`)
  })
})

describe('final image failure diagnostics', () => {
  const secretUrl = 'https://user:private-password@example.test/image.png?token=private-token#private-fragment'
  it.each([
    { response: reply(Buffer.alloc(0), 403), expected: { reason: 'http_status', status: 403, bytes: 0 } },
    { response: new NetworkError('HTTP_ERROR', 'Cookie: private-cookie', { status: 503 }), expected: { reason: 'http_status', status: 503 } },
    { response: new NetworkError('RESPONSE_TOO_LARGE', 'private-error', { bytes: 9_000_000 }), expected: { reason: 'max_bytes', bytes: 9_000_000, maxBytes: limits.maxBytes } },
    { response: reply(Buffer.alloc(limits.maxBytes + 1)), expected: { reason: 'max_bytes', bytes: limits.maxBytes + 1 } },
    { response: reply(raster(1920, 15388)), expected: { reason: 'max_dimension', width: 1920, height: 15388, maxDimension: 4096, bytes: tinyPng.length } },
    { response: reply(raster(4000, 4001)), expected: { reason: 'max_pixels', width: 4000, height: 4001, maxPixels: 16_000_000 } },
    { response: reply(Buffer.from('<svg>private-token</svg>')), expected: { reason: 'unsupported_format', bytes: 24 } },
    { response: new NetworkError('TIMEOUT', 'private-error'), expected: { reason: 'timeout' } },
    { response: new NetworkError('DNS_TIMEOUT', 'private-error'), expected: { reason: 'timeout' } },
    { response: new Error('Cookie: private-cookie; Token: private-token'), expected: { reason: 'request_error' } },
  ])('reports $expected.reason once, strips secrets and caches the failure', async ({ response, expected }) => {
    const { loader, request, onFailure } = loaderFor([response])
    const results = await Promise.all([loader.load(secretUrl), loader.load(secretUrl)])
    expect(results).toEqual([null, null])
    expect(await loader.load(secretUrl)).toBeNull()
    expect(request).toHaveBeenCalledOnce()
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: 'https://example.test/image.png', ...expected }))
    expect(JSON.stringify(onFailure.mock.calls)).not.toMatch(/private|Cookie|Token|\?|#/)
  })
  it.each([
    { response: reply(raster(1080, 8656)), expected: { reason: 'max_dimension' } },
    { response: reply(raster(4000, 4001)), expected: { reason: 'max_pixels' } },
    { response: reply(Buffer.alloc(limits.maxBytes + 1)), expected: { reason: 'max_bytes' } },
    { response: reply(Buffer.from('invalid')), expected: { reason: 'unsupported_format' } },
    { response: reply(Buffer.alloc(0), 404), expected: { reason: 'http_status', status: 404 } },
  ])('rejects an unsafe final CDN response with $expected.reason and emits only one diagnostic', async ({ response, expected }) => {
    const { loader, urls, onFailure } = loaderFor([new NetworkError('RESPONSE_TOO_LARGE', 'large'), reply(raster(1080, 8656)), response])
    expect(await loader.load(original)).toBeNull()
    expect(urls()).toHaveLength(3)
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: original, attemptUrl: `${original}@1080w_1620h_!header.jpg`, ...expected }))
  })
  it('classifies a real WebP decoder failure for both remote and inline images', async () => {
    const broken = Buffer.from(webpFixtures[0].base64, 'base64')
    broken.fill(0xff, 25)
    expect(inspectRasterImage(broken, limits)).toMatchObject({ width: 2, height: 2 })
    const { loader, onFailure } = loaderFor([reply(broken)])
    expect(await loader.load(secretUrl)).toBeNull()
    expect(await loader.load(`data:image/webp;base64,${broken.toString('base64')}`)).toBeNull()
    expect(onFailure.mock.calls.map(([failure]) => failure)).toEqual([
      { url: 'https://example.test/image.png', reason: 'webp_decode', width: 2, height: 2, bytes: broken.length },
      { url: 'data:', reason: 'webp_decode', width: 2, height: 2, bytes: broken.length },
    ])
  })
  it('redacts inline payloads and malformed URLs without making requests', async () => {
    const { loader, request, onFailure } = loaderFor([])
    for (const url of ['private-token?token=private-query', 'file:///private-path?token=private-query', 'data:image/svg+xml;base64,cHJpdmF0ZS10b2tlbg==', 'https://user:private-password@example.test/image.svg?token=private-query#private-fragment']) {
      expect(await loader.load(url)).toBeNull()
    }
    expect(request).not.toHaveBeenCalled()
    expect(onFailure).toHaveBeenCalledTimes(4)
    expect(JSON.stringify(onFailure.mock.calls)).not.toMatch(/private|cHJpdmF0|\?|#/)
  })
  it('does not expose an oversized data URI payload', async () => {
    const { loader, onFailure } = loaderFor([], { maxBytes: 4 })
    expect(await loader.load(`data:image/png;base64,${tinyPng.toString('base64')}`)).toBeNull()
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ url: 'data:', reason: 'max_bytes', maxBytes: 4 })
  })
})

describe('safe HTTP transport for CDN fallbacks', () => {
  it('enforces the byte cap on the original and inspects both CDN responses without real network access', async () => {
    const urls: string[] = []
    const responses = [reply(Buffer.alloc(0)), reply(raster(1080, 8656)), reply(raster(1080, 1620))]
    const send: RequestFn = (url, _options, callback) => {
      const index = urls.length
      urls.push(String(url))
      const request = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: () => queueMicrotask(() => {
        const response = responses[index]
        const stream = Object.assign(new PassThrough(), { statusCode: 200,
          headers: index === 0 ? { 'content-length': String(9 * 1024 * 1024) } : {} })
        callback!(stream as unknown as http.IncomingMessage)
        stream.end(response.body)
      }) })
      return request as unknown as http.ClientRequest
    }
    const lookup = vi.fn(async () => [{ address: '8.8.8.8', family: 4 as const }])
    const http = new SafeHttpClient({ lookup, httpsRequest: send })
    const onFailure = vi.fn()
    expect(await new ImageLoader(http, { onFailure }).load(original)).toMatchObject({ width: 1080, height: 1620, cropped: true })
    expect(urls).toEqual([original, `${original}@1080w.jpg`, `${original}@1080w_1620h_!header.jpg`])
    expect(lookup).toHaveBeenCalledTimes(3)
    expect(onFailure).not.toHaveBeenCalled()
  })
})
