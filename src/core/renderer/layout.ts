import type { CardData } from '../../types.js'
import { formatDuration, formatNumber, formatTimestamp, truncateText } from './format.js'
import { iconUri, typeIconUri, verifyIconUri, type IconName } from './icons.js'
import { cardPictureUrls, type ResolvedImage } from './images.js'
import { DESIGN_TOKENS as tokens, hexToRgba, type CardTheme } from './theme.js'

type Style = Record<string, string | number>
export interface Element {
  type: 'div' | 'span' | 'img'
  key: null
  props: { style: Style; children?: (Element | string)[]; src?: string; 'data-layout'?: string }
}
type Child = Element | string | undefined
function box(style: Style, children: Child[], role?: string): Element {
  return { type: 'div', key: null, props: { style: { display: 'flex', ...style },
    children: children.filter((child): child is Element | string => child !== undefined && child !== ''), 'data-layout': role } }
}
function column(style: Style, children: Child[], role?: string): Element {
  return box({ flexDirection: 'column', gap: 20, ...style }, children, role)
}
function image(src: string, width: number, height: number, radius = 0, style: Style = {}, role?: string): Element {
  return { type: 'img', key: null, props: { src, style: { width, height, objectFit: 'cover', objectPosition: 'top',
    borderRadius: radius, flexShrink: 0, ...style }, 'data-layout': role } }
}
function text(value: string | undefined, style: Style = {}, limit = 2500, role?: string): Element | undefined {
  const content = truncateText(value, limit)
  if (content) return box({ whiteSpace: 'pre-wrap', wordBreak: 'break-word', ...style }, [content], role)
}

const levelColors = ['#BFBFBF', '#BFBFBF', '#95DDB2', '#92D1E5', '#FFB37C', '#FF6C00', '#FF0000']
const statIcons: Record<string, IconName> = {
  播放: 'view', 阅读: 'view', 浏览: 'view', 点赞: 'like', 获赞: 'like', 评论: 'comment', 弹幕: 'comment',
  讨论: 'comment', 转发: 'share', 分享: 'share', 收藏: 'star', 评分: 'star', 分区: 'star', 追番: 'heart', 人气: 'fire',
  粉丝: 'person', 关注: 'person',
}

