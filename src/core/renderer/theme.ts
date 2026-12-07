import type { CardData, CardType } from '../../types.js'

export interface RendererOptions {
  nightMode: 'off' | 'on' | 'timed'
  nightStart: string
  nightEnd: string
  showId: boolean
  gradientColor1: string
  gradientColor2: string
  showTypeBadge?: boolean
  labelConfig?: Record<string, boolean>
}

export interface TypeBadgeSpec {
  label: string
  color: string
  glyph: string
}

export interface CardTheme {
  isNight: boolean
  width: number
  outerRadius: number
  containerPadding: number
  cardPadding: number
  titleSize: number
  subtitleSize: number
  bodySize: number
  captionSize: number
  smallSize: number
  textColor: string
  subtextColor: string
  cardBg: string
  cardBorder: string
  softBg: string
  softBg2: string
  dividerColor: string
  placeholderBg: string
  placeholderText: string
  badge: TypeBadgeSpec
  badgeBg: string
  badgeTextColor: string
  showTypeBadge?: boolean
  gradientLayers: string[]
  baseGradient: string
  overlayGradient: string | null
  accentColor1: string
  accentColor2: string
}

const HEX_COLOR_RE = /^#([0-9A-F]{6})$/i

export const FIXED_PREVIEW_BASE_GRADIENT =
  'linear-gradient(135deg, #FFF7FB 0%, #F4F6FF 50%, #F0F9FF 100%)'
export const FIXED_PREVIEW_DARK_BASE_GRADIENT =
  'linear-gradient(135deg, #121418 0%, #233346 100%)'
export const DEFAULT_PREVIEW_ATMOSPHERE_COLOR1 = '#D8C7F1'
export const DEFAULT_PREVIEW_ATMOSPHERE_COLOR2 = '#BFE6E2'

export const DESIGN_TOKENS = {
  width: 1100,
  outerRadius: 20,
  innerRadius: 18,
  mediaRadius: 18,
  smallRadius: 10,
  containerPadding: 24,
  cardPadding: 28,
  sectionGap: 24,
  itemGap: 16,
  titleSize: 42,
  subtitleSize: 28,
  sectionTitleSize: 26,
  bodySize: 30,
  captionSize: 20,
  smallSize: 16,
} as const

export function normalizeHexColor(value: string | undefined, fallback: string): string {
  const normalized = String(value ?? '').trim().toUpperCase()
  return HEX_COLOR_RE.test(normalized) ? normalized : fallback
}

