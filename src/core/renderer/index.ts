import satori from 'satori'
import type { CardData, HttpClient } from '../../types.js'
import { cardPictureUrls, collectCardImageUrls, ImageLoader, type ResolvedImage } from './images.js'
import { formatDuration, formatNumber, formatTimestamp, truncateText } from './format.js'
import { buildQrSvg, createQrMatrix } from './qr.js'
import { DESIGN_TOKENS as tokens, resolveCardTheme, type CardTheme, type RendererOptions } from './theme.js'
import { loadBundledFonts, renderSvgToPng } from './wasm.js'

export { formatText } from './format.js'
export { renderQr } from './qr.js'

type Style = Record<string, string | number>
interface Element {
  type: 'div' | 'img'
  key: null
  props: { style: Style; children?: (Element | string)[]; src?: string }
}
type Child = Element | string | undefined
function box(style: Style, ...children: Child[]): Element {
  const present = children.filter((child): child is Element | string => child !== undefined && child !== '')
  return { type: 'div', key: null, props: { style: { display: 'flex', ...style }, children: present } }
}
function column(style: Style, ...children: Child[]): Element {
  return box({ flexDirection: 'column', gap: tokens.itemGap, ...style }, ...children)
}
function image(src: string, width: number | string, height: number, radius: number): Element {
  return { type: 'img', key: null, props: { src, style: { width, height, objectFit: 'cover', borderRadius: radius, flexShrink: 0 } } }
}
function text(value: string | undefined, style: Style = {}, limit = 320): Element | undefined {
  const content = truncateText(value, limit)
  if (content) return box({ whiteSpace: 'pre-wrap', wordBreak: 'break-word', ...style }, content)
}

