import type { CardData, CardImage, HttpClient, LinkDescriptor } from '../types.js'
import { NetworkError } from './http.js'

type Row = Record<string, unknown>
type Media = NonNullable<CardData['media']>
const desktopUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36'
const mobileUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'
const xhsHost = 'www.xiaohongshu.com'

function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
function text(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string' && !!v.trim())
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
function mediaUrl(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v !== 'string') continue
    if (/^https?:\/\//i.test(v)) return v
    if (v.startsWith('//')) return `https:${v}`
  }
}
function address(value: unknown): string | undefined {
  const data = row(value)
  for (const entry of list(Array.isArray(value) ? value : data.url_list ?? data.urlList)) {
    const url = mediaUrl(entry, row(entry).src)
    if (url) return url
  }
  return mediaUrl(value)
}
function playUrl(video: Row): string | undefined {
  const addr = video.play_addr ?? video.playAddr
  const uri = text(row(addr).uri)
  return address(addr) ?? (uri ? `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(uri)}&ratio=1080p&line=0` : undefined)
}
function image(url: string | undefined, size: Row): CardImage | undefined {
  if (url) return { url, width: number(size.width), height: number(size.height) }
}
function stats(fields: Row): CardData['stats'] {
  return Object.entries(fields).flatMap(([label, value]) => typeof value === 'number' || typeof value === 'string' ? [{ label, value }] : [])
}

// Find the end of the assigned JSON object even when strings contain braces or escaped quotes.
function assignment(script: string, marker: RegExp): unknown {
  const match = marker.exec(script)
  if (!match) return undefined
  const start = match.index + match[0].length
  if (script[start] !== '{') return undefined
  let depth = 0
  let quoted = false
  for (let i = start; i < script.length; i++) {
    const c = script[i]
    if (quoted && c === '\\') { i++; continue }
    if (c === '"') quoted = !quoted
    if (quoted) continue
    if (c === '{') depth++
    if (c === '}') depth--
    if (depth === 0) {
      const json = script.slice(start, i + 1).replace(/"(?:\\.|[^"\\])*"|-?\b(?:undefined|NaN|Infinity)\b/g,
        token => token.startsWith('"') ? token : 'null')
      return JSON.parse(json)
    }
  }
  throw new Error('Incomplete embedded page state')
}

function findAweme(state: unknown, id: string): Row | undefined {
  const pending: unknown[] = [state]
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object') continue
    const item = row(value)
    if ((item.aweme_id ?? item.awemeId) === id && (item.video || item.images || item.desc)) return item
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') pending.push(child)
    }
  }
}
function embeddedAweme(html: string, id: string): Row {
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    let state: unknown
    try {
      const scriptId = script[1].match(/(?:^|\s)id\s*=\s*["']([^"']+)["']/i)?.[1]
      if (scriptId === 'RENDER_DATA') state = JSON.parse(decodeURIComponent(script[2].trim()))
      else if (scriptId === '_ROUTER_DATA' && script[2].trimStart().startsWith('{')) state = JSON.parse(script[2])
      else state = assignment(script[2], /\b(?:window\s*\.\s*)?_ROUTER_DATA\s*=\s*/)
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof URIError)) throw error
      continue // Another script can contain the other supported representation.
    }
    const item = findAweme(state, id)
    if (item) return item
  }
  throw new Error('Requested Douyin item missing from page state')
}
function douyinCard(item: Row, id: string): CardData {
  const video = row(item.video), author = row(item.author), counts = row(item.statistics)
  const images: CardImage[] = [], media: Media = []
  for (const value of list(item.images)) {
    const pic = row(value), clip = row(pic.video)
    const poster = image(address(pic) ?? address(clip.cover), pic)
    if (poster) images.push(poster)
    const motion = playUrl(clip)
    if (motion) media.push({ type: 'live_photo', url: motion, poster: poster?.url })
    else if (poster) media.push({ type: 'image', url: poster.url })
  }
  const album = list(item.images).length > 0
  const cover = images[0] ?? image(address(video.cover) ?? address(video.cover_original_scale), video)
  const play = playUrl(video)
  if (!album && play) media.push({ type: 'video', url: play, poster: cover?.url })
  const duration = number(video.duration)
  const name = text(author.nickname), desc = text(item.desc)
  return {
    type: album ? 'douyin_note' : 'douyin_video', id, url: `https://www.douyin.com/${album ? 'note' : 'video'}/${id}`,
    title: text(item.title, desc, row(item.share_info).share_desc) ?? '抖音作品', description: desc,
    author: name ? { name, avatar: address(author.avatar_thumb ?? author.avatarThumb) } : undefined,
    cover, images, media, publishedAt: number(item.create_time ?? item.createTime),
    duration: duration === undefined ? undefined : Math.floor(duration / 1000),
    stats: stats({ 点赞: counts.digg_count ?? counts.diggCount, 评论: counts.comment_count ?? counts.commentCount,
      收藏: counts.collect_count ?? counts.collectCount, 分享: counts.share_count ?? counts.shareCount, 播放: counts.play_count ?? counts.playCount }),
  }
}

