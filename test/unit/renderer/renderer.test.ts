import { readFile } from 'node:fs/promises'
import { PNG } from 'pngjs'
import { describe, expect, it, vi } from 'vitest'
import { CardRenderer, formatText, renderQr } from '../../../src/core/renderer/index.js'
import { ImageLoader, inspectRasterImage } from '../../../src/core/renderer/images.js'
import { isNightModeActive } from '../../../src/core/renderer/theme.js'
import { getBundledFontPaths, loadBundledFonts } from '../../../src/core/renderer/wasm.js'
import type { CardData, HttpClient } from '../../../src/types.js'
import { offlineHttp, options, primaryCards, webpFixtures } from '../../fixtures/renderer.js'

const simple: CardData = { type: 'generic', title: '中文预览', url: '', id: '' }
const renderer = new CardRenderer(offlineHttp, options)
const artwork = primaryCards[0].cover!
const imageSources = ['data URI', 'HTTP'] as const

function webpPixels(fixture: typeof webpFixtures[number]): Buffer {
  return Buffer.from(Array.from({ length: fixture.width * fixture.height }, () => fixture.rgba).flat())
}

function countPixels(png: PNG, rgba: number[]): number {
  let count = 0
  for (let i = 0; i < png.data.length; i += 4) {
    if (rgba.every((channel, j) => png.data[i + j] === channel)) count++
  }
  return count
}

