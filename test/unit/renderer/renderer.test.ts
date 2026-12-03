import { readFile } from 'node:fs/promises'
import { PNG } from 'pngjs'
import { describe, expect, it, vi } from 'vitest'
import { CardRenderer, formatText, renderQr } from '../../../src/core/renderer/index.js'
import { collectCardImageUrls, ImageLoader, inspectRasterImage } from '../../../src/core/renderer/images.js'
import { buildCardLayout, type Element } from '../../../src/core/renderer/layout.js'
import { iconUri } from '../../../src/core/renderer/icons.js'
import { isNightModeActive, resolveCardTheme } from '../../../src/core/renderer/theme.js'
import { getBundledFontPaths, loadBundledFonts } from '../../../src/core/renderer/wasm.js'
import type { CardData, HttpClient } from '../../../src/types.js'
import { offlineHttp, options, primaryCards, webpFixtures } from '../../fixtures/renderer.js'

const simple: CardData = { type: 'generic', title: '中文预览', url: '', id: '' }
const renderer = new CardRenderer(offlineHttp, options)
const artwork = primaryCards[0].cover!
const imageSources = ['data URI', 'HTTP'] as const

function nodes(element: Element): Element[] {
  return [element, ...(element.props.children ?? []).flatMap(child => typeof child === 'string' ? [] : nodes(child))]
}
function find(element: Element, role: string): Element[] {
  return nodes(element).filter(node => node.props['data-layout'] === role)
}
function words(element: Element): string {
  return (element.props.children ?? []).map(child => typeof child === 'string' ? child : words(child)).join('')
}
async function layout(card: CardData, showId = true, night = false): Promise<Element> {
  const theme = resolveCardTheme(card, { ...options, nightMode: night ? 'on' : 'off' })
  const images = await new ImageLoader(offlineHttp).loadMany(collectCardImageUrls(card))
  return buildCardLayout(card, theme, images, showId)
}