function cardLayout(card: CardData, theme: CardTheme, assets: Map<string, ResolvedImage | null>, showId: boolean): Element {
  function resolve(url?: string) {
    const asset = url && assets.get(url.trim())
    return asset || null
  }
  const caption = { fontSize: theme.captionSize, color: theme.subtextColor }
  const title = text(card.title, { fontSize: theme.titleSize, fontWeight: 700, lineHeight: 1.25 }, 120)
  const description = (data: CardData) => data.description?.trim() === data.title.trim() ? undefined : text(data.description)
  function author(data: CardData, size = 54): Element | undefined {
    if (!data.author) return
    const { name, avatar, verified, label } = data.author
    const photo = resolve(avatar)
    const portrait = photo ? image(photo.dataUri, size, size, size / 2) : box({
      width: size, height: size, borderRadius: size / 2, alignItems: 'center',
      justifyContent: 'center', backgroundColor: theme.softBg, flexShrink: 0,
    }, Array.from(name)[0])
    const credit = [verified && '认证', label].filter(Boolean).join(' · ')
    return box({ alignItems: 'center', gap: 14 }, portrait, column({ gap: 2, flex: 1 },
      text(name, { fontWeight: 700 }, 54), text(credit, caption, 80)))
  }
  function pictures(data: CardData): ResolvedImage[] {
    return cardPictureUrls(data).flatMap(url => resolve(url) ?? []).slice(0, 9)
  }
  const photos = pictures(card)
  function gallery(list: ResolvedImage[], width: number): Element | undefined {
    if (!list.length) return
    const cols = Math.min(list.length, 3)
    const cell = Math.floor((width - (cols - 1) * 10) / cols)
    const height = cols === 1 ? Math.min(480, Math.round(cell * list[0].height / list[0].width)) : Math.round(cell * 0.78)
    return box({ flexWrap: 'wrap', gap: 10 }, ...list.map(p => image(p.dataUri, cell, height, tokens.mediaRadius)))
  }
  const meta = text([card.type === 'live' && (card.liveStatus === 1 ? '直播中' : '未开播'), formatTimestamp(card.publishedAt), formatDuration(card.duration)].filter(Boolean).join('   ·   '), caption)
  const details = [author(card), title, meta, description(card)]
  const width = theme.width - 2 * (theme.containerPadding + theme.cardPadding + 1)
  let body: Element
  switch (card.type) {
    case 'bangumi': case 'media': case 'ep': case 'douyin': case 'douyin_note': case 'douyin_video': case 'xiaohongshu': case 'xhs_note': {
      const poster = photos[0]
      const info = column({ flex: 1, justifyContent: 'center' }, ...details)
      const portrait = poster && image(poster.dataUri, 270,
        Math.min(420, Math.max(190, Math.round(270 * poster.height / poster.width))), tokens.mediaRadius)
      body = column({}, box({ gap: tokens.sectionGap }, portrait, info), gallery(photos.slice(1), width))
      break
    }
    case 'dynamic': case 'opus': {
      const orig = card.original
      body = column({}, ...details, gallery(photos, width), orig && column({ padding: 20, borderLeft: `4px solid ${theme.badge.color}`, borderRadius: tokens.smallRadius, backgroundColor: theme.softBg },
        text('转发原动态', caption), author(orig), text(orig.title, { fontWeight: 700 }, 120), description(orig), gallery(pictures(orig), width - 44)))
      break
    }
    case 'article':
      body = column({}, title, author(card), meta, gallery(photos, width), description(card))
      break
    case 'user':
      body = column({}, author(card, 104), card.title !== card.author?.name ? title : undefined, meta, description(card), gallery(photos, width))
      break
    case 'video': case 'live':
      body = column({}, photos[0] && image(photos[0].dataUri, width, Math.round(width * 9 / 16), tokens.mediaRadius), ...details)
      break
    default:
      body = column({}, title, author(card), meta, description(card), gallery(photos, width))
  }
  const allItems = card.items ?? []
  const items = allItems.slice(0, 12).map(item => column({ padding: '12px 18px', gap: 4, backgroundColor: theme.softBg, borderRadius: tokens.smallRadius },
    text(item.title, { fontWeight: 700 }, 90), text(item.description, caption, 100)))
  const stats = card.stats?.map(s => column({ gap: 2, paddingRight: 28 }, text(formatNumber(s.value), { fontSize: theme.subtitleSize, fontWeight: 700 }, 40), text(s.label, caption, 30)))
  const url = card.url.trim()
  // Version 40 at error correction M holds 2331 bytes in byte mode.
  const matrix = url && Buffer.byteLength(url) <= 2331 ? createQrMatrix(url) : undefined
  const qrSize = matrix ? Math.max(96, 2 * (matrix.size + 8)) : 0
  const qr = matrix && buildQrSvg(matrix, { pixelSize: qrSize })
  const footer = box({ alignItems: 'center', justifyContent: 'space-between', gap: 16, borderTop: `1px solid ${theme.dividerColor}`, paddingTop: 18 },
    column({ gap: 4, flex: 1 }, text('SubX', { ...caption, fontWeight: 700 }), showId && card.id ? text(card.id, caption, 96) : undefined),
    qr ? box({ gap: 12, alignItems: 'center' }, text('扫码查看', caption), image(`data:image/svg+xml;base64,${Buffer.from(qr).toString('base64')}`, qrSize, qrSize, 0)) : text(url, caption, 90))
  return column({ width: theme.width, padding: theme.containerPadding, borderRadius: theme.outerRadius, overflow: 'hidden', fontFamily: 'NotoSansSC', fontSize: theme.bodySize, lineHeight: 1.45, color: theme.textColor,
    backgroundImage: [...theme.gradientLayers, theme.baseGradient].join(', ') },
    column({ gap: tokens.sectionGap, padding: theme.cardPadding, borderRadius: tokens.innerRadius, backgroundColor: theme.cardBg, border: `1px solid ${theme.cardBorder}` },
      box({ alignSelf: 'flex-start', padding: '5px 16px', borderRadius: 22, fontSize: theme.captionSize, color: theme.badgeTextColor, fontWeight: 700, backgroundImage: theme.badgeBg }, truncateText(theme.badge.label, 32)),
      body, items.length ? column({ gap: 8 }, ...items, allItems.length > items.length ? text(`共 ${allItems.length} 项`, caption) : undefined) : undefined,
      stats?.length ? box({ gap: 16, flexWrap: 'wrap', padding: '14px 20px', borderRadius: tokens.smallRadius, backgroundColor: theme.softBg }, ...stats) : undefined, footer))
}

export class CardRenderer {
  private readonly images: ImageLoader
  constructor(http: HttpClient, private readonly options: RendererOptions) {
    this.images = new ImageLoader(http)
  }
  async render(card: CardData): Promise<Buffer> {
    const theme = resolveCardTheme(card, this.options)
    const [fonts, assets] = await Promise.all([loadBundledFonts(), this.images.loadMany(collectCardImageUrls(card))])
    const svg = await satori(cardLayout(card, theme, assets, this.options.showId), { width: theme.width, fonts })
    return renderSvgToPng(svg, theme.width)
  }
}
