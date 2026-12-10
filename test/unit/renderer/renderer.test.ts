import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import satori, { type SatoriNode } from 'satori'
import { describe, expect, it, vi } from 'vitest'
import { CardRenderer, formatText, renderQr } from '../../../src/core/renderer/index.js'
import { formatTimestamp } from '../../../src/core/renderer/format.js'
import { collectCardImages, collectCardImageUrls, ImageLoader, inspectRasterImage } from '../../../src/core/renderer/images.js'
import { buildCardLayout, type Element } from '../../../src/core/renderer/layout.js'
import { iconUri, typeIconUri, verifyIconUri } from '../../../src/core/renderer/icons.js'
import { isNightModeActive, resolveCardTheme, type RendererOptions } from '../../../src/core/renderer/theme.js'
import {
  FONT_SPECS,
  MISANS_FONT_SPECS,
  getBundledFontPaths,
  isValidFontBytes,
  loadBundledFonts,
  loadSystemFonts,
  renderSvgToPng,
  type BundledFontSpec,
} from '../../../src/core/renderer/wasm.js'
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
async function layout(card: CardData, showId = true, night = false, overrides: Partial<RendererOptions> = {}): Promise<Element> {
  const theme = resolveCardTheme(card, { ...options, nightMode: night ? 'on' : 'off', ...overrides })
  const images = await new ImageLoader(offlineHttp).loadMany(collectCardImageUrls(card))
  return buildCardLayout(card, theme, images, showId)
}

function decoratedCard(width = 400): CardData {
  const png = new PNG({ width, height: 96 })
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      png.data.set(x >= width - 96 ? [20, 160, 240, 255] : [241, 228, 203, 255], (y * width + x) * 4)
    }
  }
  return { ...simple, type: 'dynamic', title: '', publishedAt: 1750000000, author: {
    name: '作者名字', avatar: artwork.url, pendant: artwork.url, level: 6,
    decorationCard: `data:image/png;base64,${PNG.sync.write(png).toString('base64')}`, fanNumber: '000061', fanColor: '#C000FF',
  } }
}