describe('original card layout contracts', () => {
  it('places the illustrated badge outside the translucent card and omits the watermark and QR footer', async () => {
    const card = { ...primaryCards[0], id: 'hidden-id', url: 'https://example.test/hidden' }
    const tree = await layout(card)
    const children = tree.props.children as Element[]
    expect(children.map(child => child.props['data-layout'])).toEqual(['type-badge', 'card'])
    expect(tree.props.style).toMatchObject({ width: 1100, padding: 24, borderRadius: 20 })
    expect(children[0].props.style).toMatchObject({ fontSize: 28, fontWeight: 700, padding: '16px 28px', gap: 12, marginBottom: 20, marginLeft: 6, borderRadius: 18, alignSelf: 'flex-start' })
    expect(children[1].props.style).toMatchObject({ padding: 28, borderRadius: 18, backgroundColor: 'rgba(255, 255, 255, 0.78)' })
    expect(find(tree, 'type-icon')[0].props).toMatchObject({ src: expect.stringContaining('data:image/svg+xml;base64,'), style: { width: 28, height: 28 } })
    expect(words(tree)).not.toMatch(/SubX|扫码查看|hidden-id|example.test/)
    expect(JSON.stringify(await layout(card, false))).toBe(JSON.stringify(tree))
    const dark = await layout(card, true, true)
    expect(find(dark, 'card')[0].props.style.backgroundColor).toBe('rgba(23, 27, 33, 0.80)')
    expect(dark.props.style.backgroundImage).toContain('rgba(6, 10, 18, 0.34)')
  })
  it('renders metadata immediately under the author name, SVG verification, frames and decorations', async () => {
    const card: CardData = { ...primaryCards[0], author: { name: '作者', avatar: artwork.url, verifyType: 0, level: 6,
      pendant: artwork.url, decorationCard: artwork.url, fanNumber: '00123', fanColor: '#112233' } }
    const tree = await layout(card)
    expect(find(tree, 'avatar-wrapper')[0].props.style).toMatchObject({ width: 128, height: 128 })
    expect(find(tree, 'avatar')[0].props.style).toMatchObject({ width: 76, height: 76 })
    expect(find(tree, 'avatar-frame')[0].props.style).toMatchObject({ width: 128, height: 128, position: 'absolute' })
    const verification = find(tree, 'verify-badge')[0]
    expect(verification.props.style).toMatchObject({ width: 30, height: 30, position: 'absolute' })
    expect(Buffer.from(verification.props.src!.split(',')[1], 'base64').toString()).toContain('#FFC62E')
    expect(find(tree, 'author-name')[0].props.style).toMatchObject({ fontSize: 36, fontWeight: 700 })
    expect(words(find(tree, 'author-level')[0])).toBe('Lv6')
    expect(find(tree, 'author-level')[0].props.style.backgroundColor).toBe('#FF0000')
    expect((find(tree, 'author-info')[0].props.children as Element[]).map(node => node.props['data-layout'])).toEqual(['author-name-row', 'pub-time'])
    expect(words(find(tree, 'pub-time')[0])).toContain(' • 时长: 5:18')
    expect(words(find(tree, 'fan-number')[0])).toBe('No.00123')
    expect(find(tree, 'fan-number')[0].props.style.color).toBe('#112233')
    expect(words(tree)).not.toContain('认证')
    const plain = await layout({ ...card, author: { ...card.author!, pendant: undefined, verifyType: 1 } })
    expect(find(plain, 'avatar')[0].props.style).toMatchObject({ width: 96, height: 96 })
    expect(Buffer.from(find(plain, 'verify-badge')[0].props.src!.split(',')[1], 'base64').toString()).toContain('#4AC7FF')
  })
  it('centers the profile, keeps UID profile-only and displays VIP and compact statistics', async () => {
    const card: CardData = { ...primaryCards[5], author: { ...primaryCards[5].author!, level: 5, vipLabel: '年度大会员' } }
    const tree = await layout(card)
    expect(find(tree, 'user-content')[0].props.style.alignItems).toBe('center')
    expect(find(tree, 'avatar')[0].props.style.width).toBe(150)
    expect(words(find(tree, 'user-id')[0])).toBe(`UID: ${card.id}`)
    expect(find(await layout(card, false), 'user-id')).toHaveLength(0)
    expect(words(find(tree, 'vip-label')[0])).toBe('年度大会员')
    expect(find(tree, 'user-stats')[0].props.style).toMatchObject({ justifyContent: 'center', borderRadius: 12 })
  })
  it.each(['', '#原神# #妮露#'])('does not repeat a dynamic opening line as a title: %s', async title => {
    const card: CardData = { ...simple, type: 'dynamic', title, description: '#原神# #妮露#\n#生日快乐#\n下一行' }
    const tree = await layout(card)
    expect(find(tree, 'title')).toHaveLength(0)
    const body = find(tree, 'text-content')[0]
    expect(body.props.style).toMatchObject({ fontSize: 30, lineHeight: 1.75, whiteSpace: 'pre-wrap' })
    expect(words(body)).toBe(card.description)
    expect(nodes(body).filter(node => node.props.style.color === '#00A1D6')).toHaveLength(3)
    expect(JSON.stringify(await layout(card, true, true))).toContain('#4FC3F7')
    expect(find(await layout({ ...card, title: '独立标题' }), 'title')).toHaveLength(1)
    expect(formatText({ ...card, title: '' }).split('\n')[0]).toBe('[动态] #原神# #妮露#')
    expect(formatText({ ...card, title: '', description: '' }).split('\n')[0]).toBe('[动态] 动态')
  })
  it.each([{ width: 1000, height: 1300, expected: 1292 }, { width: 600, height: 1800, expected: 1500 }])('preserves single-image proportions and the 1500px cap: $height', async dimensions => {
    const tree = await layout({ ...simple, type: 'dynamic', images: [{ ...artwork, ...dimensions }] })
    expect(find(tree, 'single-image')[0].props.style).toMatchObject({ width: 994, height: dimensions.expected, objectPosition: 'top' })
    expect(find(tree, 'image-type-badge')).toHaveLength(dimensions.height / dimensions.width >= 1.8 ? 1 : 0)
  })
  it('rasterizes the entire single portrait rather than a fixed-height crop', async () => {
    const portrait = new PNG({ width: 200, height: 260 })
    for (let offset = 0; offset < portrait.data.length; offset += 4) {
      portrait.data.set(offset < portrait.data.length / 2 ? [240, 35, 70, 255] : [20, 160, 240, 255], offset)
    }
    const card: CardData = { ...simple, type: 'dynamic', images: [{ url: `data:image/png;base64,${PNG.sync.write(portrait).toString('base64')}` }] }
    const png = PNG.sync.read(await renderer.render(card))
    expect(png.height).toBeGreaterThan(1400)
    expect(countPixels(png, [240, 35, 70, 255])).toBeGreaterThan(600_000)
    expect(countPixels(png, [20, 160, 240, 255])).toBeGreaterThan(600_000)
  })
  it('wraps highlighted topics inline and preserves explicit and blank lines in raster output', async () => {
    const plain = await renderer.render({ ...simple, type: 'dynamic', title: '', description: '#话题# 正文' })
    const wrapped = await renderer.render({ ...simple, type: 'dynamic', title: '', description: `#话题# ${'这是很长的一行正文'.repeat(8)}` })
    const multiline = await renderer.render({ ...simple, type: 'dynamic', title: '', description: '#话题#\r\n\r\n正文' })
    const oneLine = PNG.sync.read(plain), severalLines = PNG.sync.read(wrapped), blankLine = PNG.sync.read(multiline)
    expect(severalLines.height).toBeGreaterThan(oneLine.height + 50)
    expect(blankLine.height - oneLine.height).toBeGreaterThanOrEqual(104)
    expect(countPixels(oneLine, [0, 161, 214, 255])).toBeGreaterThan(100)
  })
  it.each([2, 3, 4, 5, 6, 7, 8, 9])('uses square top-aligned cells for %i photos', async count => {
    const images = Array.from({ length: count }, (_, index) => ({ ...artwork, url: `${artwork.url.slice(0, 60)}${' '.repeat(index)}${artwork.url.slice(60)}` }))
    const tree = await layout({ ...simple, type: 'dynamic', images })
    const cells = find(tree, 'grid-image'), columns = count === 2 || count === 4 ? 2 : 3
    expect(cells).toHaveLength(count)
    expect(find(tree, 'images-grid')[0].props.style.gap).toBe(12)
    for (const cell of cells) expect(cell.props.style).toMatchObject({ width: (994 - (columns - 1) * 12) / columns, height: (994 - (columns - 1) * 12) / columns, borderRadius: 10, objectFit: 'cover', objectPosition: 'top' })
  })
  it('renders the repost header separately and uses original Material paths in an unboxed action bar', async () => {
    const stats = [{ label: '点赞', value: 3 }, { label: '转发', value: 1 }, { label: '评论', value: 2 }]
    const tree = await layout({ ...primaryCards[2], stats })
    expect(find(tree, 'orig-card')[0].props.style).toMatchObject({ borderRadius: 18, border: '2px solid rgba(0, 0, 0, 0.08)' })
    expect(find(tree, 'orig-header')[0].props.style.padding).toBe(16)
    expect(find(tree, 'orig-content')[0].props.style.padding).toBe(16)
    const bar = find(tree, 'action-bar')[0]
    expect(bar.props.style).toMatchObject({ gap: 48, paddingTop: 20, marginTop: 20, borderTop: '1px solid rgba(0, 0, 0, 0.08)' })
    expect(bar.props.style.backgroundColor).toBeUndefined()
    expect(find(bar, 'stat-value').map(words)).toEqual(['1', '2', '3'])
    expect(find(bar, 'stat-icon-转发')[0].props.src).toBe(iconUri('share', '#5A5F66'))
    expect(find(bar, 'stat-icon-评论')[0].props.style.width).toBe(32)
  })
  it('orders video, live, season and external content using each type contract', async () => {
    const video = await layout({ ...primaryCards[0], description: '-' })
    expect(find(video, 'cover')[0].props.style).toMatchObject({ width: 994, height: 559, borderRadius: 18 })
    expect((find(video, 'content')[0].props.children as Element[]).map(node => node.props['data-layout'])).toEqual(['author-header', 'title', 'stats'])
    const live = await layout({ ...primaryCards[4], id: '123' })
    expect(words(find(live, 'live-status')[0])).toBe('LIVE')
    expect(words(find(live, 'pub-time')[0])).toBe('直播间: 123')
    expect(words(find(await layout({ ...primaryCards[4], liveStatus: 0 }), 'live-status')[0])).toBe('OFFLINE')
    const season = await layout({ ...primaryCards[1], statusText: '连载中 · 更新至第3集' })
    expect(find(season, 'bangumi-cover')[0].props.style).toMatchObject({ width: 330, height: 440 })
    expect(find(season, 'status-line')[0].props.style.fontSize).toBe(22)
    const external = await layout({ ...primaryCards[6], cover: { ...artwork, width: 600, height: 2000 } })
    expect(find(external, 'cover')[0].props.style.height).toBe(1350)
    expect(words(find(external, 'cover-badge')[0])).toBe('抖音')
    const images = Array.from({ length: 7 }, (_, index) => ({ ...artwork, url: `${artwork.url.slice(0, 60)}${' '.repeat(index)}${artwork.url.slice(60)}` }))
    const album = await layout({ ...simple, type: 'xhs_note', images })
    expect(find(album, 'grid-image')).toHaveLength(4)
    expect(words(find(album, 'note-more')[0])).toBe('+3')
    expect(words(find(await layout({ ...simple, type: 'xhs_note', images: [...images, ...images] }), 'note-more')[0])).toBe('+10')
    const rated = await layout({ ...primaryCards[1], stats: [{ label: '评分', value: 9.7 }] })
    expect(words(find(rated, 'stat-value')[0])).toBe('9.7')
  })
  it('renders Live Photo and GIF badges while keeping the full static preview visible', async () => {
    const motion: CardData = { ...simple, type: 'dynamic', images: [artwork], media: [{ type: 'live_photo', url: 'https://example.test/live.mp4', poster: artwork.url }] }
    expect(words(find(await layout(motion), 'image-type-badge')[0])).toBe('动图')
    const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAP8AAP///ywAAAAAAQABAAACAkQBADs='
    const gifCard: CardData = { ...simple, type: 'dynamic', images: [{ url: gif }] }
    expect(words(find(await layout(gifCard), 'image-type-badge')[0])).toBe('动图')
    const png = PNG.sync.read(await renderer.render(gifCard))
    expect(countPixels(png, [255, 0, 0, 255])).toBeGreaterThan(100_000)
  })
})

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
  it.each([
    ['hdslb.com', 'https://www.bilibili.com/'], ['i0.hdslb.com', 'https://www.bilibili.com/'],
    ['www.bilibili.com', 'https://www.bilibili.com/'],
    ['sns-webpic.xhscdn.com', 'https://www.xiaohongshu.com/'], ['xiaohongshu.com', 'https://www.xiaohongshu.com/'],
    ['p3.douyinpic.com', 'https://www.douyin.com/'], ['p3.byteimg.com', 'https://www.douyin.com/'],
    ['p3.snssdk.com', 'https://www.douyin.com/'], ['www.douyin.com', 'https://www.douyin.com/'], ['www.iesdouyin.com', 'https://www.douyin.com/'],
    ['example.test', undefined], ['fakehdslb.com', undefined], ['hdslb.com.example.test', undefined],
  ])('sets only the platform Referer for %s', async (hostname, referer) => {
    const request = vi.fn<HttpClient['request']>().mockResolvedValue({
      url: `https://${hostname}/cover.png`, status: 200, headers: new Headers(), body: Buffer.from(artwork.url.split(',')[1], 'base64'),
    })
    expect(await new ImageLoader({ ...offlineHttp, request }).load(`https://${hostname}/cover.png`)).not.toBeNull()
    expect(request.mock.calls[0][1]?.headers).toEqual({ Accept: 'image/png,image/jpeg,image/webp,image/gif', ...(referer ? { Referer: referer } : {}) })
  })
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
        headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif' },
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
      for (let y = 140; y < png.height - 35; y++) {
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
