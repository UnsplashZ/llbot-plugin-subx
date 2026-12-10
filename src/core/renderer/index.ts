import satori from 'satori'
import type { CardData, HttpClient, StorageProvider } from '../../types.js'
import { resolveContentColors } from './colors.js'
import { collectCardImages, ImageLoader, type ImageLoaderOptions } from './images.js'
import { buildCardLayout } from './layout.js'
import { resolveCardTheme, type RendererOptions } from './theme.js'
import { loadBundledFonts, renderSvgToPng } from './wasm.js'

export { formatText } from './format.js'
export { renderQr } from './qr.js'

export class CardRenderer {
  private readonly images: ImageLoader
  constructor(
    private readonly http: HttpClient,
    private readonly options: RendererOptions,
    private readonly storage?: StorageProvider,
    imageOptions: ImageLoaderOptions = {},
  ) {
    this.images = new ImageLoader(http, imageOptions)
  }
  async render(card: CardData): Promise<Buffer> {
    const [fonts, assets] = await Promise.all([
      loadBundledFonts({ http: this.http, storage: this.storage }),
      this.images.loadMany(collectCardImages(card)),
    ])
    const theme = resolveCardTheme(card, this.options, new Date(), await resolveContentColors(card, assets))
    const svg = await satori(buildCardLayout(card, theme, assets, this.options.showId), { width: theme.width, fonts })
    return renderSvgToPng(svg, theme.width)
  }
}