export function buildCardLayout(card: CardData, theme: CardTheme, assets: Map<string, ResolvedImage | null>, showId: boolean): Element {
  const contentWidth = theme.width - 2 * (theme.containerPadding + theme.cardPadding + 1)
  const caption = { fontSize: 20, color: theme.subtextColor }
  function resolve(url?: string): ResolvedImage | undefined {
    return url ? assets.get(url.trim()) ?? undefined : undefined
  }
  function title(data: CardData, size = 42): Element | undefined {
    const value = data.title.trim()
    const firstLine = data.description?.trim().split('\n')[0].trim()
    if (!value || ((data.type === 'dynamic' || data.type === 'opus') && firstLine === value)) return
    return text(value, { fontSize: size, fontWeight: 700, lineHeight: 1.45 }, 1200, size === 42 ? 'title' : 'orig-title')
  }
  function description(data: CardData, original = false): Element | undefined {
    const value = truncateText(data.description, 4000)
    if (!value || value === '-' || (value === data.title.trim() && data.type !== 'dynamic' && data.type !== 'opus')) return
    const fontSize = original ? 20 : 30, lineHeight = original ? 1.7 : 1.75
    const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
    const children = value.split('\n').flatMap((line, index) => {
      const lineBreak = index ? box({ height: 0, fontSize: 0, lineHeight: 0 }, ['\n'], 'text-line-break') : undefined
      if (!line.trim()) return [lineBreak, box({ height: Math.round(fontSize * 0.6), flexShrink: 0 }, [], 'text-spacer')]
      const segments = line.split(/(#[^#]+#)/g).filter(Boolean).flatMap<Element>(part => {
        const topic = /^#[^#]+#$/.test(part)
        const words = topic ? [part] : Array.from(segmenter.segment(part), entry => entry.segment)
        return words.map<Element>(word => ({ type: 'span', key: null, props: {
          style: { flexShrink: 0, maxWidth: '100%', whiteSpace: 'pre-wrap',
            color: topic ? theme.isNight ? '#4FC3F7' : '#00A1D6' : original ? theme.subtextColor : theme.textColor }, children: [word],
        } }))
      })
      return [lineBreak,
        box({ flexWrap: 'wrap', alignItems: 'baseline', minHeight: fontSize * lineHeight, flexShrink: 0 }, segments, 'text-line')]
    })
    return column({ gap: 0, fontSize, lineHeight,
      whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 800, overflow: 'hidden',
      color: original ? theme.subtextColor : theme.textColor }, children, original ? 'orig-text' : 'text-content')
  }
  function avatar(data: CardData, size = 96, framed = true): Element | undefined {
    if (!data.author) return
    const author = data.author, photo = resolve(author.avatar), frame = framed ? resolve(author.pendant) : undefined
    const wrapperSize = frame ? (size === 150 ? 240 : 134) : size
    const photoSize = frame && size !== 150 ? 84 : size
    const frameSize = size === 150 ? 240 : 160
    const portrait = photo ? image(photo.dataUri, photoSize, photoSize, photoSize / 2,
      { ...(!frame || size === 150 ? { border: `${size === 150 ? 4 : 3}px solid ${theme.cardBg}` } : {}),
        boxShadow: '0 2px 8px rgba(0,0,0,0.08)' }, 'avatar')
      : box({ width: photoSize, height: photoSize, borderRadius: photoSize / 2, backgroundColor: theme.softBg,
        alignItems: 'center', justifyContent: 'center', fontSize: Math.round(photoSize * 0.4), fontWeight: 700 }, [Array.from(author.name)[0]], 'avatar')
    const verifyType = author.verifyType
    const verifySize = size === 56 ? 20 : size === 150 ? 34 : 32
    const offset = size === 150 ? (frame ? 42 : 4) : frame ? 7 : -2
    return box({ position: 'relative', width: wrapperSize, height: wrapperSize, overflow: 'visible', flexShrink: 0, alignItems: 'center', justifyContent: 'center' }, [
      portrait,
      frame ? image(frame.dataUri, frameSize, frameSize, 0, { position: 'absolute', top: (wrapperSize - frameSize) / 2,
        left: (wrapperSize - frameSize) / 2, objectFit: 'contain' }, 'avatar-frame') : undefined,
      verifyType !== undefined ? image(verifyIconUri(verifyType), verifySize, verifySize, verifySize / 2,
        { position: 'absolute', right: offset, bottom: offset, boxShadow: '0 2px 10px rgba(0,0,0,0.22)' }, 'verify-badge') : undefined,
    ], 'avatar-wrapper')
  }
  function authorName(data: CardData, profile = false): Element | undefined {
    if (!data.author) return
    const author = data.author, level = author.level
    return box({ alignItems: 'center', flexWrap: 'wrap', gap: profile ? 12 : 10, justifyContent: profile ? 'center' : 'flex-start' }, [
      text(author.name, { fontSize: 36, fontWeight: 700, letterSpacing: 0.3 }, 80, 'author-name'),
      level !== undefined ? text(`Lv${level}`, { fontSize: 16, fontWeight: 700, color: '#FFFFFF', padding: '3px 9px', borderRadius: 10,
        boxShadow: '0 2px 4px rgba(0,0,0,0.12)', ...(level >= 7
          ? { backgroundImage: 'linear-gradient(135deg, #FF0000, #FFB300, #FFFF00, #00FF00, #00FFFF, #0000FF, #8B00FF)' }
          : { backgroundColor: levelColors[Math.max(0, Math.floor(level))] }) }, 12, 'author-level') : undefined,
      profile && author.vipLabel ? text(author.vipLabel, { fontSize: 16, padding: '3px 8px', borderRadius: 6, color: '#FFFFFF', backgroundColor: '#FB7299' }, 32, 'vip-label') : undefined,
      data.type === 'live' ? text(data.liveStatus === 1 ? 'LIVE' : 'OFFLINE', { fontSize: 20, fontWeight: 700, padding: '6px 12px', borderRadius: 8,
        backgroundColor: data.liveStatus === 1 ? '#23B26D' : '#7B818A', color: '#FFFFFF' }, 12, 'live-status') : undefined,
    ], 'author-name-row')
  }
  function metadata(data: CardData): string {
    if (data.type === 'live') return `直播间: ${data.id}`
    const duration = formatDuration(data.duration)
    return [formatTimestamp(data.publishedAt), duration ? `时长: ${duration}` : ''].filter(Boolean).join(' • ')
  }
  function authorHeader(data: CardData): Element | undefined {
    if (!data.author) return text(metadata(data), caption, 120, 'pub-time')
    const decoration = resolve(data.author.decorationCard)
    return box({ alignItems: 'center', justifyContent: 'space-between', gap: 18 }, [
      box({ alignItems: 'center', gap: 18, flex: 1, minWidth: 0 }, [avatar(data), column({ gap: 6, flex: 1, minWidth: 0 }, [
        authorName(data), text(metadata(data), caption, 120, 'pub-time'),
      ], 'author-info')]),
      decoration ? box({ position: 'relative', height: 96, flexShrink: 0, alignItems: 'center', justifyContent: 'flex-end' }, [
        image(decoration.dataUri, Math.round(96 * decoration.width / decoration.height), 96, 0,
          { objectFit: 'contain', filter: 'drop-shadow(0 2px 8px rgba(0,0,0,0.1))' }, 'decoration-card'),
        data.author.fanNumber ? text(`No.${data.author.fanNumber}`, { position: 'absolute', top: 0, bottom: 0, left: 80, alignItems: 'center', fontSize: 26,
          fontWeight: 700, color: data.author.fanColor || theme.textColor }, 32, 'fan-number') : undefined,
      ]) : undefined,
    ], 'author-header')
  }
  function pictures(data: CardData) {
    return cardPictureUrls(data).flatMap(url => {
      const asset = resolve(url)
      if (!asset) return []
      const source = [data.cover, ...(data.images ?? [])].find(pic => pic?.url.trim() === url)
      const width = source?.width && source.width > 0 ? source.width : asset.width
      const height = source?.height && source.height > 0 ? source.height : asset.height
      const motion = /\.gif(?:[?#]|$)/i.test(url) || asset.mime === 'image/gif'
        || data.media?.some(media => media.type === 'live_photo' && (media.poster ?? media.url).trim() === url)
      return [{ asset, width, height, motion }]
    }).slice(0, 9)
  }
  function mediaBadge(label: string): Element | undefined {
    return text(label, { position: 'absolute', right: 8, bottom: 8, fontSize: 21, fontWeight: 700,
      padding: '4px 13px', borderRadius: 6, backgroundColor: 'rgba(0,0,0,0.52)', color: '#FFFFFF' }, 20, 'image-type-badge')
  }
  function gallery(data: CardData, width: number, external = false): Element | undefined {
    const photos = pictures(data)
    if (!photos.length) return
    const visible = external ? photos.slice(0, 4) : photos
    const total = external ? Math.max(photos.length, data.images?.length ?? 0) : photos.length
    const single = photos.length === 1
    const columns = external || photos.length === 2 || photos.length === 4 ? 2 : 3
    const cell = single ? width : (width - (columns - 1) * 12) / columns
    return box({ flexWrap: 'wrap', gap: 12, width }, visible.map((photo, index) => {
      const height = single ? Math.min(1500, Math.round(width * photo.height / photo.width)) : cell
      const remaining = external && index === 3 ? total - 4 : 0
      const badge = [photo.motion ? '动图' : '', single && photo.height / photo.width >= 1.8 ? '长图' : ''].filter(Boolean).join(' · ')
      return box({ position: 'relative', width: cell, height, borderRadius: single ? 18 : 10, overflow: 'hidden' }, [
        image(photo.asset.dataUri, cell, height, single ? 18 : 10, {}, single ? 'single-image' : 'grid-image'),
        badge ? mediaBadge(badge) : undefined,
        remaining > 0 ? box({ position: 'absolute', top: 0, left: 0, width: cell, height, alignItems: 'center', justifyContent: 'center',
          backgroundColor: 'rgba(0,0,0,0.45)', color: '#FFFFFF', fontSize: 52, fontWeight: 700 }, [`+${remaining}`], 'note-more') : undefined,
      ], 'image-item')
    }), 'images-grid')
  }
  function cover(data: CardData, width: number, external = false): Element | undefined {
    const photo = pictures(data)[0]
    if (!photo) return
    const height = external ? Math.min(1350, Math.round(width * photo.height / photo.width)) : Math.round(width * 9 / 16)
    return box({ position: 'relative', width, height, borderRadius: 18, overflow: 'hidden' }, [
      image(photo.asset.dataUri, width, height, 18, {}, 'cover'),
      external ? text(data.type.startsWith('douyin') ? '抖音' : '小红书', { position: 'absolute', left: 16, top: 16,
        padding: '8px 14px', fontSize: 20, borderRadius: 10, color: '#FFFFFF', backgroundColor: 'rgba(0,0,0,0.45)' }, 12, 'cover-badge') : undefined,
    ], 'cover-container')
  }
  function stats(data: CardData, action = false): Element | undefined {
    let entries = data.stats ?? []
    const order = action ? ['转发', '评论', '点赞'] : data.type === 'video' ? ['播放', '点赞', '评论'] : undefined
    if (order) entries = order.flatMap(label => entries.filter(entry => entry.label === label))
    if (!entries.length) return
    return box({ alignItems: 'center', flexWrap: 'wrap', gap: action ? 48 : 30, marginTop: 8,
      ...(action ? { borderTop: `1px solid ${theme.dividerColor}`, paddingTop: 22 } : {}) }, entries.map(entry =>
      box({ alignItems: 'center', gap: 10 }, [
        image(iconUri(statIcons[entry.label] ?? 'document', theme.subtextColor), action ? 32 : 30, action ? 32 : 30, 0, {}, `stat-icon-${entry.label}`),
        text(entry.label === '评分' ? String(entry.value) : formatNumber(entry.value), { fontSize: 26, fontWeight: 500, color: theme.subtextColor }, 80, 'stat-value'),
      ], 'stat-item')), action ? 'action-bar' : 'stats')
  }
  function original(data: CardData, width: number): Element {
    return column({ gap: 0, border: `2px solid ${theme.dividerColor}`, borderRadius: 18, overflow: 'hidden', backgroundColor: theme.cardBg }, [
      box({ padding: 16, gap: 12, alignItems: 'center', backgroundColor: theme.softBg, borderBottom: `2px solid ${theme.dividerColor}` }, [
        avatar(data, 56, false), column({ gap: 4 }, [text(data.author?.name, { fontSize: 20, fontWeight: 700 }, 80),
          text(formatTimestamp(data.publishedAt), { fontSize: 16, color: theme.subtextColor }, 80)]),
      ], 'orig-header'),
      column({ padding: 16, gap: 10 }, [title(data, 22), description(data, true), gallery(data, width - 36),
        data.original ? original(data.original, width - 36) : undefined], 'orig-content'),
    ], 'orig-card')
  }
  function items(data: CardData): Element | undefined {
    const all = data.items ?? [], shown = all.slice(0, 12)
    if (!shown.length) return
    return column({ gap: 8 }, [...shown.map(item => column({ gap: 4, padding: '12px 18px', backgroundColor: theme.softBg, borderRadius: 10 }, [
      text(item.title, { fontSize: 24, fontWeight: 700 }, 160), text(item.description, caption, 160),
    ])), all.length > shown.length ? text(`共 ${all.length} 项`, caption) : undefined], 'items')
  }

  let body: Element
  let trailingStats: Element | undefined
  switch (card.type) {
    case 'dynamic': case 'opus':
      body = column({}, [authorHeader(card), title(card), description(card), gallery(card, contentWidth),
        card.original ? original(card.original, contentWidth) : undefined, stats(card, true)], 'dynamic-content')
      break
    case 'video': case 'live':
      body = column({ gap: 0 }, [cover(card, contentWidth), column({ padding: '24px 8px 4px' }, [authorHeader(card), title(card), stats(card),
        card.type === 'video' ? description(card) : undefined], 'content')])
      break
    case 'user':
      body = column({ alignItems: 'center', textAlign: 'center' }, [avatar(card, 150), authorName(card, true) ?? title(card),
        showId ? text(`UID: ${card.id}`, { ...caption, fontSize: 16 }, 100, 'user-id') : undefined,
        text(card.description, { ...caption, fontSize: 18, lineHeight: 1.5, padding: '0 20px' }, 600, 'user-sign'),
        card.stats?.length ? box({ justifyContent: 'center', gap: 40, padding: '20px 40px', borderRadius: 12,
          backgroundColor: theme.isNight ? 'rgba(18,22,27,0.72)' : 'rgba(240,242,245,0.78)' },
          card.stats.map(entry => column({ gap: 4, alignItems: 'center' }, [text(formatNumber(entry.value), { fontSize: 24, fontWeight: 700 }, 40),
            text(entry.label, { ...caption, fontSize: 16 }, 30)])), 'user-stats') : undefined,
      ], 'user-content')
      break
    case 'bangumi': case 'ep': case 'media': {
      const poster = pictures(card)[0]
      body = column({}, [box({ gap: 28, alignItems: 'center' }, [poster ? image(poster.asset.dataUri, 330, 440, 18, {}, 'bangumi-cover') : undefined,
        column({ flex: 1, minWidth: 0 }, [title(card), text(card.statusText, { fontSize: 22, color: theme.subtextColor }, 240, 'status-line'), stats(card)])]),
        description(card)], 'bangumi-content')
      break
    }
    case 'douyin': case 'douyin_video': case 'douyin_note': case 'xiaohongshu': case 'xhs_note': {
      const video = card.type === 'douyin_video' || card.media?.some(media => media.type === 'video')
      body = video ? column({ gap: 0 }, [cover(card, contentWidth, true), column({ padding: '24px 8px 4px' }, [authorHeader(card), title(card), stats(card), description(card)], 'content')])
        : column({}, [authorHeader(card), title(card), description(card), gallery(card, contentWidth, true), stats(card)], 'note-content')
      break
    }
    case 'article':
      body = column({}, [authorHeader(card), gallery(card, contentWidth), title(card), description(card), stats(card)], 'article-content')
      break
    default:
      body = column({}, [title(card), authorHeader(card), description(card), gallery(card, contentWidth)])
      trailingStats = stats(card)
  }
  const badge = box({ alignSelf: 'flex-start', alignItems: 'center', gap: 12, padding: '16px 28px', marginBottom: 20, marginLeft: 6,
    fontSize: 28, fontWeight: 700, letterSpacing: 1, borderRadius: 18, color: theme.badgeTextColor, backgroundImage: theme.badgeBg,
    boxShadow: `0 8px 24px ${hexToRgba(theme.badge.color, 0.40)}, 0 2px 8px rgba(0,0,0,0.08)` }, [
    image(typeIconUri(card.type), 28, 28, 0, {}, 'type-icon'), text(theme.badge.label, {}, 60),
  ], 'type-badge')
  return column({ width: theme.width, padding: theme.containerPadding, gap: 0, borderRadius: theme.outerRadius, overflow: 'hidden',
    fontFamily: 'NotoSansSC', fontSize: theme.bodySize, lineHeight: 1.45, color: theme.textColor,
    backgroundImage: [theme.overlayGradient, ...theme.gradientLayers, theme.baseGradient].filter(Boolean).join(', ') }, [badge,
    column({ gap: tokens.sectionGap, padding: theme.cardPadding, borderRadius: 18, backgroundColor: theme.cardBg, border: `1px solid ${theme.cardBorder}`,
      boxShadow: theme.isNight ? '0 8px 32px rgba(0,0,0,0.4), 0 2px 8px rgba(0,0,0,0.2)' : '0 8px 32px rgba(0,0,0,0.08), 0 2px 8px rgba(0,0,0,0.04)' },
    [body, items(card), trailingStats], 'card'),
  ], 'container')
}
