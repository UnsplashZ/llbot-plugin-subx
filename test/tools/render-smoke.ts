import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import type { CardData } from '../../src/types.js'
import { CardRenderer } from '../../src/core/renderer/index.js'
import { foreground, longTailCards, offlineHttp, options, primaryCards, visualCases } from '../fixtures/renderer.js'
import { cardPictureUrls } from '../../src/core/renderer/images.js'

const output = new URL('../output/', import.meta.url)
await mkdir(output, { recursive: true })
const unexpectedRequests: string[] = []
const http = { ...offlineHttp, request: async (url: string) => { unexpectedRequests.push(url); return offlineHttp.request(url) } }
const renderers = { light: new CardRenderer(http, options), night: new CardRenderer(http, { ...options, nightMode: 'on' }) }
const cases = [...primaryCards.map(card => ({ card, name: card.type })), ...longTailCards.map(card => ({ card, name: card.type })), ...visualCases]
  .flatMap(test => (['light', 'night'] as const).map(theme => ({ ...test, theme })))
const manifest = []
const thumbnails: PNG[] = []
function checkContent(png: PNG, card: CardData, night: boolean) {
  assert.equal(png.width, 1100)
  assert.ok(png.height > 180 && png.height < 6000, `${card.type}: unexpected height ${png.height}`)
  assert.equal(png.data.length, png.width * png.height * 4)
  const luminance = (x: number, y: number) => {
    const i = 4 * (y * png.width + x)
    return (png.data[i] + png.data[i + 1] + png.data[i + 2]) / 3
  }
  const surface = luminance(700, 45)
  assert.ok(night ? surface < 70 : surface > 210, `${card.type}: surface color`)
  const artworkColors = new Set([foreground.join(',')])
  for (const url of cardPictureUrls(card)) {
    const source = PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'))
    for (let offset = 0; offset < source.data.length; offset += 4) {
      artworkColors.add(source.data.subarray(offset, offset + 3).join(','))
    }
  }
  let art = 0, ink = 0
  for (let y = 140; y < png.height - 40; y += 2) {
    for (let x = 52; x < png.width - 52; x += 2) {
      const i = (y * png.width + x) * 4
      if (artworkColors.has(png.data.subarray(i, i + 3).join(','))) art++
      if (night ? luminance(x, y) > 190 : luminance(x, y) < 85) ink++
    }
  }
  assert.ok(ink > 150, `${card.type}: missing body content`)
  if (card.cover || card.images || card.media) assert.ok(art > 1000, `${card.type}: missing fixture artwork`)
}
function thumbnail(png: PNG) {
  const thumb = new PNG({ width: 275, height: Math.ceil(png.height / 4) })
  for (let y = 0; y < thumb.height; y++) {
    for (let x = 0; x < thumb.width; x++) {
      const sums = [0, 0, 0, 0]
      const rows = Math.min(4, png.height - 4 * y)
      for (let dy = 0; dy < rows; dy++) {
        for (let dx = 0; dx < 4; dx++) {
          const start = 4 * ((4 * y + dy) * png.width + 4 * x + dx)
          for (let channel = 0; channel < 4; channel++) sums[channel] += png.data[start + channel]
        }
      }
      thumb.data.set(sums.map(sum => Math.round(sum / (4 * rows))), 4 * (y * thumb.width + x))
    }
  }
  return thumb
}
for (const { card, name, theme } of cases) {
  const buffer = await renderers[theme].render(card)
  const png = PNG.sync.read(buffer, { checkCRC: true })
  checkContent(png, card, theme === 'night')
  const file = `${name}-${theme}.png`
  await writeFile(new URL(file, output), buffer)
  manifest.push({ file, type: card.type, theme, width: png.width, height: png.height, bytes: buffer.length })
  thumbnails.push(thumbnail(png))
}
assert.deepEqual(unexpectedRequests, [])
const columns = 4, gap = 10
const heights = thumbnails.filter((_, i) => i % columns === 0).map((_, row) => Math.max(...thumbnails.slice(row * columns, row * columns + columns).map(p => p.height)))
const sheet = new PNG({ width: columns * (275 + gap) + gap, height: heights.reduce((h, row) => h + row + gap, gap) })
sheet.data.fill(255)
let y = gap
for (const [row, h] of heights.entries()) {
  thumbnails.slice(row * columns, (row + 1) * columns).forEach((p, col) => PNG.bitblt(p, sheet, 0, 0, p.width, p.height, gap + col * (275 + gap), y))
  y += h + gap
}
await writeFile(new URL('contact-sheet.png', output), PNG.sync.write(sheet))
await writeFile(new URL('render-manifest.json', output), JSON.stringify({ cards: manifest, contactSheet: 'contact-sheet.png' }, null, 2) + '\n')
console.log(`Verified ${manifest.length} cards in ${fileURLToPath(output)}`)