export function hexToRgba(hex: string, alpha: number): string {
  const normalized = normalizeHexColor(hex, '#000000').slice(1)
  const r = parseInt(normalized.slice(0, 2), 16)
  const g = parseInt(normalized.slice(2, 4), 16)
  const b = parseInt(normalized.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

export function adjustBrightness(hex: string, percent: number): string {
  const clean = normalizeHexColor(hex, '#FB7299').slice(1)
  const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)))
  const r = clamp(parseInt(clean.slice(0, 2), 16) * (1 + percent / 100))
  const g = clamp(parseInt(clean.slice(2, 4), 16) * (1 + percent / 100))
  const b = clamp(parseInt(clean.slice(4, 6), 16) * (1 + percent / 100))
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`.toUpperCase()
}

function parseClockMinutes(clock: string, fallbackMinutes: number): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(clock ?? '').trim())
  if (!match) return fallbackMinutes
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return fallbackMinutes
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return fallbackMinutes
  return hours * 60 + minutes
}

export function isNightModeActive(
  options: Pick<RendererOptions, 'nightMode' | 'nightStart' | 'nightEnd'>,
  now: Date = new Date(),
): boolean {
  if (options.nightMode === 'on') return true
  if (options.nightMode === 'off') return false

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)

  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0')
  const currentMinutes = (hour % 24) * 60 + minute

  const startMinutes = parseClockMinutes(options.nightStart, 21 * 60)
  const endMinutes = parseClockMinutes(options.nightEnd, 6 * 60)

  if (startMinutes === endMinutes) return true
  if (startMinutes < endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes < endMinutes
  }
  return currentMinutes >= startMinutes || currentMinutes < endMinutes
}

const TYPE_CONFIG: Record<CardType, TypeBadgeSpec> = {
  video: { label: '视频', color: '#FB7299', glyph: '▶' },
  interactive_video: { label: '互动视频', color: '#FB7299', glyph: '▶' },
  bangumi: { label: '番剧', color: '#00A1D6', glyph: '●' },
  ep: { label: '番剧', color: '#00A1D6', glyph: '●' },
  media: { label: '番剧', color: '#00A1D6', glyph: '●' },
  dynamic: { label: '动态', color: '#00B5E5', glyph: '◆' },
  opus: { label: '图文动态', color: '#00B5E5', glyph: '◆' },
  article: { label: '专栏', color: '#FAA023', glyph: '■' },
  live: { label: '直播', color: '#FF6699', glyph: '◉' },
  user: { label: '用户', color: '#FB7299', glyph: '●' },
  favorite_list: { label: '收藏夹', color: '#FF8A00', glyph: '★' },
  audio: { label: '音频', color: '#8E6BFF', glyph: '♪' },
  audio_list: { label: '歌单', color: '#6E56CF', glyph: '♫' },
  topic: { label: '话题', color: '#00B5E5', glyph: '#' },
  channel_series: { label: '合集', color: '#26A69A', glyph: '▤' },
  article_list: { label: '文集', color: '#FAA023', glyph: '▤' },
  note: { label: '笔记', color: '#4CAF50', glyph: '✎' },
  cheese_video: { label: '课程', color: '#FF7043', glyph: '▲' },
  douyin: { label: '抖音', color: '#333550', glyph: '♪' },
  douyin_video: { label: '抖音视频', color: '#333550', glyph: '♪' },
  douyin_note: { label: '抖音图集', color: '#333550', glyph: '▤' },
  douyin_live_photo: { label: '抖音实况', color: '#333550', glyph: '◉' },
  xiaohongshu: { label: '小红书', color: '#FF2442', glyph: '■' },
  xhs_note: { label: '小红书笔记', color: '#FF2442', glyph: '■' },
  xhs_video: { label: '小红书视频', color: '#FF2442', glyph: '▶' },
  subscriptionList: { label: '订阅列表', color: '#FB7299', glyph: '≡' },
  help: { label: '使用帮助', color: '#00A1D6', glyph: '?' },
  generic: { label: '内容预览', color: '#00A1D6', glyph: '◆' },
}

export function resolveTypeBadge(card: CardData): TypeBadgeSpec {
  const type = card.type === 'video' && card.isInteractive ? 'interactive_video' : card.type
  const base = TYPE_CONFIG[type] ?? TYPE_CONFIG.generic
  const label = card.badge?.trim() || base.label
  return { ...base, label: card.isCharging && !label.includes('充电') ? `充电${label}` : label }
}

function labelGroup(type: CardType): string {
  if (type.startsWith('douyin')) return 'douyin'
  if (type.startsWith('xhs')) return 'xiaohongshu'
  if (type === 'ep' || type === 'media') return 'bangumi'
  if (type === 'interactive_video') return 'video'
  if (type === 'opus') return 'dynamic'
  return type
}

export function resolveCardTheme(
  card: CardData,
  options: RendererOptions,
  now: Date = new Date(),
  contentColors: string[] = [],
): CardTheme {
  const isNight = isNightModeActive(options, now)
  const badge = resolveTypeBadge(card)
  const { labelConfig } = options
  const accentColor1 = normalizeHexColor(options.gradientColor1, DEFAULT_PREVIEW_ATMOSPHERE_COLOR1)
  const accentColor2 = normalizeHexColor(options.gradientColor2, DEFAULT_PREVIEW_ATMOSPHERE_COLOR2)
  const contentColor = contentColors.map(color => normalizeHexColor(color, '')).find(Boolean)
  const tintAlpha = isNight ? 0.16 : 0.18

  const baseGradient = isNight ? FIXED_PREVIEW_DARK_BASE_GRADIENT : FIXED_PREVIEW_BASE_GRADIENT
  const overlayGradient = isNight
    ? 'linear-gradient(180deg, rgba(6, 10, 18, 0.34) 0%, rgba(6, 10, 18, 0.5) 100%)'
    : null

  const badgeBg = isNight
    ? `linear-gradient(135deg, ${adjustBrightness(badge.color, -12)}, ${adjustBrightness(badge.color, -22)})`
    : `linear-gradient(135deg, ${badge.color}, ${adjustBrightness(badge.color, -10)})`

  return {
    isNight,
    width: DESIGN_TOKENS.width,
    outerRadius: DESIGN_TOKENS.outerRadius,
    containerPadding: DESIGN_TOKENS.containerPadding,
    cardPadding: DESIGN_TOKENS.cardPadding,
    titleSize: DESIGN_TOKENS.titleSize,
    subtitleSize: DESIGN_TOKENS.subtitleSize,
    bodySize: DESIGN_TOKENS.bodySize,
    captionSize: DESIGN_TOKENS.captionSize,
    smallSize: DESIGN_TOKENS.smallSize,
    textColor: isNight ? '#E8EAED' : '#1A1A1A',
    subtextColor: isNight ? '#A8ADB4' : '#5A5F66',
    cardBg: isNight ? 'rgba(23, 27, 33, 0.80)' : 'rgba(255, 255, 255, 0.78)',
    cardBorder: isNight ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)',
    softBg: isNight ? '#12161B' : '#F0F2F5',
    softBg2: isNight ? '#0D1014' : '#E7EAF0',
    dividerColor: isNight ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.08)',
    placeholderBg: isNight ? '#1D2430' : '#E9EEF5',
    placeholderText: isNight ? '#9AA4B2' : '#64748B',
    badge,
    badgeBg,
    badgeTextColor: '#FFFFFF',
    showTypeBadge: labelConfig?.[card.type] ?? labelConfig?.[labelGroup(card.type)] ?? options.showTypeBadge ?? true,
    gradientLayers: [
      ...(contentColor ? [`radial-gradient(ellipse 96% 72% at 36% 14%, ${hexToRgba(contentColor, tintAlpha)} 0%, ${hexToRgba(contentColor, tintAlpha * 0.55)} 42%, ${hexToRgba(contentColor, tintAlpha * 0.22)} 68%, transparent 86%)`] : []),
      `radial-gradient(ellipse 88% 64% at 84% 14%, ${hexToRgba(accentColor1, isNight ? 0.16 : 0.34)} 0%, transparent 76%)`,
      `radial-gradient(ellipse 86% 62% at 16% 84%, ${hexToRgba(accentColor2, isNight ? 0.14 : 0.30)} 0%, transparent 76%)`,
    ],
    baseGradient,
    overlayGradient,
    accentColor1,
    accentColor2,
  }
}
