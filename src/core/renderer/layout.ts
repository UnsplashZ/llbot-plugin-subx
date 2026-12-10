import type { CardData, CardEmbeddedResource, CardListSection, CardRichNode, CardVote } from '../../types.js'
import { formatDuration, formatNumber, formatTimestamp, richTextValue, subscriptionItemDescription, truncateText, voteFooter } from './format.js'
import { iconUri, RICH_TEXT_ICONS, typeIconUri, verifyIconUri, type IconName } from './icons.js'
import { cardPictureUrls, type ResolvedImage } from './images.js'
import { DESIGN_TOKENS as tokens, hexToRgba, normalizeHexColor, type CardTheme } from './theme.js'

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
  if (!content) return
  const element = box({ whiteSpace: 'pre-wrap', wordBreak: 'break-word', ...style }, [content], role)
  return style.display === 'block' ? { ...element, type: 'span' } : element
}

const levelColors = ['#BFBFBF', '#BFBFBF', '#95DDB2', '#92D1E5', '#FFB37C', '#FF6C00', '#FF0000']
const statIcons: Record<string, IconName> = {
  播放: 'view', 阅读: 'view', 浏览: 'view', 点赞: 'like', 获赞: 'like', 评论: 'comment', 弹幕: 'comment',
  讨论: 'comment', 转发: 'share', 分享: 'share', 收藏: 'star', 评分: 'star', 分区: 'star', 追番: 'heart', 人气: 'fire',
  粉丝: 'person', 关注: 'person', 看过: 'view',
}
const resourceLabels: Partial<Record<CardEmbeddedResource['kind'], string>> = {
  video: '视频', bangumi: '番剧', live: '直播', article: '专栏', link_card: '链接',
}
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const highlightedText = /(#[^#\n]+#|@[\p{L}\p{N}_-]+|https?:\/\/[^\s<>，。！？、；]+)/gu

function plainNodes(value: string): CardRichNode[] {
  return value.split(highlightedText).flatMap((part, index) => {
    if (!part) return []
    const type = index % 2 === 0 ? 'text' : part.startsWith('#') ? 'topic' : part.startsWith('@') ? 'at' : 'link'
    return [{ type, text: part }]
  })
}

export function buildCardLayout(card: CardData, theme: CardTheme, assets: Map<string, ResolvedImage | null>, showId: boolean): Element {
  const contentWidth = theme.width - 2 * (theme.containerPadding + theme.cardPadding + 1)
  const caption = { fontSize: 20, color: theme.subtextColor }
  const highlight = theme.isNight ? '#4FC3F7' : '#00A1D6'
  function resolve(url?: string): ResolvedImage | undefined {
    return url ? assets.get(url.trim()) ?? undefined : undefined
  }
  function inline(nodes: CardRichNode[], style: Style, role: string, limit: number, lineClamp?: number): Element {
    const fontSize = Number(style.fontSize), lineHeight = Number(style.lineHeight)
    const lines: Element[][] = [[]]
    let remaining = limit
    for (const node of nodes) {
      if (remaining === 0) break
      const value = (node.text || node.url || '').replace(/\r\n?/g, '\n').replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
      const chars = Array.from(value)
      const clipped = chars.length > remaining ? chars.slice(0, remaining - 1).join('') + '…' : value
      remaining = Math.max(0, remaining - Math.max(1, chars.length))
      const emoji = node.type === 'emoji' ? resolve(node.emojiUrl) : undefined
      const current = () => lines[lines.length - 1]
      if (emoji) {
        current().push(image(emoji.dataUri, fontSize, fontSize, 0, { objectFit: 'contain', alignSelf: 'center' }, 'rich-emoji'))
        continue
      }
      const icon = RICH_TEXT_ICONS[node.type]
      const color = node.type === 'text' || node.type === 'emoji' ? String(style.color ?? theme.textColor) : highlight
      let needsIcon = Boolean(icon)
      for (const [index, part] of clipped.split('\n').entries()) {
        if (index) lines.push([])
        if (!part) continue
        const words = node.type === 'topic' || node.type === 'at' || node.type === 'emoji'
          ? [part] : Array.from(segmenter.segment(part), entry => entry.segment)
        for (const word of words) {
          const span: Element = { type: 'span', key: null, props: { style: { flexShrink: 0, maxWidth: '100%',
            whiteSpace: 'pre-wrap', wordBreak: 'break-word', color }, children: [word],
            'data-layout': node.type === 'text' ? undefined : node.type === 'emoji' ? 'rich-emoji-fallback' : `rich-${node.type}` } }
          if (icon && needsIcon && word.trim()) {
            needsIcon = false
            const size = Math.round(fontSize * 0.7)
            current().push(box({ alignItems: 'center', gap: 4, maxWidth: '100%', flexShrink: 0 }, [
              image(iconUri(icon, color), size, size, 0, {}, `rich-icon-${node.type}`),
              { ...span, props: { ...span.props, style: { ...span.props.style, flexShrink: 1, minWidth: 0 } } },
            ]))
          } else current().push(span)
        }
      }
    }
    const children = lines.flatMap((line, index) => {
      const lineBreak = index ? box({ height: 0, fontSize: 0, lineHeight: 0 }, ['\n'], 'text-line-break') : undefined
      if (!line.some(child => child.type === 'img' || child.props.children?.some(part => typeof part !== 'string' || part.trim()))) {
        return [lineBreak, box({ height: Math.round(fontSize * 0.6), flexShrink: 0 }, [], 'text-spacer')]
      }
      return [lineBreak,
        box({ flexWrap: 'wrap', alignItems: 'center', minHeight: fontSize * lineHeight, flexShrink: 0 }, line, 'text-line')]
    })
    const rows = { gap: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', ...style }
    if (lineClamp) {
      // Satori restricts block divs and clamps text nodes individually.
      return { ...box({ display: 'block', lineClamp, maxHeight: Math.round(fontSize * lineHeight * lineClamp), overflow: 'hidden' },
        [column(rows, children)], role), type: 'span' }
    }
    return column({ ...rows, maxHeight: 800, overflow: 'hidden' }, children, role)
  }
  function title(data: CardData, size = 42): Element | undefined {
    const value = richTextValue(data.titleRichText, data.title)
    const rich = data.titleRichText?.length ? data.titleRichText : undefined
    const firstLine = richTextValue(data.richText, data.description).split('\n')[0].trim()
    if ((!value && !rich) || (!rich && (data.type === 'dynamic' || data.type === 'opus') && firstLine === value)) return
    const style = { fontSize: size, fontWeight: 700, lineHeight: 1.45 }
    const role = size === 42 ? 'title' : 'orig-title'
    const parts = plainNodes(value)
    return rich || parts.some(part => part.type !== 'text')
      ? inline(rich ?? parts, style, role, 1200) : text(value, style, 1200, role)
  }
  function description(data: CardData, compact = false, excerpt = false): Element | undefined {
    const rich = data.richText?.length ? data.richText : undefined
    const value = truncateText(richTextValue(undefined, data.description), 4000)
    const headline = richTextValue(data.titleRichText, data.title)
    if (!rich && (!value || value === '-')) return
    if (headline && headline === richTextValue(rich, value) && data.type !== 'dynamic' && data.type !== 'opus'
      && (!rich || data.titleRichText?.length)) return
    const style = { fontSize: compact ? 20 : excerpt ? 26 : 30, lineHeight: compact ? 1.7 : excerpt ? 1.55 : 1.75,
      color: compact || excerpt ? theme.subtextColor : theme.textColor }
    const role = excerpt ? 'article-excerpt' : compact ? 'orig-text' : 'text-content'
    const parts = rich ?? plainNodes(value)
    if (excerpt && parts.every(part => part.type === 'text')) {
      return text(richTextValue(rich, value), { ...style, display: 'block', lineClamp: 3, overflow: 'hidden' }, 4000, role)
    }
    return inline(parts, style, role, 4000, excerpt ? 3 : undefined)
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
    const nameplate = resolve(author.nameplate)
    const plateLabel = nameplate || /^(https?:\/\/|\/\/|data:)/i.test(author.nameplate?.trim() ?? '') ? undefined : author.nameplate
    return box({ alignItems: 'center', flexWrap: 'wrap', gap: profile ? 12 : 10, justifyContent: profile ? 'center' : 'flex-start' }, [
      text(author.name, { fontSize: 36, fontWeight: 700, letterSpacing: 0.3 }, 80, 'author-name'),
      level !== undefined ? text(`Lv${level}`, { fontSize: 16, fontWeight: 700, color: '#FFFFFF', padding: '3px 9px', borderRadius: 10,
        boxShadow: '0 2px 4px rgba(0,0,0,0.12)', ...(level >= 7
          ? { backgroundImage: 'linear-gradient(135deg, #FF0000, #FFB300, #FFFF00, #00FF00, #00FFFF, #0000FF, #8B00FF)' }
          : { backgroundColor: levelColors[Math.max(0, Math.floor(level))] }) }, 12, 'author-level') : undefined,
      profile && author.vipLabel ? text(author.vipLabel, { fontSize: 16, padding: '3px 8px', borderRadius: 6, color: '#FFFFFF', backgroundColor: '#FB7299' }, 32, 'vip-label') : undefined,
      nameplate ? image(nameplate.dataUri, Math.min(104, Math.round(24 * nameplate.width / nameplate.height)), 24, 4, { objectFit: 'contain' }, 'nameplate')
        : text(plateLabel, { ...caption, fontSize: 16 }, 32, 'nameplate'),
      profile && author.medalName ? box({ alignItems: 'center', border: `1px solid ${hexToRgba(highlight, 0.45)}`, borderRadius: 6,
        overflow: 'hidden', fontSize: 16, fontWeight: 700, color: highlight, backgroundColor: hexToRgba(highlight, 0.10) }, [
        text(author.medalName, { padding: '3px 9px' }, 32),
        author.medalLevel === undefined ? undefined : text(`Lv${author.medalLevel}`, { padding: '3px 7px', color: theme.textColor,
          backgroundColor: hexToRgba(highlight, 0.22) }, 16),
      ], 'medal-badge') : undefined,
      data.type === 'live' ? text(data.liveStatus === 1 ? 'LIVE' : 'OFFLINE', { fontSize: 20, fontWeight: 700, padding: '6px 12px', borderRadius: 8,
        backgroundColor: data.liveStatus === 1 ? '#23B26D' : '#7B818A', color: '#FFFFFF' }, 12, 'live-status') : undefined,
    ], 'author-name-row')
  }
  function metadata(data: CardData): string {
    if (data.type === 'live') return `直播间: ${data.roomId ?? data.id}`
    const duration = formatDuration(data.duration)
    return [formatTimestamp(data.publishedAt), duration ? `时长: ${duration}` : ''].filter(Boolean).join(' • ')
  }
  function authorHeader(data: CardData): Element | undefined {
    if (!data.author) return text(metadata(data), caption, 120, 'pub-time')
    const { decorationCard, fanColor, fanNumber } = data.author
    const decoration = resolve(decorationCard)
    const naturalWidth = decoration ? 96 * decoration.width / decoration.height : 0
    // Keep the artwork and serial in the same coordinate system while reserving space for the author.
    const decorationScale = decoration ? Math.min(1, contentWidth / 2 / naturalWidth) : 1
    const decorationWidth = naturalWidth * decorationScale, decorationHeight = 96 * decorationScale
    const serialColor = fanColor?.trim().replace(/^#([\da-f])([\da-f])([\da-f])$/i, '#$1$1$2$2$3$3')
    return box({ alignItems: 'center', justifyContent: 'space-between', gap: 18 }, [
      box({ alignItems: 'center', gap: 18, flex: 1, minWidth: 0 }, [avatar(data), column({ gap: 6, flex: 1, minWidth: 0 }, [
        authorName(data), text(metadata(data), caption, 120, 'pub-time'),
      ], 'author-info')]),
      decoration ? box({ position: 'relative', height: decorationHeight, width: decorationWidth,
        flexShrink: 0 }, [
        image(decoration.dataUri, decorationWidth, decorationHeight, 0,
          { objectFit: 'contain', filter: 'drop-shadow(0 2px 8px rgba(0,0,0,0.1))' }, 'decoration-card'),
        fanNumber ? text(`No.${fanNumber}`, { position: 'absolute', top: 0, bottom: 0, left: 80 * decorationScale, alignItems: 'center',
          justifyContent: 'flex-start', fontSize: 26 * decorationScale, fontWeight: 700, lineHeight: 1,
          color: normalizeHexColor(serialColor, '#555555'), whiteSpace: 'nowrap' }, 32, 'fan-number') : undefined,
      ], 'decoration-card-wrapper') : undefined,
    ], 'author-header')
  }
  function pictures(data: CardData) {
    return cardPictureUrls(data).flatMap(url => {
      const asset = resolve(url)
      if (!asset) return []
      const source = [data.cover, ...(data.images ?? [])].find(pic => pic?.url.trim() === url)
      const width = source?.width && source.width > 0 ? source.width : asset.sourceDimensions?.width ?? asset.width
      const height = source?.height && source.height > 0 ? source.height : asset.sourceDimensions?.height ?? asset.height
      const motion = /\.gif(?:[?#]|$)/i.test(url) || asset.mime === 'image/gif'
        || data.media?.some(media => media.type === 'live_photo' && (media.poster ?? media.url).trim() === url)
      return [{ asset, width, height, motion }]
    }).slice(0, 9)
  }
  function mediaBadge(label: string, role = 'image-type-badge', side = 'right'): Element | undefined {
    return text(label, { position: 'absolute', [side]: 8, bottom: 8, fontSize: 21, fontWeight: 700,
      padding: '4px 13px', borderRadius: 6, backgroundColor: 'rgba(0,0,0,0.60)', color: '#FFFFFF' }, 40, role)
  }
  function gallery(data: CardData, width: number, external = false, limit = external ? 4 : 9, label?: string): Element | undefined {
    const photos = pictures(data)
    if (!photos.length) return
    const visible = photos.slice(0, limit)
    const total = Math.max(photos.length, data.images?.length ?? 0)
    const single = visible.length === 1 && limit !== 3
    const columns = external || visible.length === 2 || visible.length === 4 ? 2 : 3
    const cell = single ? width : (width - (columns - 1) * 12) / columns
    return box({ flexWrap: 'wrap', gap: 12, width }, visible.map((photo, index) => {
      const ratio = photo.asset.cropped ? photo.asset.height / photo.asset.width : photo.height / photo.width
      const height = single ? Math.min(1500, Math.round(width * ratio)) : cell
      const remaining = external && index === limit - 1 ? total - limit : 0
      const badge = [photo.motion ? (data.type === 'douyin_live_photo' ? '实况' : '动图') : '', photo.height / photo.width >= 1.8 ? '长图' : ''].filter(Boolean).join(' · ')
      return box({ position: 'relative', width: cell, height, borderRadius: single ? 18 : 10, overflow: 'hidden' }, [
        image(photo.asset.dataUri, cell, height, single ? 18 : 10, {}, single ? 'single-image' : 'grid-image'),
        index === 0 ? coverBadge(label) : undefined,
        badge ? mediaBadge(badge, 'image-type-badge', remaining > 0 ? 'left' : 'right') : undefined,
        remaining > 0 ? mediaBadge(`+${remaining}`, 'note-more') : undefined,
      ], 'image-item')
    }), 'images-grid')
  }
  function coverBadge(label: string | undefined): Element | undefined {
    return text(label, { position: 'absolute', left: 16, top: 16, padding: '8px 14px', fontSize: 20, borderRadius: 10,
      color: '#FFFFFF', backgroundColor: 'rgba(0,0,0,0.60)' }, 32, 'cover-badge')
  }
  function cover(data: CardData, width: number, external = false, label?: string): Element | undefined {
    const photo = pictures(data)[0]
    if (!photo) return
    const height = external ? Math.min(1350, Math.round(width * photo.height / photo.width)) : Math.round(width * 9 / 16)
    return box({ position: 'relative', width, height, borderRadius: 18, overflow: 'hidden' }, [
      image(photo.asset.dataUri, width, height, 18, {}, 'cover'),
      coverBadge(label ?? (external ? (data.type.startsWith('douyin') ? '抖音' : '小红书') : undefined)),
    ], 'cover-container')
  }
  function stats(data: CardData, action = false): Element | undefined {
    let entries = data.stats ?? []
    const order = action ? ['转发', '评论', '点赞'] : data.type === 'video' || data.type === 'interactive_video' ? ['播放', '点赞', '评论'] : undefined
    if (order) entries = order.flatMap(label => entries.filter(entry => entry.label === label))
    if (!entries.length) return
    return box({ alignItems: 'center', flexWrap: 'wrap', gap: action ? 48 : 30, marginTop: 8,
      ...(action ? { borderTop: `1px solid ${theme.dividerColor}`, paddingTop: 22 } : {}) }, entries.map(entry =>
      box({ alignItems: 'center', gap: 10 }, [
        image(iconUri(statIcons[entry.label] ?? 'document', theme.subtextColor), action ? 32 : 30, action ? 32 : 30, 0, {}, `stat-icon-${entry.label}`),
        column({ gap: 0 }, [data.type === 'live' ? text(entry.label, { ...caption, fontSize: 16 }, 20, 'stat-label') : undefined,
          text(entry.label === '评分' || entry.label === '分区' ? String(entry.value) : formatNumber(entry.value),
            { fontSize: 26, fontWeight: 500, color: theme.subtextColor }, 80, 'stat-value')]),
      ], 'stat-item')), action ? 'action-bar' : 'stats')
  }
  function chip(label: string | undefined, role?: string): Element | undefined {
    return text(label, { alignSelf: 'flex-start', padding: '4px 10px', borderRadius: 6, fontSize: 17, fontWeight: 700,
      color: highlight, backgroundColor: hexToRgba(highlight, 0.12) }, 40, role)
  }
  function voteCard(vote: CardVote, summary = false): Element {
    const { title, desc, options } = vote
    const total = Math.max(vote.joinNum ?? 0, options.reduce((sum, option) => sum + (option.count ?? 0), 0))
    return column({ backgroundColor: theme.softBg, border: `1px solid ${theme.dividerColor}`, borderRadius: 14, padding: 16, gap: 10 }, [
      box({ alignItems: 'center', gap: 10 }, [image(iconUri('vote', highlight), 27, 27),
        text(title || desc || '投票', { fontSize: 24, fontWeight: 700, flex: 1 }, 180, 'vote-title')]),
      title && desc !== title ? text(desc, caption, 220, 'vote-description') : undefined,
      ...(!summary ? options.map(option => {
        const photo = resolve(option.image)
        const count = option.count ?? 0
        const percent = total > 0 ? Math.round(100 * count / total) : 0
        return box({ position: 'relative', alignItems: 'center', gap: 14, padding: '12px 16px', minHeight: 54,
          backgroundColor: theme.cardBg, borderRadius: 9, overflow: 'hidden' }, [
          box({ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${percent}%`, backgroundColor: hexToRgba(highlight, 0.18) }, [], 'vote-progress'),
          photo ? image(photo.dataUri, 54, 54, 6, {}, 'vote-option-image') : undefined,
          text(option.desc, { fontSize: 22, flex: 1, minWidth: 0 }, 200, 'vote-option-label'),
          text(`${formatNumber(count)} 票 · ${percent}%`, { ...caption, fontSize: 18, flexShrink: 0, marginLeft: 'auto' }, 60, 'vote-option-result'),
        ], 'vote-option')
      }) : []),
      text(voteFooter(vote).join(' · '), { ...caption, fontSize: 18 }, 120, 'vote-footer'),
    ], summary ? 'vote-summary' : 'vote-card')
  }
  function resourceCard(resource: CardEmbeddedResource, summary: boolean): Element {
    const photo = summary ? undefined : resolve(resource.cover)
    const badge = resource.badge?.trim() || resourceLabels[resource.kind]
    const compact = resource.kind === 'common' || resource.kind === 'generic' || resource.kind === 'link_card'
    const coverHeight = compact ? 116 : 110
    const coverWidth = photo
      ? Math.max(88, Math.min(206, Math.round(coverHeight * (photo.width / Math.max(1, photo.height)))))
      : 196
    const statsLine = summary ? undefined : text(
      resource.stats?.map(({ label, value }) => `${label} ${label === '评分' ? value : formatNumber(value)}`).join(' · '),
      { ...caption, fontSize: compact ? 16 : 17 }, 250, 'resource-stats',
    )
    return box({ alignItems: 'center', gap: 14, padding: 12, borderRadius: 12,
      border: `1px solid ${theme.dividerColor}`, backgroundColor: theme.softBg }, [
      photo ? image(photo.dataUri, coverWidth, coverHeight, compact ? 12 : 8, {}, 'resource-cover') : undefined,
      compact
        ? column({ flex: 1, minWidth: 0, gap: 4 }, [
          badge ? text(badge, { fontSize: 16, fontWeight: 500, color: theme.subtextColor, lineHeight: 1.2 }, 60, 'resource-badge') : undefined,
          text(resource.title, { fontSize: 23, fontWeight: 700, lineHeight: 1.3, display: 'block', lineClamp: 1, overflow: 'hidden' }, 200, 'resource-title'),
          text(resource.subtitle, { ...caption, fontSize: 16, lineHeight: 1.25, display: 'block', lineClamp: 1, overflow: 'hidden' }, 150, 'resource-subtitle'),
          summary ? undefined : text(resource.desc, { ...caption, fontSize: 16, lineHeight: 1.25, display: 'block', lineClamp: 1, overflow: 'hidden' }, 240, 'resource-description'),
          statsLine,
        ])
        : column({ flex: 1, minWidth: 0, gap: 5 }, [
          box({ alignItems: 'center', flexWrap: 'wrap', gap: 8 }, [chip(badge, 'resource-badge'),
            text(resource.subtitle, { ...caption, fontSize: 18 }, 150, 'resource-subtitle')]),
          text(resource.title, { fontSize: 23, fontWeight: 700, display: 'block', lineClamp: 2, overflow: 'hidden' }, 200, 'resource-title'),
          summary ? undefined : text(resource.desc, { ...caption, display: 'block', lineClamp: 2, overflow: 'hidden' }, 240, 'resource-description'),
          statsLine,
        ]),
    ], 'embedded-card')
  }
  function attachments(data: CardData, summary = false): Child[] {
    return [
      data.vote ? voteCard(data.vote, summary) : undefined,
      ...(data.embeddedCards ?? []).map(resource => resourceCard(resource, summary)),
    ]
  }
  function original(data: CardData, width: number): Element {
    const innerWidth = width - 36
    const article = data.isArticleOrig
    return column({ gap: 0, border: `2px solid ${theme.dividerColor}`, borderRadius: 18, overflow: 'hidden', backgroundColor: theme.cardBg }, [
      box({ padding: 16, gap: 12, alignItems: 'center', backgroundColor: theme.softBg, borderBottom: `2px solid ${theme.dividerColor}` }, [
        avatar(data, 56, false), column({ gap: 4 }, [text(data.author?.name, { fontSize: 20, fontWeight: 700 }, 80),
          text(formatTimestamp(data.publishedAt), { fontSize: 16, color: theme.subtextColor }, 80)]),
      ], 'orig-header'),
      column({ padding: 16, gap: 10 }, [
        ...(article ? [box({ gap: 16, alignItems: 'flex-start' }, [
          cover(data, Math.min(260, Math.floor(innerWidth * 0.34))),
          column({ gap: 8, flex: 1, minWidth: 0 }, [title(data, 26), description(data, true, true)]),
        ], 'orig-article')] : [title(data, 22), description(data, true), gallery(data, innerWidth)]),
        ...attachments(data), data.original ? original(data.original, innerWidth) : undefined,
      ], 'orig-content'),
    ], 'orig-card')
  }
  function latestDynamic(data: CardData): Element {
    const width = contentWidth - 42
    const video = data.embeddedCards?.find(resource => resource.kind === 'video' && resource.cover)
    const media = data.media?.find(media => media.type === 'video')
    const videoPoster = media?.poster ?? video?.cover
    const videoCard = data.type === 'video' || data.type === 'interactive_video' || !!(media || videoPoster)
    return column({ alignSelf: 'stretch', textAlign: 'left', gap: 12, padding: 20, borderRadius: 14,
      border: `1px solid ${theme.dividerColor}`, backgroundColor: theme.softBg }, [
      sectionHeading('最近动态'), title(data, 24), description(data, true),
      videoCard ? cover(videoPoster ? { ...data, cover: { url: videoPoster } } : data, Math.min(width, 380), false, '视频')
        : gallery(data, width, false, 3),
      ...attachments(data, true),
    ], 'latest-dynamic')
  }
  function sectionHeading(heading: string, count?: number): Element {
    return box({ gap: 10, alignItems: 'center' }, [
      box({ width: 5, height: 23, borderRadius: 3, backgroundColor: highlight, flexShrink: 0 }, []),
      text(heading, { fontSize: tokens.sectionTitleSize, fontWeight: 700 }, 80),
      count === undefined ? undefined : chip(String(count), 'section-count'),
    ], 'section-heading')
  }
  function listSection(section: CardListSection, help: boolean): Element {
    const cardWidth = (contentWidth - 14) / 2
    return column({ gap: 12 }, [sectionHeading(section.title, help ? undefined : section.count),
      box({ flexWrap: 'wrap', gap: 14 }, section.items.map(item => box({ width: help ? contentWidth : cardWidth,
        alignItems: 'center', flexShrink: 0, gap: 14, padding: '12px 16px', borderRadius: 10, backgroundColor: theme.softBg }, [
        help ? undefined : avatar({ ...card, author: { name: item.title, avatar: item.avatar, verifyType: item.verifyType } }, 56, false),
        column({ flex: 1, minWidth: 0, gap: 3 }, [
          text(item.title, { fontSize: help ? 22 : 24, fontWeight: 700, color: help ? highlight : theme.textColor }, 160, 'section-item-title'),
          !help && showId && item.id ? text(`${section.title.includes('番剧') ? 'ID' : 'UID'}: ${item.id}`, { ...caption, fontSize: 16 }, 100, 'section-item-id') : undefined,
          text(help ? item.description : subscriptionItemDescription(item), { ...caption, fontSize: 18 }, 240, 'section-item-description'),
        ]),
        chip(item.badge, 'section-item-badge'),
      ], 'section-item'))),
    ], 'list-section')
  }
  function items(data: CardData): Element | undefined {
    const all = data.items ?? [], shown = data.type === 'subscriptionList' ? all : all.slice(0, 12)
    if (!shown.length) return
    return column({ gap: 8 }, [...shown.map(item => column({ gap: 4, padding: '12px 18px', backgroundColor: theme.softBg, borderRadius: 10 }, [
      text(item.title, { fontSize: 24, fontWeight: 700 }, 160),
      text(data.type === 'subscriptionList' && !showId ? subscriptionItemDescription(item) : item.description, caption, 160),
    ])), all.length > shown.length ? text(`共 ${all.length} 项`, caption) : undefined], 'items')
  }

  let body: Element
  let trailingStats: Element | undefined
  const videoPreview = (data: CardData, external = false) => column({ gap: 0 }, [
    cover(data, contentWidth, external),
    column({ padding: '24px 8px 4px' }, [authorHeader(data), title(data),
      data.pages && data.pages.length > 1 ? chip(`共 ${data.pages.length} P`, 'page-count') : undefined,
      stats(data), data.type === 'live' ? undefined : description(data)], 'content'),
  ])
  switch (card.type) {
    case 'dynamic': case 'opus':
      body = column({}, [authorHeader(card), title(card), description(card), gallery(card, contentWidth),
        ...attachments(card), card.original ? original(card.original, contentWidth) : undefined, stats(card, true)], 'dynamic-content')
      break
    case 'video': case 'interactive_video': case 'live':
      body = videoPreview(card)
      break
    case 'user': {
      const profileStats = ['粉丝', '关注', '播放', '获赞'].map(label => ({ label, value: card.stats?.find(entry => entry.label === label)?.value }))
      body = column({ alignItems: 'center', textAlign: 'center' }, [avatar(card, 150), authorName(card, true) ?? title(card),
        showId ? text(`UID: ${card.id}`, { ...caption, fontSize: 16 }, 100, 'user-id') : undefined,
        text(card.description, { ...caption, fontSize: 18, lineHeight: 1.5, padding: '0 20px' }, 600, 'user-sign'),
        box({ justifyContent: 'center', gap: 40, padding: '20px 40px', borderRadius: 12,
          backgroundColor: theme.isNight ? 'rgba(18,22,27,0.72)' : 'rgba(240,242,245,0.78)' },
          profileStats.map(entry => column({ gap: 4, alignItems: 'center' }, [text(entry.value === undefined ? '—' : formatNumber(entry.value), { fontSize: 24, fontWeight: 700 }, 40),
            text(entry.label, { ...caption, fontSize: 16 }, 30)])), 'user-stats'),
        card.latestDynamic ? latestDynamic(card.latestDynamic) : undefined,
      ], 'user-content')
      break
    }
    case 'bangumi': case 'ep': case 'media': {
      const poster = pictures(card)[0]
      body = column({}, [box({ gap: 28, alignItems: 'center' }, [poster ? image(poster.asset.dataUri, 330, 440, 18, {}, 'bangumi-cover') : undefined,
        column({ flex: 1, minWidth: 0, gap: 12 }, [title(card), text(card.subtitle, { ...caption, fontSize: 24 }, 240, 'subtitle'),
          text(card.statusText, { fontSize: 22, color: highlight }, 240, 'status-line'), stats(card)])]),
        description(card)], 'bangumi-content')
      break
    }
    case 'douyin': case 'douyin_video': case 'douyin_note': case 'douyin_live_photo': case 'xiaohongshu': case 'xhs_note': case 'xhs_video': {
      const video = card.type === 'douyin_video' || card.type === 'xhs_video' ||
        ((card.type === 'douyin' || card.type === 'xiaohongshu' || card.type === 'xhs_note') && card.media?.some(media => media.type === 'video'))
      const groups = card.livePhotoCount ?? card.media?.filter(media => media.type === 'live_photo').length
      body = video ? videoPreview(card, true)
        : column({}, [authorHeader(card), title(card), description(card),
          card.type === 'douyin_live_photo' && groups ? chip(`实况 ${groups} 组`, 'live-photo-count') : undefined,
          gallery(card, contentWidth, true), stats(card)], 'note-content')
      break
    }
    case 'article':
      body = column({ gap: 16 }, [authorHeader(card), cover(card, contentWidth), title(card), description(card, false, true), stats(card)], 'article-content')
      break
    case 'subscriptionList': case 'help':
      body = column({ gap: 22 }, [title(card), description(card), ...(card.sections ?? []).map(section => listSection(section, card.type === 'help'))])
      break
    case 'favorite_list': case 'audio': case 'audio_list': case 'topic': case 'channel_series': case 'article_list': case 'note': case 'cheese_video':
      body = column({}, [title(card), text(card.subtitle, caption, 240, 'subtitle'), authorHeader(card), description(card),
        card.type === 'note' && (card.images?.length ?? 0) > 1 ? gallery(card, contentWidth, false, 9, theme.badge.label)
          : cover(card, contentWidth, false, theme.badge.label)])
      trailingStats = stats(card)
      break
    default:
      body = column({}, [title(card), authorHeader(card), description(card), gallery(card, contentWidth)])
      trailingStats = stats(card)
  }
  const badge = theme.showTypeBadge === false ? undefined : box({ alignSelf: 'flex-start', alignItems: 'center', gap: 12, padding: '16px 28px', marginBottom: 20, marginLeft: 6,
    fontSize: 28, fontWeight: 700, letterSpacing: 1, borderRadius: 18, color: theme.badgeTextColor, backgroundImage: theme.badgeBg,
    boxShadow: `0 8px 24px ${hexToRgba(theme.badge.color, 0.40)}, 0 2px 8px rgba(0,0,0,0.08)` }, [
    image(typeIconUri(card.type), 28, 28, 0, {}, 'type-icon'), text(theme.badge.label, {}, 60),
  ], 'type-badge')
  return column({ width: theme.width, padding: theme.containerPadding, gap: 0, borderRadius: theme.outerRadius, overflow: 'hidden',
    fontFamily: 'NotoSansSC', fontSize: theme.bodySize, lineHeight: 1.45, color: theme.textColor,
    backgroundImage: [theme.overlayGradient, ...theme.gradientLayers, theme.baseGradient].filter(Boolean).join(', ') }, [badge,
    column({ gap: tokens.sectionGap, padding: theme.cardPadding, borderRadius: 18, backgroundColor: theme.cardBg, border: `1px solid ${theme.cardBorder}`,
      boxShadow: theme.isNight ? '0 8px 32px rgba(0,0,0,0.4), 0 2px 8px rgba(0,0,0,0.2)' : '0 8px 32px rgba(0,0,0,0.08), 0 2px 8px rgba(0,0,0,0.04)' },
    [body, !card.sections?.length ? items(card) : undefined, trailingStats], 'card'),
  ], 'container')
}
