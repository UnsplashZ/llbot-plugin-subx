import { Resvg } from '@resvg/resvg-wasm'
import type { CardData } from '../../types.js'
import { cardPictureUrls, type ResolvedImage } from './images.js'
import { normalizeHexColor } from './theme.js'
import { ensureResvgInitialized } from './wasm.js'

function vibrantColor(pixels: Uint8Array): string | undefined {
  const buckets = new Map<number, { red: number; green: number; blue: number; weight: number }>()
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const [red, green, blue, alpha] = pixels.subarray(offset, offset + 4)
    const maximum = Math.max(red, green, blue), minimum = Math.min(red, green, blue)
    const spread = maximum - minimum, saturation = maximum ? spread / maximum : 0
    const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    if (alpha < 128 || saturation < 0.2 || luminance < 30 || luminance > 225) continue
    const hue = maximum === red ? (green - blue) / spread : maximum === green ? (blue - red) / spread + 2 : (red - green) / spread + 4
    const key = Math.floor(((hue + 6) % 6) * 2)
    const weight = saturation * alpha / 255
    const bucket = buckets.get(key) ?? { red: 0, green: 0, blue: 0, weight: 0 }
    bucket.red += red * weight
    bucket.green += green * weight
    bucket.blue += blue * weight
    bucket.weight += weight
    buckets.set(key, bucket)
  }
  const dominant = [...buckets.values()].sort((first, second) => second.weight - first.weight)[0]
  if (!dominant) return undefined
  const channels = [dominant.red, dominant.green, dominant.blue].map(channel => channel / dominant.weight)
  const maximum = Math.max(...channels), minimum = Math.min(...channels)
  const midpoint = (maximum + minimum) / 2
  const lightness = Math.max(77, Math.min(178, midpoint))
  const saturationScale = Math.min(1, 153 / (maximum - minimum))
  return '#' + channels.map(channel => Math.round(lightness + (channel - midpoint) * saturationScale).toString(16).padStart(2, '0')).join('').toUpperCase()
}

export async function extractContentColor(image: ResolvedImage): Promise<string | undefined> {
  try {
    await ensureResvgInitialized()
    const resvg = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><image href="${image.dataUri}" width="16" height="16" preserveAspectRatio="xMidYMid slice"/></svg>`)
    try {
      const rendered = resvg.render()
      try {
        return vibrantColor(rendered.pixels)
      } finally {
        rendered.free()
      }
    } finally {
      resvg.free()
    }
  } catch {
    return undefined
  }
}

export async function resolveContentColors(card: CardData, assets: Map<string, ResolvedImage | null>): Promise<string[]> {
  const primary = cardPictureUrls(card).map(url => assets.get(url)).find(image => image)
  const { author } = card
  const dynamic = card.type === 'dynamic' || card.type === 'opus'
  const authorColor = dynamic && (normalizeHexColor(author?.fanColor, '') || normalizeHexColor(author?.cardFocusColor, ''))
  if (authorColor) return [authorColor]
  const decoration = dynamic && author?.decorationCard ? assets.get(author.decorationCard.trim()) : undefined
  const avatar = author?.avatar ? assets.get(author.avatar.trim()) : undefined
  for (const image of [decoration, primary, avatar]) {
    if (!image) continue
    const color = await extractContentColor(image)
    if (color) return [color]
  }
  return []
}
