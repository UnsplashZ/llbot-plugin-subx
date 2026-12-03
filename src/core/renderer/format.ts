import type { CardData } from '../../types.js'
import { resolveTypeBadge } from './theme.js'

export function formatNumber(value: number | string | undefined): string {
  if (value === undefined || value === null || value === '') return '0'
  if (typeof value === 'string') {
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) return value
    value = numeric
  }
  if (!Number.isFinite(value)) return '0'
  if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(1)}亿`
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)}万`
  return Math.round(value).toString()
}

export function formatDuration(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return ''
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (num: number) => String(num).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`
}

export function formatTimestamp(timestamp: number | undefined): string {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return ''
  const ms = timestamp > 1e12 ? timestamp : timestamp * 1000
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}`
}

export function truncateText(text: string | undefined, maxChars: number): string {
  const clean = String(text ?? '').replace(/\r\n/g, '\n').replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '').trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

export function formatText(card: CardData): string {
  const badge = resolveTypeBadge(card)
  const lines: string[] = []
  const dynamic = card.type === 'dynamic' || card.type === 'opus'
  const headerTitle = card.title?.trim() || (dynamic ? card.description?.trim().split('\n')[0] || '动态' : card.author?.name || card.id || '内容预览')
  lines.push(`[${badge.label}] ${headerTitle}`)

  if (card.author?.name) {
    const verified = card.author.verified ? ' (认证)' : ''
    const label = card.author.label ? ` · ${card.author.label}` : ''
    lines.push(`作者: ${card.author.name}${verified}${label}`)
  }

  const metaParts: string[] = []
  if (card.type === 'live') {
    metaParts.push(card.liveStatus === 1 ? '直播中' : '未开播')
  }
  const timeText = formatTimestamp(card.publishedAt)
  if (timeText) metaParts.push(timeText)
  const durationText = formatDuration(card.duration)
  if (durationText) metaParts.push(`时长 ${durationText}`)
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' · '))
  }

  if (card.stats && card.stats.length > 0) {
    const statLine = card.stats
      .map((item) => `${item.label} ${formatNumber(item.value)}`)
      .join(' | ')
    lines.push(statLine)
  }

  if (card.description?.trim()) {
    lines.push(truncateText(card.description, 220))
  }

  if (card.items && card.items.length > 0) {
    const previewItems = card.items.slice(0, 8)
    for (const item of previewItems) {
      const desc = item.description ? ` - ${truncateText(item.description, 60)}` : ''
      lines.push(`• ${item.title}${desc}`)
    }
    if (card.items.length > previewItems.length) {
      lines.push(`… 共 ${card.items.length} 项`)
    }
  }

  if (card.original) {
    const origAuthor = card.original.author?.name ? `@${card.original.author.name}: ` : ''
    const origBody = card.original.title || card.original.description || ''
    if (origAuthor || origBody) {
      lines.push(`转发原内容: ${origAuthor}${truncateText(origBody, 140)}`)
    }
  }

  if (card.url?.trim()) {
    lines.push(card.url.trim())
  }
  return lines.join('\n')
}