describe('Shanghai theme clock', () => {
  it.each([['11:59', false], ['12:00', true], ['16:00', true], ['22:59', true], ['23:00', false]])('uses UTC %s at an overnight boundary', (utc, night) => {
    expect(isNightModeActive({ ...options, nightMode: 'timed' }, new Date(`2026-12-03T${utc}:00Z`))).toBe(night)
  })
})
describe('raster input', () => {
  it('rejects malformed, truncated, mislabeled and SVG inputs locally', async () => {
    const request = vi.fn(offlineHttp.request)
    const loader = new ImageLoader({ ...offlineHttp, request })
    const header = Buffer.from(artwork.url.split(',')[1], 'base64').subarray(0, 32)
    for (const url of ['file:///tmp/photo', 'https://example.test/icon.SVG?version=2', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,AAAA', `data:image/png;base64,${header.toString('base64')}`, artwork.url.replace('image/png', 'image/jpeg'), webpFixtures[0].url.replace('image/webp', 'image/png')]) {
      expect(await loader.load(url)).toBeNull()
    }
    expect(await loader.load(artwork.url)).toMatchObject({ width: artwork.width, height: artwork.height, mime: 'image/png' })
    expect(request).not.toHaveBeenCalled()
  })
  it.each(webpFixtures.flatMap(fixture => imageSources.map(source => ({ ...fixture, source }))))('decodes $name from $source into PNG with exact RGBA pixels', async fixture => {
    const remoteUrl = 'https://example.test/cover.webp'
    const request = vi.fn<HttpClient['request']>().mockResolvedValue({
      url: remoteUrl, status: 200, headers: new Headers({ 'content-type': 'image/webp' }),
      body: Buffer.from(fixture.base64, 'base64'),
    })
    const loader = new ImageLoader({ ...offlineHttp, request })
    const url = fixture.source === 'HTTP' ? remoteUrl : fixture.url
    const [first, second] = await Promise.all([loader.load(url), loader.load(url)])
    expect(first).toMatchObject({ mime: 'image/png', width: fixture.width, height: fixture.height })
    expect(second).toEqual(first)
    expect(first!.dataUri).toMatch(/^data:image\/png;base64,/)
    const png = PNG.sync.read(Buffer.from(first!.dataUri.split(',')[1], 'base64'))
    expect([png.width, png.height]).toEqual([fixture.width, fixture.height])
    expect(png.data.equals(webpPixels(fixture))).toBe(true)
    expect(await loader.load(url)).toEqual(first)
    if (fixture.source === 'HTTP') {
      expect(request).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledWith(remoteUrl, expect.objectContaining({
        maxBytes: 8 * 1024 * 1024,
        headers: { Accept: 'image/png,image/jpeg,image/webp' },
      }))
    } else {
      expect(request).not.toHaveBeenCalled()
    }
  })
  it.each((['douyin', 'xiaohongshu'] as const).flatMap(type => imageSources.map(source => ({ type, source }))))('renders a visible, correctly colored $type WebP cover from $source', async ({ type, source }) => {
    const fixture = webpFixtures[0]
    const remoteUrl = 'https://example.test/cover.webp'
    const request = vi.fn<HttpClient['request']>().mockResolvedValue({
      url: remoteUrl, status: 200, headers: new Headers({ 'content-type': 'image/webp' }),
      body: Buffer.from(fixture.base64, 'base64'),
    })
    const cards = new CardRenderer({ ...offlineHttp, request }, options)
    const base = { ...simple, type }
    const cover = new PNG({ width: fixture.width, height: fixture.height })
    cover.data.set(webpPixels(fixture))
    const pngCover = PNG.sync.write(cover)
    const [actual, expected] = await Promise.all([
      cards.render({ ...base, cover: { url: source === 'HTTP' ? remoteUrl : fixture.url } }),
      renderer.render({ ...base, cover: { url: `data:image/png;base64,${pngCover.toString('base64')}` } }),
    ])
    expect(actual.equals(expected)).toBe(true)
    expect(countPixels(PNG.sync.read(actual), fixture.rgba)).toBeGreaterThan(10_000)
    expect(request).toHaveBeenCalledTimes(source === 'HTTP' ? 1 : 0)
  })
  it.each(imageSources)('drops invalid WebP from %s without poisoning other images or cards', async source => {
    const fixture = webpFixtures[0]
    const broken = Buffer.from(fixture.base64, 'base64')
    broken.fill(0xff, 25)
    // Keep valid RIFF/VP8L dimensions so the failure occurs in the real decoder.
    expect(inspectRasterImage(broken, { maxBytes: 1024, maxDimension: 2, maxPixels: 4 })).toMatchObject({ mime: 'image/webp', width: 2, height: 2 })
    const badUrl = source === 'HTTP' ? 'https://example.test/broken.webp' : `data:image/webp;base64,${broken.toString('base64')}`
    const goodUrl = source === 'HTTP' ? 'https://example.test/good.webp' : fixture.url
    const request = vi.fn<HttpClient['request']>().mockImplementation(async url => ({
      url, status: 200, headers: new Headers({ 'content-type': 'image/webp' }),
      body: url === badUrl ? broken : Buffer.from(fixture.base64, 'base64'),
    }))
    const http = { ...offlineHttp, request }
    const loader = new ImageLoader(http)
    expect(await loader.load(badUrl)).toBeNull()
    const images = await loader.loadMany([badUrl, goodUrl, artwork.url])
    expect(images.get(badUrl)).toBeNull()
    expect(images.get(goodUrl)).toMatchObject({ mime: 'image/png', width: 2, height: 2 })
    expect(images.get(artwork.url)).toMatchObject({ mime: 'image/png', width: artwork.width, height: artwork.height })
    if (source === 'HTTP') expect(request).toHaveBeenCalledTimes(2)
    else expect(request).not.toHaveBeenCalled()

    const cards = new CardRenderer(http, options)
    const base = { ...simple, type: 'dynamic' as const }
    const failed = await cards.render({ ...base, cover: { url: badUrl } })
    expect(failed.equals(await renderer.render(base))).toBe(true)
    const [mixed, healthy] = await Promise.all([
      cards.render({ ...base, images: [{ url: badUrl }, { url: goodUrl }, artwork] }),
      renderer.render({ ...base, images: [{ url: fixture.url }, artwork] }),
    ])
    expect(mixed.equals(healthy)).toBe(true)
    expect(countPixels(PNG.sync.read(mixed), fixture.rgba)).toBeGreaterThan(10_000)
  })
  it.each([
    { name: 'byte size', limits: { maxBytes: 37 } },
    { name: 'dimension', limits: { maxDimension: 1 } },
    { name: 'pixel count', limits: { maxPixels: 3 } },
  ].flatMap(test => imageSources.map(source => ({ ...test, source }))))('applies $name limits before converting WebP from $source', async ({ limits, source }) => {
    const fixture = webpFixtures[0]
    const remoteUrl = 'https://example.test/cover.webp'
    const request = vi.fn<HttpClient['request']>().mockResolvedValue({
      url: remoteUrl, status: 200, headers: new Headers({ 'content-type': 'image/webp' }),
      body: Buffer.from(fixture.base64, 'base64'),
    })
    const loader = new ImageLoader({ ...offlineHttp, request }, limits)
    expect(await loader.load(source === 'HTTP' ? remoteUrl : fixture.url)).toBeNull()
  })
  it('uses the text layout when remote artwork fails and caches that failure', async () => {
    const request = vi.fn(offlineHttp.request)
    const cards = new CardRenderer({ ...offlineHttp, request }, options)
    const base = { ...simple, type: 'video' as const, author: { name: '小林' } }
    const bad = { ...base, cover: { url: 'https://example.test/offline.png' } }
    const [a, b, expected] = await Promise.all([cards.render(bad), cards.render(bad), cards.render(base)])
    expect(a.equals(expected) && b.equals(expected)).toBe(true)
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('bundled fonts and card output', () => {
  it('loads both static TTF faces from the packaged assets directory', async () => {
    const paths = getBundledFontPaths()
    const fonts = await loadBundledFonts()
    expect(fonts.map(f => f.weight)).toEqual([400, 700])
    for (const [i, path] of [paths.regular, paths.bold].entries()) {
      expect(path).toContain('/assets/fonts/NotoSansSC-')
      const bytes = await readFile(path)
      expect(bytes.readUInt32BE(0)).toBe(0x00010000)
      const tables = Array.from({ length: bytes.readUInt16BE(4) }, (_, j) => bytes.toString('ascii', 12 + j * 16, 16 + j * 16))
      expect(tables).toContain('glyf')
      expect(tables).not.toContain('fvar')
      expect(bytes.equals(Buffer.from(fonts[i].data as Buffer))).toBe(true)
    }
  })
  it('rasterizes distinct Chinese glyphs in the title and body, including their interior strokes', async () => {
    async function glyphMask(glyph: string, bold: boolean) {
      const card = { ...simple, title: bold ? glyph : '', description: bold ? '' : glyph }
      const png = PNG.sync.read(await renderer.render(card))
      const mask = []
      for (let y = 107; y < png.height - 100; y++) {
        for (let x = 53; x < 110; x++) {
          const i = 4 * (y * png.width + x)
          if (png.data[i] < 95) mask.push(`${x},${y}`)
        }
      }
      return mask.join(' ')
    }
    for (const bold of [true, false]) {
      const [mountain, sea, missing] = await Promise.all(['山', '海', '\u{10FFFD}'].map(g => glyphMask(g, bold)))
      expect(mountain.split(' ').length).toBeGreaterThan(40)
      expect(sea.split(' ').length).toBeGreaterThan(40)
      expect(new Set([mountain, sea, missing]).size).toBe(3)
    }
  })
  it('renders repost text and original media posters independently', async () => {
    const parent = { ...simple, type: 'dynamic' as const }
    const original = { ...simple, title: '转发的正文', author: { name: '作者' } }
    const plain = PNG.sync.read(await renderer.render(parent))
    const quote = PNG.sync.read(await renderer.render({ ...parent, original }))
    const illustrated = PNG.sync.read(await renderer.render({ ...parent, original: { ...original, media: [{ type: 'video', url: 'https://example.test/video', poster: artwork.url }] } }))
    expect(quote.height).toBeGreaterThan(plain.height)
    expect(illustrated.height).toBeGreaterThan(quote.height + 100)
  })
  it.each(['ep', 'media', 'opus', 'douyin_video', 'douyin_note', 'xhs_note', 'generic'] as const)('renders %s with sparse API data', async type => {
    expect(PNG.sync.read(await renderer.render({ ...simple, type })).width).toBe(1100)
  })
  it('exposes text fallback and standalone login QR output', async () => {
    expect(formatText(primaryCards[0])).toContain('播放 12.8万')
    const png = PNG.sync.read(await renderQr('https://example.test/登录/123'))
    expect([png.width, png.height]).toEqual([360, 360])
    expect(Math.min(...png.data.subarray(0, 60 * png.width * 4))).toBeLessThan(50)
  })
})
