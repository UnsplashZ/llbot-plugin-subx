import { PNG } from 'pngjs'
import { describe, expect, it, vi } from 'vitest'
import { extractContentColor, resolveContentColors } from '../../../src/core/renderer/colors.js'
import { CardRenderer } from '../../../src/core/renderer/index.js'
import { ImageLoader } from '../../../src/core/renderer/images.js'
import { hexToRgba, resolveCardTheme } from '../../../src/core/renderer/theme.js'
import { renderSvgToPng } from '../../../src/core/renderer/wasm.js'
import { offlineHttp, options, webpFixtures } from '../../fixtures/renderer.js'
import type { CardData } from '../../../src/types.js'

const card: CardData = { type: 'dynamic', id: '1', title: 'Content tint', url: '' }
function imageUri(colors: number[][]): string {
  const png = new PNG({ width: 16, height: 16 })
  for (let index = 0; index < 256; index++) png.data.set(colors[index % colors.length], index * 4)
  return `data:image/png;base64,${PNG.sync.write(png).toString('base64')}`
}

describe('content atmosphere layers', () => {
  it.each([false, true])('prepends the exact content layer with night=%s', night => {
    const config = { ...options, nightMode: night ? 'on' as const : 'off' as const }
    const theme = resolveCardTheme(card, config, new Date(), ['invalid', ' #12ab78 ', '#FF0000'])
    const alpha = night ? 0.16 : 0.18
    expect(theme.gradientLayers).toHaveLength(3)
    expect(theme.gradientLayers[0]).toBe(`radial-gradient(ellipse 96% 72% at 36% 14%, ${hexToRgba('#12AB78', alpha)} 0%, ${hexToRgba('#12AB78', alpha * 0.55)} 42%, ${hexToRgba('#12AB78', alpha * 0.22)} 68%, transparent 86%)`)
    const base = resolveCardTheme(card, config)
    expect(theme.gradientLayers.slice(1)).toEqual(base.gradientLayers)
    expect(theme.baseGradient).toBe(base.baseGradient)
    expect(theme.overlayGradient).toBe(base.overlayGradient)
  })
  it.each([{ colors: [] }, { colors: ['#abc', 'red', ''] }])('keeps both atmosphere layers when no valid tint is available: $colors', ({ colors }) => {
    expect(resolveCardTheme(card, options, new Date(), colors).gradientLayers).toHaveLength(2)
  })
})

