import type { CardData, CardListSection, CardRichNode, CardVote } from '../../types.js'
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

const SHANGHAI_TIME_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

function shanghaiParts(date: Date) {
  const parts = SHANGHAI_TIME_FORMAT.formatToParts(date)
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return {
    year: Number(pick('year')),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
  }
}

export function formatTimestamp(timestamp: number | undefined, now: Date = new Date()): string {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return ''
  const ms = timestamp > 1e12 ? timestamp : timestamp * 1000
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''

  const d = shanghaiParts(date)
  const n = shanghaiParts(now)
  const hm = `${d.hour}:${d.minute}`

  if (d.year !== n.year) {
    return `${d.year}年${d.month}月${d.day}日 ${hm}`
  }

  const diffMs = now.getTime() - date.getTime()
  const diffMinutes = Math.floor(diffMs / 60_000)
  const diffHours = Math.floor(diffMs / 3_600_000)
  const dateDayMs = Date.UTC(d.year, Number(d.month) - 1, Number(d.day))
  const nowDayMs = Date.UTC(n.year, Number(n.month) - 1, Number(n.day))
  const diffDays = Math.floor((nowDayMs - dateDayMs) / 86_400_000)

  if (diffMs >= 0 && diffMinutes < 1) return '刚刚'
  if (diffMs >= 0 && diffMinutes < 60) return `${diffMinutes}分钟前`
  if (diffMs >= 0 && diffDays === 0) return `${diffHours}小时前`
  if (diffDays === 1) return `昨天 ${hm}`
  if (diffDays === 2) return `前天 ${hm}`

  return `${d.month}月${d.day}日 ${hm}`
}

export function truncateText(text: string | undefined, maxChars: number): string {
  const clean = String(text ?? '').replace(/\r\n/g, '\n').replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '').trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

export function richTextValue(nodes: CardRichNode[] | undefined, fallback?: string): string {
  return nodes?.map(node => node.text || node.url || '').join('').trim() || fallback?.trim() || ''
}

export function voteFooter(vote: CardVote): string[] {
  const count = vote.joinNum
  const choices = vote.choiceCnt ?? 1
  return [
    ...(count === undefined ? [] : [`${formatNumber(count)} 人参与`]),
    choices > 1 ? `多选 · 最多选 ${choices} 项` : '单选',
  ]
}

export function subscriptionItemDescription(item: CardListSection['items'][number]): string | undefined {
  const description = item.description?.trim()
  if (!description) return
  const [first, ...rest] = description.split(' · ')
  // Command-generated descriptions may prefix the status with the same ID.
  if (first === `UID ${item.id}` || first === `ss${item.id}`) return rest.join(' · ')
  return description
}

function formatAttachments(card: CardData): string[] {
  const lines: string[] = []
  if (card.vote) {
    const { title, desc, options } = card.vote
    const summary = [title, desc === title ? undefined : desc].filter(Boolean).join(' · ')
    lines.push(['投票', truncateText(summary, 100), voteFooter(card.vote).join(' · ')].filter(Boolean).join(' · '))
    for (const option of options) {
      const count = option.count === undefined ? '' : ` · ${formatNumber(option.count)} 票`
      lines.push(`• ${truncateText(option.desc, 60) || '图片选项'}${count}`)
    }
  }
  for (const resource of card.embeddedCards ?? []) {
    lines.push(`• ${[resource.badge, resource.title, resource.subtitle].filter(Boolean).join(' · ')}`)
  }
  return lines
}

export function formatText(card: CardData): string {
  const badge = resolveTypeBadge(card)
  const lines: string[] = []
  const dynamic = card.type === 'dynamic' || card.type === 'opus'
  const body = richTextValue(card.richText, card.description)
  const title = richTextValue(card.titleRichText, card.title)
  const headerTitle = title || (dynamic ? body.split('\n')[0] || '动态' : card.author?.name || card.id || '内容预览')
  lines.push(`[${badge.label}] ${headerTitle}`)
  if (card.subtitle?.trim()) lines.push(card.subtitle.trim())

  if (card.author?.name) {
    const verified = card.author.verified ? ' (认证)' : ''
    const label = card.author.label ? ` · ${card.author.label}` : ''
    lines.push(`作者: ${card.author.name}${verified}${label}`)
    if (card.author.medalName) {
      lines.push([card.author.medalName, card.author.medalLevel === undefined ? '' : `Lv${card.author.medalLevel}`].filter(Boolean).join(' '))
    }
  }

  const metaParts: string[] = []
  if (card.type === 'live') {
    metaParts.push(card.liveStatus === 1 ? '直播中' : '未开播', `直播间 ${card.roomId ?? card.id}`)
  }
  if (card.statusText) metaParts.push(card.statusText)
  if (card.pages && card.pages.length > 1) metaParts.push(`共 ${card.pages.length} P`)
  if (card.livePhotoCount !== undefined) metaParts.push(`实况 ${card.livePhotoCount} 组`)
  const timeText = formatTimestamp(card.publishedAt)
  if (timeText) metaParts.push(timeText)
  const durationText = formatDuration(card.duration)
  if (durationText) metaParts.push(`时长 ${durationText}`)
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' · '))
  }

  if (card.stats && card.stats.length > 0) {
    const statLine = card.stats
      .map((item) => `${item.label} ${item.label === '评分' ? item.value : formatNumber(item.value)}`)
      .join(' | ')
    lines.push(statLine)
  }

  if (body && body !== headerTitle) lines.push(truncateText(body, 220))
  lines.push(...formatAttachments(card))

  if (card.sections?.length) {
    for (const section of card.sections) {
      lines.push(`${section.title}（${section.count}）`)
      for (const item of section.items) {
        const description = card.type === 'subscriptionList' ? subscriptionItemDescription(item) : item.description
        lines.push(`• ${item.title}${description ? ` · ${truncateText(description, 60)}` : ''}`)
      }
    }
  } else if (card.items && card.items.length > 0) {
    const previewItems = card.type === 'subscriptionList' ? card.items : card.items.slice(0, 8)
    for (const item of previewItems) {
      const description = card.type === 'subscriptionList' ? subscriptionItemDescription(item) : item.description
      const desc = description ? ` - ${truncateText(description, 60)}` : ''
      lines.push(`• ${item.title}${desc}`)
    }
    if (card.items.length > previewItems.length) {
      lines.push(`… 共 ${card.items.length} 项`)
    }
  }

  for (const [label, preview] of [['最近动态', card.latestDynamic], ['转发原内容', card.original]] as const) {
    if (!preview) continue
    const author = label === '转发原内容' && preview.author?.name ? `@${preview.author.name}` : ''
    const previewTitle = richTextValue(preview.titleRichText, preview.title)
    const previewBody = richTextValue(preview.richText, preview.description)
    lines.push([label, author, truncateText([previewTitle, previewBody === previewTitle ? '' : previewBody].filter(Boolean).join(' · '), 140)].filter(Boolean).join(' · '))
    lines.push(...formatAttachments(preview))
  }

  if (card.url?.trim()) {
    lines.push(card.url.trim())
  }
  return lines.join('\n')
}