describe('original card layout contracts', () => {
  it.each([1, 3, 9])('renders CDN header previews cleanly and retains long-image badges for %i images', async count => {
    const png = new PNG({ width: 1080, height: 1620 })
    const bands = [[240, 35, 70, 255], [40, 180, 80, 255], [20, 160, 240, 255]]
    for (let y = 0; y < png.height; y++) {
      for (let x = 0; x < png.width; x++) png.data.set(bands[Math.floor(y / 540)], 4 * (y * png.width + x))
    }
    const body = PNG.sync.write(png)
    const images = Array.from({ length: count }, (_, index) => ({ url: `https://i1.hdslb.com/bfs/new_dyn/${index}.jpg`, width: 1920, height: 15388 }))
    const card: CardData = { ...simple, type: 'dynamic', images }
    const request = vi.fn<HttpClient['request']>().mockImplementation(async url => ({ url, status: 200, headers: new Headers(), body }))
    const http = { ...offlineHttp, request }
    const assets = await new ImageLoader(http).loadMany(collectCardImages(card))
    const tree = buildCardLayout(card, resolveCardTheme(card, options), assets, true)
    const pictures = find(tree, count === 1 ? 'single-image' : 'grid-image')
    expect(pictures).toHaveLength(count)
    for (const picture of pictures) {
      const width = count === 1 ? 994 : (994 - 24) / 3
      expect(picture.props.style).toMatchObject({ width, height: count === 1 ? 1491 : width, objectFit: 'cover', objectPosition: 'top' })
    }
    expect(find(tree, 'image-type-badge').map(words)).toEqual(Array(count).fill('长图'))
    request.mockClear()
    const onFailure = vi.fn()
    const cards = new CardRenderer(http, options, undefined, { onFailure })
    const rendered = PNG.sync.read(await cards.render(card))
    expect(rendered.width).toBe(1100)
    // Single-image mode displays the full 2:3 header crop; square grid cells cover from the top without side letterboxing.
    const expectedBands = count === 1 ? bands : bands.slice(0, 2)
    for (const band of expectedBands) expect(countPixels(rendered, band)).toBeGreaterThan(10_000)
    expect(request.mock.calls.map(([url]) => url)).toEqual(images.map(image => `${image.url}@1080w_1620h_!header.jpg`))
    expect(onFailure).not.toHaveBeenCalled()
  })
  it('preserves the long-image badge after inspecting an original without card dimensions', async () => {
    const url = 'https://i1.hdslb.com/bfs/new_dyn/unknown.jpg'
    const oversized = Buffer.from(artwork.url.split(',')[1], 'base64')
    oversized.writeUInt32BE(1920, 16)
    oversized.writeUInt32BE(15388, 20)
    const request = vi.fn<HttpClient['request']>()
      .mockResolvedValueOnce({ url, status: 200, headers: new Headers(), body: oversized })
      .mockResolvedValueOnce({ url, status: 200, headers: new Headers(), body: Buffer.from(artwork.url.split(',')[1], 'base64') })
    const card: CardData = { ...simple, type: 'dynamic', images: [{ url }] }
    const assets = await new ImageLoader({ ...offlineHttp, request }).loadMany(collectCardImages(card))
    const tree = buildCardLayout(card, resolveCardTheme(card, options), assets, true)
    expect(find(tree, 'image-type-badge').map(words)).toEqual(['长图'])
    expect(find(tree, 'single-image')[0].props.style).toMatchObject({ objectFit: 'cover', objectPosition: 'top' })
  })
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
    expect(find(tree, 'avatar-wrapper')[0].props.style).toMatchObject({ width: 134, height: 134, overflow: 'visible' })
    expect(find(tree, 'avatar')[0].props.style).toMatchObject({ width: 84, height: 84 })
    expect(find(tree, 'avatar')[0].props.style.border).toBeUndefined()
    expect(find(tree, 'avatar-frame')[0].props.style).toMatchObject({ width: 160, height: 160, position: 'absolute', top: -13, left: -13 })
    const verification = find(tree, 'verify-badge')[0]
    expect(verification.props.style).toMatchObject({ width: 32, height: 32, position: 'absolute', right: 7, bottom: 7,
      boxShadow: '0 2px 10px rgba(0,0,0,0.22)' })
    expect(Buffer.from(verification.props.src!.split(',')[1], 'base64').toString()).toContain('#FFC62E')
    expect(find(tree, 'author-name')[0].props.style).toMatchObject({ fontSize: 36, fontWeight: 700 })
    expect(words(find(tree, 'author-level')[0])).toBe('Lv6')
    expect(find(tree, 'author-level')[0].props.style.backgroundColor).toBe('#FF0000')
    expect((find(tree, 'author-info')[0].props.children as Element[]).map(node => node.props['data-layout'])).toEqual(['author-name-row', 'pub-time'])
    expect(words(find(tree, 'pub-time')[0])).toContain(' • 时长: 5:18')
    expect(words(find(tree, 'fan-number')[0])).toBe('No.00123')
    expect(find(tree, 'fan-number')[0].props.style.color).toBe('#112233')
    expect(find(tree, 'fan-number')[0].props.style).toMatchObject({ top: 0, bottom: 0, left: 80, alignItems: 'center', justifyContent: 'flex-start', lineHeight: 1 })
    expect(find(tree, 'decoration-card')[0].props.style).toMatchObject({ height: 96, objectFit: 'contain', filter: 'drop-shadow(0 2px 8px rgba(0,0,0,0.1))' })
    expect(words(tree)).not.toContain('认证')
    const plain = await layout({ ...card, author: { ...card.author!, pendant: undefined, verifyType: 1 } })
    expect(find(plain, 'avatar-wrapper')[0].props.style).toMatchObject({ width: 96, height: 96, overflow: 'visible' })
    expect(find(plain, 'avatar')[0].props.style).toMatchObject({ width: 96, height: 96 })
    expect(find(plain, 'verify-badge')[0].props.style).toMatchObject({ width: 32, height: 32, right: -2, bottom: -2 })
    expect(Buffer.from(find(plain, 'verify-badge')[0].props.src!.split(',')[1], 'base64').toString()).toContain('#4AC7FF')
  })
  it.each(['dynamic', 'article', 'opus'] as const)('anchors the %s serial to the artwork at its natural 96px height', async type => {
    const tree = await layout({ ...decoratedCard(), type })
    expect(find(tree, 'decoration-card-wrapper')[0].props.style).toMatchObject({ position: 'relative', width: 400, height: 96, flexShrink: 0 })
    expect(find(tree, 'decoration-card')[0].props.style).toMatchObject({ width: 400, height: 96, objectFit: 'contain' })
    const serial = find(tree, 'fan-number')[0]
    expect(words(serial)).toBe('No.000061')
    expect(serial.props.style).toMatchObject({ left: 80, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'flex-start',
      fontSize: 26, fontWeight: 700, lineHeight: 1, whiteSpace: 'nowrap', color: '#C000FF' })
    expect(serial.props.style.right).toBeUndefined()
    expect(serial.props.style.overflow).toBeUndefined()
  })
  it.each(['000061', undefined])('keeps a narrow decoration wrapper aligned to its image with serial %s', async fanNumber => {
    const card = decoratedCard(160)
    const tree = await layout({ ...card, author: { ...card.author!, fanNumber } })
    expect(find(tree, 'decoration-card-wrapper')[0].props.style).toMatchObject({ width: 160, height: 96 })
    expect(find(tree, 'decoration-card')[0].props.style).toMatchObject({ width: 160, height: 96 })
    expect(find(tree, 'fan-number')).toHaveLength(fanNumber ? 1 : 0)
  })
  it.each([
    { fanColor: ' #8a3 ', expected: '#88AA33' }, { fanColor: '#f00', expected: '#FF0000' },
    { fanColor: '#79c444', expected: '#79C444' }, { fanColor: undefined, expected: '#555555' },
    { fanColor: 'invalid', expected: '#555555' },
  ])('preserves the API serial color or the reference fallback: $fanColor', async ({ fanColor, expected }) => {
    const card = decoratedCard()
    for (const night of [false, true]) {
      const tree = await layout({ ...card, author: { ...card.author!, fanColor } }, true, night)
      expect(find(tree, 'fan-number')[0].props.style.color).toBe(expected)
    }
  })
  it('omits the serial when the decoration image cannot be loaded', async () => {
    const card = decoratedCard()
    const tree = await layout({ ...card, author: { ...card.author!, decorationCard: 'data:image/png;base64,AAAA' } })
    expect(find(tree, 'decoration-card-wrapper')).toHaveLength(0)
    expect(find(tree, 'fan-number')).toHaveLength(0)
  })
  it.each([
    { width: 400, expectedWidth: 400, expectedHeight: 96, scale: 1 },
    { width: 1200, expectedWidth: 497, expectedHeight: 39.76, scale: 497 / 1200 },
  ])('renders serial pixels in the blank area and preserves author space for a $width px decoration', async ({ width, expectedWidth, expectedHeight, scale }) => {
    const tree = await layout(decoratedCard(width))
    const detected = new Map<string, SatoriNode>()
    const svg = await satori(tree, { width: 1100, fonts: await loadBundledFonts(), onNodeDetected(node) {
      if (node.props['data-layout']) detected.set(node.props['data-layout'], node)
    } })
    const card = detected.get('decoration-card')!, wrapper = detected.get('decoration-card-wrapper')!
    const serial = detected.get('fan-number')!, info = detected.get('author-info')!, header = detected.get('author-header')!
    expect(card.width).toBeCloseTo(expectedWidth, 0)
    expect(card.height).toBeCloseTo(expectedHeight, 0)
    expect(wrapper.left).toBe(card.left)
    expect(wrapper.width).toBe(card.width)
    expect(serial.left - card.left).toBeCloseTo(80 * scale, 0)
    expect(serial.top).toBe(card.top)
    expect(serial.height).toBe(card.height)
    expect(info.width).toBeGreaterThan(300)
    expect(info.left + info.width).toBeLessThanOrEqual(card.left - 18)
    expect(card.left + card.width).toBeLessThanOrEqual(header.left + header.width)
    for (const role of ['author-name', 'pub-time']) {
      const node = detected.get(role)!
      expect(node.left + node.width).toBeLessThanOrEqual(card.left - 18)
    }
    const png = PNG.sync.read(await renderSvgToPng(svg, 1100))
    const pixels: { x: number; y: number }[] = []
    for (let y = 0; y < png.height; y++) {
      for (let x = 0; x < png.width; x++) {
        const i = (y * png.width + x) * 4
        if (png.data[i] === 192 && png.data[i + 1] === 0 && png.data[i + 2] === 255 && png.data[i + 3] === 255) pixels.push({ x, y })
      }
    }
    expect(pixels.length).toBeGreaterThan(20)
    const left = Math.min(...pixels.map(p => p.x)), right = Math.max(...pixels.map(p => p.x))
    const top = Math.min(...pixels.map(p => p.y)), bottom = Math.max(...pixels.map(p => p.y))
    expect(left - card.left).toBeGreaterThanOrEqual(80 * scale - 1)
    expect(left - card.left).toBeLessThan(80 * scale + 4)
    expect(right).toBeLessThan(card.left + card.width - 96 * scale)
    expect(Math.abs((top + bottom) / 2 - (card.top + card.height / 2))).toBeLessThan(4)
  })
  it('centers the profile, keeps UID profile-only and displays VIP and compact statistics', async () => {
    const card: CardData = { ...primaryCards[5], author: { ...primaryCards[5].author!, level: 5, vipLabel: '年度大会员' } }
    const tree = await layout(card)
    expect(find(tree, 'user-content')[0].props.style.alignItems).toBe('center')
    expect(find(tree, 'avatar')[0].props.style.width).toBe(150)
    expect(words(find(tree, 'user-id')[0])).toBe(`UID: ${card.id}`)
    expect(find(await layout(card, false), 'user-id')).toHaveLength(0)
    expect(words(find(tree, 'vip-label')[0])).toBe('年度大会员')
    expect(find(tree, 'vip-label')[0].props.style).toMatchObject({ padding: '3px 8px', borderRadius: 6, backgroundColor: '#FB7299' })
    expect(find(tree, 'user-stats')[0].props.style).toMatchObject({ justifyContent: 'center', borderRadius: 12 })
  })
  it.each(['dynamic', 'video', 'article', 'live', 'generic'] as const)('uses the same header avatar geometry for %s', async type => {
    for (const hasFrame of [false, true]) {
      const tree = await layout({ ...simple, type, author: { name: '作者', avatar: artwork.url, verifyType: 1,
        pendant: hasFrame ? artwork.url : undefined } })
      expect(find(tree, 'avatar-wrapper')[0].props.style.width).toBe(hasFrame ? 134 : 96)
      expect(find(tree, 'avatar')[0].props.style.width).toBe(hasFrame ? 84 : 96)
      expect(find(tree, 'verify-badge')[0].props.style).toMatchObject({ width: 32, height: 32, right: hasFrame ? 7 : -2, bottom: hasFrame ? 7 : -2 })
    }
  })
  it.each([false, true])('positions the profile verification on the avatar rim with frame=%s', async hasFrame => {
    const tree = await layout({ ...primaryCards[5], author: { ...primaryCards[5].author!, pendant: hasFrame ? artwork.url : undefined } })
    expect(find(tree, 'avatar-wrapper')[0].props.style).toMatchObject({ width: hasFrame ? 240 : 150, height: hasFrame ? 240 : 150 })
    expect(find(tree, 'avatar')[0].props.style).toMatchObject({ width: 150, height: 150 })
    expect(find(tree, 'verify-badge')[0].props.style).toMatchObject({ width: 34, height: 34, right: hasFrame ? 42 : 4, bottom: hasFrame ? 42 : 4 })
    if (hasFrame) expect(find(tree, 'avatar-frame')[0].props.style).toMatchObject({ width: 240, height: 240, top: 0, left: 0 })
    else expect(find(tree, 'avatar-frame')).toHaveLength(0)
  })
  it('keeps repost avatars compact and ignores their pendants', async () => {
    const tree = await layout({ ...primaryCards[2], original: { ...simple, author: { name: '原作者', avatar: artwork.url, pendant: artwork.url, verifyType: 0 } } })
    const original = find(tree, 'orig-header')[0]
    expect(find(original, 'avatar-wrapper')[0].props.style).toMatchObject({ width: 56, height: 56 })
    expect(find(original, 'avatar')[0].props.style).toMatchObject({ width: 56, height: 56 })
    expect(find(original, 'avatar-frame')).toHaveLength(0)
    expect(find(original, 'verify-badge')[0].props.style).toMatchObject({ width: 20, height: 20, right: -2, bottom: -2 })
  })
  it('falls back to an unframed avatar when the pendant cannot be loaded', async () => {
    const tree = await layout({ ...primaryCards[0], author: { ...primaryCards[0].author!, pendant: 'data:image/png;base64,AAAA' } })
    expect(find(tree, 'avatar-wrapper')[0].props.style.width).toBe(96)
    expect(find(tree, 'avatar-frame')).toHaveLength(0)
    expect(find(tree, 'verify-badge')[0].props.style.right).toBe(-2)
  })
  it.each([0, 1, 2, 3, 4, 5, 6, 7, 9, 10])('renders level %i with the original badge styling', async level => {
    const tree = await layout({ ...primaryCards[0], author: { name: '作者', level, vipLabel: '大会员' } })
    const badge = find(tree, 'author-level')[0]
    expect(words(badge)).toBe(`Lv${level}`)
    expect(badge.props.style).toMatchObject({ fontSize: 16, fontWeight: 700, padding: '3px 9px', borderRadius: 10, boxShadow: '0 2px 4px rgba(0,0,0,0.12)' })
    if (level >= 7) expect(badge.props.style.backgroundImage).toBe('linear-gradient(135deg, #FF0000, #FFB300, #FFFF00, #00FF00, #00FFFF, #0000FF, #8B00FF)')
    else expect(badge.props.style.backgroundColor).toBe(['#BFBFBF', '#BFBFBF', '#95DDB2', '#92D1E5', '#FFB37C', '#FF6C00', '#FF0000'][level])
    expect(find(tree, 'vip-label')).toHaveLength(0)
  })
  it.each([0, 1] as const)('preserves the official lightning badge and white ring for type %s', type => {
    const svg = Buffer.from(verifyIconUri(type).split(',')[1], 'base64').toString()
    expect(svg).toContain('<circle cx="512" cy="512" r="512" fill="#FFFFFF"/>')
    expect(svg).toContain(`<circle cx="512" cy="512" r="418.909091" fill="${type === 0 ? '#FFC62E' : '#4AC7FF'}"/>`)
    expect(svg).toContain('<path d="M474.112 763.950545')
    expect(svg).toContain('l-249.483636 255.208727z" fill="#FFFFFF"/>')
  })
  it.each(['dynamic', 'opus'] as const)('uses a feed type icon for %s instead of a comment bubble', type => {
    expect(typeIconUri(type)).toBe(iconUri('feed', '#FFFFFF'))
    expect(typeIconUri(type)).not.toBe(iconUri('comment', '#FFFFFF'))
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
    expect(blankLine.height - oneLine.height).toBeGreaterThanOrEqual(70)
    expect(blankLine.height - oneLine.height).toBeLessThanOrEqual(72)
    expect(countPixels(oneLine, [0, 161, 214, 255])).toBeGreaterThan(100)
  })
  it('uses compact blank-line spacers in dynamic and repost descriptions', async () => {
    const card: CardData = { ...simple, type: 'dynamic', title: '', description: '第一段\n \n\n第二段',
      original: { ...simple, title: '', description: '原文\n\n下一段' } }
    const tree = await layout(card)
    const body = find(tree, 'text-content')[0], original = find(tree, 'orig-text')[0]
    expect(find(body, 'text-spacer').map(spacer => spacer.props.style.height)).toEqual([18, 18])
    expect(find(original, 'text-spacer')[0].props.style.height).toBe(12)
    expect(find(body, 'text-line')).toHaveLength(2)
    expect(words(body)).toBe('第一段\n\n\n第二段')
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
    expect(bar.props.style).toMatchObject({ alignItems: 'center', gap: 48, paddingTop: 22, marginTop: 8, borderTop: '1px solid rgba(0, 0, 0, 0.08)' })
    expect(bar.props.style.backgroundColor).toBeUndefined()
    expect(find(bar, 'stat-value').map(words)).toEqual(['1', '2', '3'])
    expect(find(bar, 'stat-icon-转发')[0].props.src).toBe(iconUri('share', '#5A5F66'))
    expect(find(bar, 'stat-icon-评论')[0].props.style.width).toBe(32)
    for (const value of find(bar, 'stat-value')) expect(value.props.style).toMatchObject({ fontWeight: 500, color: '#5A5F66' })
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
  it.each(['00:00', '10:00', '12:00'])('keeps timed night mode on all day at UTC %s when the endpoints match', utc => {
    expect(isNightModeActive({ ...options, nightMode: 'timed', nightStart: '20:00', nightEnd: '20:00' }, new Date(`2026-12-03T${utc}:00Z`))).toBe(true)
  })
})