function xhsNote(html: string, id: string): Row {
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const state = row(assignment(script[1], /\bwindow\s*\.\s*__INITIAL_STATE__\s*=\s*/))
    const detail = row(row(row(state.note).noteDetailMap)[id]).note
    const note = row(detail ?? row(row(state.noteData).data).noteData)
    const noteId = note.noteId ?? note.id
    if ((noteId === undefined || noteId === id) && (note.title || note.desc || note.video || note.imageList)) return note
  }
  throw new Error('Requested Xiaohongshu note missing from page state')
}
function xhsCard(note: Row, id: string, url: string): CardData {
  const author = row(note.user ?? note.author), counts = row(note.interactInfo ?? note.interact_info)
  const images: CardImage[] = [], media: Media = []
  for (const value of list(note.imageList ?? note.image_list)) {
    const pic = row(value)
    const src = mediaUrl(pic.urlDefault, pic.url_default, pic.url, ...list(pic.infoList).map(info => row(info).url))
    const poster = image(src, pic)
    if (poster) images.push(poster)
  }
  const video = row(note.video), stream = row(row(video.media).stream ?? video.stream)
  let duration: number | undefined
  for (const value of Object.values(stream).flatMap(list)) {
    const track = row(value), src = mediaUrl(track.masterUrl, track.master_url, track.url, ...list(track.backupUrls ?? track.backup_urls))
    if (!src || media.some(item => item.url === src)) continue
    media.push({ type: 'video', url: src, poster: images[0]?.url })
    const time = number(track.duration)
    if (duration === undefined && time !== undefined) duration = Math.floor(time / 1000)
  }
  if (!media.length) media.push(...images.map(pic => ({ type: 'image' as const, url: pic.url })))
  const name = text(author.nickname, author.nickName), timestamp = number(note.time)
  return { type: 'xhs_note', id, url, title: text(note.title, note.desc) ?? '小红书笔记', description: text(note.desc),
    author: name ? { name, avatar: mediaUrl(author.avatar, author.avatarUrl) } : undefined,
    images, cover: images[0], media, duration, publishedAt: timestamp === undefined ? undefined : Math.floor(timestamp / 1000),
    stats: stats({ 点赞: counts.likedCount ?? counts.liked_count, 收藏: counts.collectedCount ?? counts.collected_count,
      评论: counts.commentCount ?? counts.comment_count, 分享: counts.shareCount ?? counts.share_count }) }
}

export class ExternalClient {
  constructor(private readonly http: HttpClient, private readonly options: { xiaohongshuCookie?: string | null; signal?: AbortSignal }) {}

  private checkFallback(error: unknown): void {
    this.options.signal?.throwIfAborted()
    if (error instanceof NetworkError && !['HTTP_ERROR', 'NETWORK_ERROR', 'TIMEOUT', 'DNS_TIMEOUT', 'DNS_ERROR'].includes(error.code)) throw error
  }

  async resolve(link: LinkDescriptor): Promise<CardData> {
    const { signal, xiaohongshuCookie } = this.options
    signal?.throwIfAborted()
    if ((link.type === 'douyin_video' || link.type === 'douyin_note') && /^\d{15,20}$/.test(link.id)) {
      let item: Row | undefined
      try {
        const data = row(await this.http.json(`https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids=${link.id}`,
          { signal, allowedHosts: ['www.iesdouyin.com'] }))
        item = findAweme(data.item_list, link.id)
      } catch (error) { this.checkFallback(error) }
      if (!item) {
        signal?.throwIfAborted()
        const path = link.type === 'douyin_note' ? 'note' : 'video'
        const html = await this.http.text(`https://www.douyin.com/${path}/${link.id}`, {
          signal, allowedHosts: ['www.douyin.com'], headers: { 'User-Agent': desktopUA },
        })
        item = embeddedAweme(html, link.id)
      }
      return douyinCard(item, link.id)
    }
    if (link.type !== 'xhs_note' || !/^[0-9a-f]{24}$/i.test(link.id)) throw new Error('Unsupported external link')
    const page = new URL(`https://${xhsHost}/explore/${link.id}`)
    const query = new URLSearchParams(link.meta.queryString ?? new URL(link.url).search)
    for (const name of ['xsec_token', 'xsec_source']) {
      const value = link.meta[name] ?? query.get(name)
      if (value) page.searchParams.set(name, value)
    }
    const fetchNote = async (url: URL, ua: string) => {
      const headers: Record<string, string> = { 'User-Agent': ua }
      if (xiaohongshuCookie) headers.Cookie = xiaohongshuCookie
      const html = await this.http.text(url.href, { headers, allowedHosts: [xhsHost], signal })
      return xhsNote(html, link.id)
    }
    let note: Row
    try { note = await fetchNote(page, desktopUA) }
    catch (error) {
      this.checkFallback(error)
      const mobile = new URL(page)
      mobile.pathname = `/discovery/item/${link.id}`
      note = await fetchNote(mobile, mobileUA)
    }
    return xhsCard(note, link.id, page.href)
  }
}