describe('image color extraction', () => {
  const loader = new ImageLoader(offlineHttp)
  it('ignores white, black, neutral and transparent pixels and selects the dominant vibrant hue', async () => {
    const uri = imageUri([[255, 255, 255, 255], [0, 0, 0, 255], [140, 140, 140, 255], [200, 20, 40, 0],
      [40, 180, 80, 255], [40, 180, 80, 255], [40, 180, 80, 255], [40, 70, 190, 255]])
    expect(await extractContentColor((await loader.load(uri))!)).toBe('#28B450')
  })
  it('limits highly saturated and dark colors to a soft usable tint', async () => {
    const color = await extractContentColor((await loader.load(imageUri([[220, 0, 0, 255]])))!)
    expect(color).toBeDefined()
    const channels = color!.slice(1).match(/../g)!.map(value => parseInt(value, 16))
    expect(Math.max(...channels) - Math.min(...channels)).toBeLessThanOrEqual(153)
    expect(Math.min(...channels)).toBeGreaterThan(0)
  })
  it.each([[255, 255, 255, 255], [0, 0, 0, 255], [140, 140, 140, 255], [40, 180, 80, 0]])('has no tint for neutral or transparent content: %j', async (...rgba) => {
    expect(await extractContentColor((await loader.load(imageUri([rgba])))!)).toBeUndefined()
  })
  it.each(webpFixtures)('extracts a tint from decoded $name WebP', async fixture => {
    expect(await extractContentColor((await loader.load(fixture.url))!)).toMatch(/^#[0-9A-F]{6}$/)
  })
  it('samples a JPEG through the same raster path', async () => {
    const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAAAQEBAQAAAAAAAAAAAAAAAAAABQYQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCABEC//9k='
    const color = await extractContentColor((await loader.load(jpeg))!)
    const channels = color!.slice(1).match(/../g)!.map(value => parseInt(value, 16))
    expect(channels[1]).toBeGreaterThan(channels[0] + 100)
    expect(channels[1]).toBeGreaterThan(channels[2] + 80)
  })
  it('extracts GIF color and gracefully ignores undecodable image data', async () => {
    const image = (await loader.load('data:image/gif;base64,R0lGODlhAQABAIAAAP8AAP///ywAAAAAAQABAAACAkQBADs='))!
    expect(await extractContentColor(image)).toMatch(/^#[0-9A-F]{6}$/)
    expect(await extractContentColor({ ...image, dataUri: 'data:image/png;base64,AAAA' })).toBeUndefined()
  })
  it('prefers the primary picture and falls back to the avatar when necessary', async () => {
    const cover = imageUri([[40, 180, 80, 255]]), avatar = imageUri([[40, 70, 190, 255]])
    const neutral = imageUri([[255, 255, 255, 255]])
    const assets = await loader.loadMany([cover, avatar, neutral])
    const content = { ...card, cover: { url: cover }, author: { name: 'Author', avatar } }
    expect(await resolveContentColors(content, assets)).toEqual(['#28B450'])
    expect(await resolveContentColors({ ...content, cover: { url: neutral } }, assets)).toEqual(['#2846BE'])
    expect(await resolveContentColors({ ...content, cover: undefined, images: [{ url: cover }] }, assets)).toEqual(['#28B450'])
    expect(await resolveContentColors({ ...content, cover: { url: 'missing' } }, assets)).toEqual(['#2846BE'])
    expect(await resolveContentColors(card, assets)).toEqual([])
  })
  it.each(['dynamic', 'opus'] as const)('prefers explicit author colors and then decoration for %s', async type => {
    const decoration = imageUri([[160, 40, 100, 255]]), cover = imageUri([[40, 180, 80, 255]])
    const avatar = imageUri([[40, 70, 190, 255]]), neutral = imageUri([[255, 255, 255, 255]])
    const assets = await loader.loadMany([decoration, cover, avatar, neutral])
    const author = { name: 'Author', decorationCard: decoration, avatar }
    const data = { ...card, type, cover: { url: cover } }
    expect(await resolveContentColors({ ...data, author: { ...author, fanColor: ' #54a2bd ', cardFocusColor: '#123456' } }, assets)).toEqual(['#54A2BD'])
    expect(await resolveContentColors({ ...data, author: { ...author, fanColor: 'invalid', cardFocusColor: '#123456' } }, assets)).toEqual(['#123456'])
    expect(await resolveContentColors({ ...data, author }, assets)).toEqual(['#A02864'])
    expect(await resolveContentColors({ ...data, author: { ...author, decorationCard: neutral } }, assets)).toEqual(['#28B450'])
    expect(await resolveContentColors({ ...data, type: 'video', author: { ...author, fanColor: '#123456' } }, assets)).toEqual(['#28B450'])
  })
  it('tints the rendered background without additional image requests', async () => {
    const cover = imageUri([[40, 180, 80, 255]])
    const request = vi.fn(offlineHttp.request)
    const renderer = new CardRenderer({ ...offlineHttp, request }, options)
    const green = PNG.sync.read(await renderer.render({ ...card, cover: { url: cover } }))
    const neutral = PNG.sync.read(await renderer.render({ ...card, cover: { url: imageUri([[140, 140, 140, 255]]) } }))
    const offset = 4 * (40 * green.width + 500)
    expect(green.data[offset + 1] - green.data[offset]).toBeGreaterThan(neutral.data[offset + 1] - neutral.data[offset])
    expect(green.data[offset]).toBeLessThan(neutral.data[offset])
    expect(request).not.toHaveBeenCalled()
  })
  it('keeps the sampled color independent of the source PNG size', async () => {
    const buffer = await renderSvgToPng('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"><rect width="200" height="400" fill="#28B450"/></svg>')
    const image = (await loader.load(`data:image/png;base64,${buffer.toString('base64')}`))!
    expect(await extractContentColor(image)).toBe('#28B450')
  })
  it('samples a CDN preview through its original URL without another download', async () => {
    const url = 'https://i1.hdslb.com/bfs/new_dyn/long.png'
    const body = Buffer.from(imageUri([[40, 180, 80, 255]]).split(',')[1], 'base64')
    const request = vi.fn(offlineHttp.request).mockResolvedValue({ url, status: 200, headers: new Headers(), body })
    const data = { ...card, cover: { url, width: 1920, height: 15388 } }
    const assets = await new ImageLoader({ ...offlineHttp, request }).loadMany([data.cover])
    expect([...assets.keys()]).toEqual([url])
    expect(await resolveContentColors(data, assets)).toEqual(['#28B450'])
    expect(request).toHaveBeenCalledExactlyOnceWith(`${url}@1080w_1620h_!header.png`, expect.any(Object))
  })
})