describe('card parity layouts', () => {
  const vote: NonNullable<CardData['vote']> = { title: '选路线', desc: '可多选的山路', choiceCnt: 2, joinNum: 10,
    options: [{ desc: '北线', image: artwork.url, count: 9 }, { desc: '南线', count: 6 }] }
  const embedded: NonNullable<CardData['embeddedCards']> = (['video', 'bangumi', 'live', 'article', 'common', 'generic', 'link_card'] as const)
    .map(kind => ({ kind, title: `资源 ${kind}`, cover: artwork.url, subtitle: '山间影像', desc: '资源介绍', badge: '推荐', stats: [{ label: '播放', value: 43 }] }))

  it.each([false, true])('wraps structured title and body with inline images and icons with night=%s', async night => {
    const types = ['link', 'bv', 'vote', 'lottery', 'goods'] as const
    const card: CardData = { ...simple, type: 'opus', description: '旧正文',
      titleRichText: [{ type: 'text', text: '标题' }, { type: 'emoji', text: '[微笑]', emojiUrl: artwork.url }],
      richText: [{ type: 'text', text: '正文 ' }, { type: 'emoji', text: '[微笑]', emojiUrl: artwork.url },
        { type: 'emoji', text: '[缺失]', emojiUrl: 'data:image/png;base64,AAAA' },
        { type: 'topic', text: '#山野#' }, { type: 'at', text: '@林间' }, ...types.map(type => ({ type, text: ` ${type} ` }))] }
    const tree = await layout(card, true, night)
    expect(find(tree, 'rich-emoji').map(node => node.props.style.width)).toEqual([42, 30])
    expect(words(tree)).toContain('[缺失]')
    expect(words(tree)).not.toMatch(/旧正文|\[微笑\]/)
    for (const role of ['rich-topic', 'rich-at', ...types.map(type => `rich-${type}`)]) {
      expect(find(tree, role)[0].props.style.color).toBe(night ? '#4FC3F7' : '#00A1D6')
    }
    for (const type of types) expect(find(tree, `rich-icon-${type}`)).toHaveLength(1)
    const fallback = await layout({ ...simple, description: '@林间 https://example.test/a' }, true, night)
    expect(find(fallback, 'rich-at')).toHaveLength(1)
    expect(find(fallback, 'rich-icon-link')).toHaveLength(1)
  })

  it('collects all component artwork recursively and fetches shared remote assets once', async () => {
    const base = 'https://example.test/'
    const fields = ['avatar', 'pendant', 'decoration', 'plate', 'cover', 'gallery', 'poster', 'emoji', 'title-emoji', 'choice', 'embedded', 'section']
    const assetsFor = (id: string): CardData => {
      const url = (key: string) => `${base}${id}/${key}.png`
      return { ...simple, id, author: { name: '作者', avatar: url('avatar'), pendant: url('pendant'), decorationCard: url('decoration'), nameplate: url('plate') },
        cover: { url: url('cover') }, images: [{ url: url('gallery') }], media: [{ type: 'video', poster: url('poster'), url: `${base}video.mp4` }],
        richText: [{ type: 'emoji', text: '[微笑]', emojiUrl: url('emoji') }], titleRichText: [{ type: 'emoji', text: '[星星]', emojiUrl: url('title-emoji') }],
        vote: { options: [{ desc: '路线', image: url('choice') }] }, embeddedCards: [{ kind: 'video', title: '视频', cover: url('embedded') }],
        sections: [{ title: 'UP 主', count: 1, items: [{ id: '1', title: '林间', avatar: url('section') }] }] }
    }
    const card = { ...assetsFor('root'), latestDynamic: assetsFor('latest'), original: { ...assetsFor('orig'), original: assetsFor('nested') } }
    const urls = ['root', 'latest', 'orig', 'nested'].flatMap(id => fields.map(field => `${base}${id}/${field}.png`))
    expect(collectCardImageUrls(card).sort()).toEqual(urls.sort())
    const request = vi.fn<HttpClient['request']>().mockImplementation(async url => ({ url, status: 200, headers: new Headers(), body: Buffer.from(artwork.url.split(',')[1], 'base64') }))
    const loader = new ImageLoader({ ...offlineHttp, request })
    const [first, second] = await Promise.all([loader.loadMany(urls), loader.loadMany(urls)])
    expect(first).toEqual(second)
    expect(first.size).toBe(urls.length)
    await loader.loadMany(urls)
    expect(request).toHaveBeenCalledTimes(urls.length)
  })

  it('renders vote totals, result fills and all resource kinds in both the original and the main dynamic', async () => {
    const original: CardData = { ...simple, type: 'article', isArticleOrig: true, description: '转发专栏摘要。', richText: [{ type: 'topic', text: '#转发专栏#' }],
      cover: artwork, images: [artwork], vote, embeddedCards: embedded }
    const card: CardData = { ...simple, type: 'dynamic', vote, embeddedCards: embedded, original }
    const tree = await layout(card)
    expect(find(tree, 'vote-card')).toHaveLength(2)
    expect(find(tree, 'vote-option-image')).toHaveLength(2)
    expect(find(tree, 'vote-progress').map(node => node.props.style.width)).toEqual(['60%', '40%', '60%', '40%'])
    expect(words(find(tree, 'vote-footer')[0])).toContain('10 人参与 · 多选 · 最多选 2 项')
    expect(find(tree, 'embedded-card')).toHaveLength(14)
    for (const role of ['resource-cover', 'resource-badge', 'resource-subtitle', 'resource-description', 'resource-stats']) expect(find(tree, role)).toHaveLength(14)
    const quote = find(tree, 'orig-article')[0]
    expect(find(quote, 'cover')[0].props.style).toMatchObject({ width: 260, height: 146 })
    expect(find(quote, 'gallery')).toHaveLength(0)
    expect(find(quote, 'article-excerpt')[0].props.style).toMatchObject({ display: 'block', lineClamp: 3, overflow: 'hidden' })
    expect(words(quote)).toContain('#转发专栏#')
    expect(formatText(card)).toContain('投票 · 选路线 · 可多选的山路 · 10 人参与')
    expect(formatText(card)).toContain('转发原内容 · 中文预览 · #转发专栏#')
  })

  it('limits article excerpts to three lines in the rendered PNG with either plain or rich text', async () => {
    const base: CardData = { ...simple, type: 'article', cover: artwork, images: [artwork, artwork] }
    const intro = '沿着山路去看海。\n晨雾从河岸升起。\n今天的风从山谷吹来。'
    const long = `${intro}\n${'更多不该完整显示的正文。\n'.repeat(8)}`
    for (const rich of [false, true]) {
      const article = (body: string): CardData => rich ? { ...base, richText: [{ type: 'emoji', text: '[微笑]', emojiUrl: artwork.url }, { type: 'text', text: body }] }
        : { ...base, description: body }
      const shortPng = PNG.sync.read(await renderer.render(article(intro)))
      const longPng = PNG.sync.read(await renderer.render(article(long)))
      expect(Math.abs(shortPng.height - longPng.height)).toBeLessThanOrEqual(1)
    }
    const tree = await layout({ ...base, description: long })
    expect(find(tree, 'cover')).toHaveLength(1)
    expect(find(tree, 'cover')[0].props.style.height).toBe(559)
  })

  it('adds the profile medal, fourth statistic and compact attachments to the latest dynamic', async () => {
    const latestDynamic: CardData = { ...simple, type: 'dynamic', title: '', richText: [{ type: 'text', text: '刚刚发的动态' },
      { type: 'emoji', text: '[微笑]', emojiUrl: artwork.url }], vote,
      images: [1, 2, 3, 4].map(index => ({ ...artwork, url: artwork.url.replace(',', `,${' '.repeat(index)}`) })),
      embeddedCards: embedded.filter(resource => resource.kind === 'article') }
    const user: CardData = { ...primaryCards[5], author: { name: '作者', nameplate: artwork.url, medalName: '小山', medalLevel: 12 },
      stats: [...primaryCards[5].stats!, { label: '播放', value: 62000 }], latestDynamic }
    const tree = await layout(user)
    expect(find(tree, 'nameplate')[0].type).toBe('img')
    expect(words(find(tree, 'medal-badge')[0])).toBe('小山Lv12')
    expect(words(find(tree, 'user-stats')[0])).toContain('6.2万播放')
    expect(find(tree, 'grid-image')).toHaveLength(3)
    expect(find(tree, 'vote-summary')).toHaveLength(1)
    expect(find(tree, 'vote-option')).toHaveLength(0)
    expect(find(tree, 'resource-title')).toHaveLength(1)
    expect(words(find(tree, 'latest-dynamic')[0])).toContain('最近动态刚刚发的动态')
    const video = await layout({ ...user, latestDynamic: { ...latestDynamic, embeddedCards: embedded.slice(0, 1) } })
    expect(find(video, 'grid-image')).toHaveLength(0)
    expect(words(find(video, 'cover-badge')[0])).toBe('视频')
    expect(formatText(user)).toContain('最近动态 · 刚刚发的动态[微笑]')
  })

  it('renders every subscription in two columns and supports help groups with legacy list fallback', async () => {
    const users = Array.from({ length: 14 }, (_, i) => ({ id: String(i), title: `用户 ${i}`, avatar: artwork.url, verifyType: 0 as const,
      description: `UID ${i} · 待重试` }))
    const card: CardData = { ...simple, type: 'subscriptionList', items: [{ id: 'old', title: '旧数据' }], sections: [
      { title: 'UP 主', count: users.length, items: users }, { title: '番剧', count: 1, items: [{ id: '773', title: '山行', badge: '连载中', description: 'ss773' }] },
    ] }
    const tree = await layout(card)
    expect(find(tree, 'section-item')).toHaveLength(15)
    expect(find(tree, 'verify-badge')).toHaveLength(14)
    expect(find(tree, 'section-item')[0].props.style.width).toBe(490)
    expect(find(tree, 'section-item-id').map(words)).toContain('ID: 773')
    expect(find(tree, 'section-item-id').map(words)).toContain('UID: 13')
    const hidden = await layout(card, false)
    expect(words(hidden)).not.toMatch(/UID|773/)
    expect(words(hidden)).toContain('待重试')
    expect(words(tree)).not.toContain('旧数据')
    expect(words(await layout({ ...card, sections: undefined }))).toContain('旧数据')
    expect(formatText(card)).toMatch(/UP 主（14）[\s\S]*用户 13[\s\S]*番剧（1）/)
    const help: CardData = { ...simple, type: 'help', sections: [{ title: '订阅命令', count: 1,
      items: [{ id: 'sub', title: '/订阅 UP', description: '关注 UP 主的动态' }] }] }
    expect(words(await layout(help))).toContain('订阅命令/订阅 UP关注 UP 主的动态')
    expect(formatText(help)).toContain('/订阅 UP · 关注 UP 主的动态')
  })

  it('uses type overrides, charging and multipart labels and canonical live room IDs', async () => {
    const card: CardData = { ...primaryCards[0], type: 'interactive_video', isCharging: true,
      pages: [{ page: 1, cid: 5, part: '第一节' }, { page: 2, cid: 6, part: '第二节' }] }
    const tree = await layout(card)
    expect(words(find(tree, 'type-badge')[0])).toBe('充电互动视频')
    expect(words(find(tree, 'page-count')[0])).toBe('共 2 P')
    expect(find(await layout(card, true, false, { showTypeBadge: false, labelConfig: { interactive_video: true } }), 'type-badge')).toHaveLength(1)
    expect(find(await layout(card, true, false, { labelConfig: { interactive_video: false } }), 'type-badge')).toHaveLength(0)
    const live = { ...primaryCards[4], roomId: '456', stats: [{ label: '看过', value: 36000 }, { label: '分区', value: '生活 · 日常' }] }
    const liveTree = await layout(live)
    expect(words(find(liveTree, 'pub-time')[0])).toBe('直播间: 456')
    expect(find(liveTree, 'stat-label').map(words)).toEqual(['看过', '分区'])
    expect(formatText(live)).toContain('直播间 456')
  })

  it('uses platform and family label switches as fallbacks for exact card types', async () => {
    const families = {
      douyin_video: 'douyin', douyin_note: 'douyin', douyin_live_photo: 'douyin',
      xhs_note: 'xiaohongshu', xhs_video: 'xiaohongshu', bangumi: 'bangumi', ep: 'bangumi', media: 'bangumi',
      interactive_video: 'video', opus: 'dynamic',
    } satisfies Partial<Record<CardData['type'], string>>
    for (const [type, family] of Object.entries(families) as [keyof typeof families, string][]) {
      const card: CardData = { ...simple, type }
      expect(resolveCardTheme(card, { ...options, labelConfig: { [family]: false } }).showTypeBadge).toBe(false)
      expect(resolveCardTheme(card, { ...options, showTypeBadge: false, labelConfig: { [family]: true } }).showTypeBadge).toBe(true)
      expect(resolveCardTheme(card, { ...options, labelConfig: { [family]: false, [type]: true } }).showTypeBadge).toBe(true)
    }
  })

  it('keeps external gallery badges compact and identifies live photos and XHS videos', async () => {
    const images = [1, 2, 3, 4, 5].map(index => ({ width: 100, height: 200, url: artwork.url.replace(',', `,${' '.repeat(index)}`) }))
    const tree = await layout({ ...simple, type: 'douyin_live_photo', livePhotoCount: 5, images })
    expect(words(find(tree, 'type-badge')[0])).toBe('抖音实况')
    expect(words(find(tree, 'live-photo-count')[0])).toBe('实况 5 组')
    expect(find(tree, 'image-type-badge').map(words)).toEqual(Array(4).fill('长图'))
    expect(find(tree, 'note-more')[0].props.style).toMatchObject({ right: 8, bottom: 8, padding: '4px 13px' })
    expect(find(tree, 'note-more')[0].props.style.width).toBeUndefined()
    const video = await layout({ ...simple, type: 'xhs_video', cover: artwork })
    expect(words(find(video, 'type-badge')[0])).toBe('小红书视频')
    expect(find(video, 'cover')).toHaveLength(1)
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
  it('downloads and caches missing fonts with sha256 verification and mirror fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'subx-fonts-'))
    try {
      const regularBytes = Buffer.from('fake-regular-font-bytes')
      const boldBytes = Buffer.from('fake-bold-font-bytes')
      const specs: BundledFontSpec[] = [
        {
          file: 'TestFont-Regular.ttf',
          weight: 400,
          sha256: createHash('sha256').update(regularBytes).digest('hex'),
          urls: ['https://mirror-1.example/reg.ttf', 'https://mirror-2.example/reg.ttf'],
        },
        {
          file: 'TestFont-Bold.ttf',
          weight: 700,
          sha256: createHash('sha256').update(boldBytes).digest('hex'),
          urls: ['https://mirror-1.example/bold.ttf'],
        },
      ]
      const calls: string[] = []
      const http: HttpClient = {
        async request(url) {
          calls.push(url)
          if (url === 'https://mirror-1.example/reg.ttf') {
            return { status: 502, headers: {}, body: Buffer.alloc(0), url }
          }
          if (url === 'https://mirror-2.example/reg.ttf') {
            return { status: 200, headers: {}, body: regularBytes, url }
          }
          return { status: 200, headers: {}, body: boldBytes, url }
        },
        async json() { throw new Error('unused') },
        async text() { throw new Error('unused') },
      }
      const fonts = await loadBundledFonts({ http, cacheDir: dir, specs })
      expect(fonts.map(f => f.weight)).toEqual([400, 700])
      expect(calls.filter(url => url.endsWith('/reg.ttf'))).toEqual([
        'https://mirror-1.example/reg.ttf',
        'https://mirror-2.example/reg.ttf',
      ])
      expect(calls.filter(url => url.endsWith('/bold.ttf'))).toEqual(['https://mirror-1.example/bold.ttf'])
      expect(await readFile(join(dir, 'TestFont-Regular.ttf'))).toEqual(regularBytes)
      expect(await readFile(join(dir, 'TestFont-Bold.ttf'))).toEqual(boldBytes)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('prioritizes domestic China mirrors for NotoSansSC and MiSans fallback specs', () => {
    for (const spec of [...FONT_SPECS, ...MISANS_FONT_SPECS]) {
      expect(spec.urls[0]).toMatch(/^https:\/\/ghfast\.top\//)
      expect(spec.urls[1]).toMatch(/^https:\/\/gh-proxy\.org\//)
    }
    expect(MISANS_FONT_SPECS.map(s => s.file)).toEqual(['MiSans-Regular.ttf', 'MiSans-Bold.ttf'])
  })

  it('falls back to MiSans specs and rejects invalid non-font responses when primary fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'subx-misans-fallback-'))
    try {
      const validTtfRegular = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00]), Buffer.from('misans-regular')])
      const validTtfBold = Buffer.concat([Buffer.from('OTTO', 'ascii'), Buffer.from('misans-bold')])
      const primarySpecs: BundledFontSpec[] = [
        { file: 'MissingPrimary-Regular.ttf', weight: 400, sha256: 'deadbeef', urls: ['https://primary.example/reg.ttf'] },
        { file: 'MissingPrimary-Bold.ttf', weight: 700, sha256: 'deadbeef', urls: ['https://primary.example/bold.ttf'] },
      ]
      const fallbackSpecs: BundledFontSpec[] = [
        { file: 'FallbackMiSans-Regular.ttf', weight: 400, urls: ['https://bad.example/reg.ttf', 'https://good.example/reg.ttf'] },
        { file: 'FallbackMiSans-Bold.ttf', weight: 700, urls: ['https://good.example/bold.ttf'] },
      ]
      const http: HttpClient = {
        async request(url) {
          if (url.startsWith('https://primary.example/')) {
            return { status: 503, headers: {}, body: Buffer.alloc(0), url }
          }
          if (url === 'https://bad.example/reg.ttf') {
            return { status: 200, headers: {}, body: Buffer.from('<html>404</html>'), url }
          }
          if (url === 'https://good.example/reg.ttf') {
            return { status: 200, headers: {}, body: validTtfRegular, url }
          }
          return { status: 200, headers: {}, body: validTtfBold, url }
        },
        async json() { throw new Error('unused') },
        async text() { throw new Error('unused') },
      }
      expect(isValidFontBytes(Buffer.from('<html>404</html>'))).toBe(false)
      expect(isValidFontBytes(validTtfRegular)).toBe(true)
      expect(isValidFontBytes(validTtfBold)).toBe(true)

      const fonts = await loadBundledFonts({ http, cacheDir: dir, specs: primarySpecs, fallbackSpecs, systemFontDirs: [] })
      expect(fonts.map(f => [f.name, f.weight])).toEqual([['NotoSansSC', 400], ['NotoSansSC', 700]])
      expect(Buffer.from(fonts[0].data)).toEqual(validTtfRegular)
      expect(Buffer.from(fonts[1].data)).toEqual(validTtfBold)
      expect(await readFile(join(dir, 'FallbackMiSans-Regular.ttf'))).toEqual(validTtfRegular)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to container/system fonts and prefers CJK fonts when all downloads fail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'subx-sysfont-fallback-'))
    const sysDir = join(dir, 'sys-fonts')
    const nestedDir = join(sysDir, 'cjk')
    try {
      await mkdir(nestedDir, { recursive: true })
      const latinBytes = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00]), Buffer.from('latin-only')])
      const cjkRegular = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00]), Buffer.from('wqy-regular')])
      const cjkBold = Buffer.concat([Buffer.from('OTTO', 'ascii'), Buffer.from('wqy-bold')])
      await writeFile(join(sysDir, 'DejaVuSans.ttf'), latinBytes)
      await writeFile(join(sysDir, 'Corrupt.ttf'), Buffer.from('not-a-font'))
      await writeFile(join(nestedDir, 'WenQuanYi-Regular.ttf'), cjkRegular)
      await writeFile(join(nestedDir, 'WenQuanYi-Bold.otf'), cjkBold)

      const primarySpecs: BundledFontSpec[] = [
        { file: 'OfflinePrimary-Regular.ttf', weight: 400, sha256: 'deadbeef', urls: ['https://offline.example/reg.ttf'] },
        { file: 'OfflinePrimary-Bold.ttf', weight: 700, sha256: 'deadbeef', urls: ['https://offline.example/bold.ttf'] },
      ]
      const fonts = await loadBundledFonts({
        http: offlineHttp,
        cacheDir: join(dir, 'cache'),
        specs: primarySpecs,
        fallbackSpecs: [],
        systemFontDirs: [join(dir, 'nonexistent'), sysDir],
      })
      expect(fonts.map(f => [f.name, f.weight])).toEqual([['NotoSansSC', 400], ['NotoSansSC', 700]])
      expect(Buffer.from(fonts[0].data)).toEqual(cjkRegular)
      expect(Buffer.from(fonts[1].data)).toEqual(cjkBold)

      expect(await loadSystemFonts([join(dir, 'nonexistent')])).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('formats timestamps relatively like bili-qq-bot in Asia/Shanghai timezone', () => {
    const now = new Date('2026-12-07T19:38:00+08:00')
    expect(formatTimestamp(Date.parse('2026-12-07T19:37:30+08:00') / 1000, now)).toBe('刚刚')
    expect(formatTimestamp(Date.parse('2026-12-07T19:23:00+08:00') / 1000, now)).toBe('15分钟前')
    expect(formatTimestamp(Date.parse('2026-12-07T12:00:00+08:00') / 1000, now)).toBe('7小时前')
    expect(formatTimestamp(Date.parse('2026-12-06T12:00:00+08:00') / 1000, now)).toBe('昨天 12:00')
    expect(formatTimestamp(Date.parse('2026-12-05T09:05:00+08:00') / 1000, now)).toBe('前天 09:05')
    expect(formatTimestamp(Date.parse('2026-11-01T08:30:00+08:00') / 1000, now)).toBe('11月01日 08:30')
    expect(formatTimestamp(Date.parse('2025-12-07T12:00:00+08:00') / 1000, now)).toBe('2025年12月07日 12:00')
  })

  it('renders compact common embedded cards with proportional square icon and subtle inline badge', async () => {
    const squarePng = new PNG({ width: 120, height: 120 })
    const squareUri = `data:image/png;base64,${PNG.sync.write(squarePng).toString('base64')}`
    const tree = await layout({
      ...simple,
      type: 'dynamic',
      embeddedCards: [{
        kind: 'common',
        badge: '相关游戏',
        title: '原神',
        subtitle: '角色扮演/二次元/冒险',
        desc: '跨越尘世的探索之旅',
        cover: squareUri,
      }],
    })
    const coverNode = find(tree, 'resource-cover')[0]
    expect(coverNode.props.style?.width).toBe(116)
    expect(coverNode.props.style?.height).toBe(116)
    const badgeNode = find(tree, 'resource-badge')[0]
    expect(badgeNode.props.style?.backgroundColor).toBeUndefined()
    expect(words(badgeNode)).toBe('相关游戏')
    const cardNodes = nodes(find(tree, 'embedded-card')[0])
    const idx = (role: string) => cardNodes.findIndex(n => n.props['data-layout'] === role)
    expect(idx('resource-badge')).toBeLessThan(idx('resource-title'))
    expect(idx('resource-title')).toBeLessThan(idx('resource-subtitle'))
    expect(idx('resource-subtitle')).toBeLessThan(idx('resource-description'))
  })
})
