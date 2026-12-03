import satori from 'satori'
import type { CardData, HttpClient } from '../../types.js'
import { collectCardImageUrls, ImageLoader } from './images.js'
import { buildCardLayout } from './layout.js'
import { resolveCardTheme, type RendererOptions } from './theme.js'
import { loadBundledFonts, renderSvgToPng } from './wasm.js'

export { formatText } from './format.js'
export { renderQr } from './qr.js'

export class CardRenderer {
  private readonly images: ImageLoader
  constructor(http: HttpClient, private readonly options: RendererOptions) {
    this.images = new ImageLoader(http)
  }
  async render(card: CardData): Promise<Buffer> {
    const theme = resolveCardTheme(card, this.options)
    const [fonts, assets] = await Promise.all([loadBundledFonts(), this.images.loadMany(collectCardImageUrls(card))])
    const svg = await satori(buildCardLayout(card, theme, assets, this.options.showId), { width: theme.width, fonts })
    return renderSvgToPng(svg, theme.width)
  }
}
