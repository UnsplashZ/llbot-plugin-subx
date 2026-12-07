import { setTimeout as delay } from 'node:timers/promises'
import type { CardData, CardImage, CardRichNode, HttpClient, LinkDescriptor } from '../types.js'
import { NetworkError } from './http.js'

type Row = Record<string, unknown>
type Media = NonNullable<CardData['media']>
const desktopUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36'
const mobileUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'
const xhsHost = 'www.xiaohongshu.com'
const douyinDetailUrl = 'https://www.douyin.com/aweme/v1/web/aweme/detail/'
const douyinRetryDelays = [150, 300, 600]
const transientNetworkCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT',
])
const xhsCodecs = ['h265', 'h264', 'av1', 'h266', 'ef5', 'ef4', 'ef6', 'ef7']
const externalRichToken = /(?<link>https?:\/\/[^\s<>"'()\[\]{}，。！？；：、“”‘’（）【】《》「」『』]+)|(?<topic>#[\p{L}\p{M}\p{N}_-]+(?:[ \t]+[\p{L}\p{M}\p{N}_-]+)*#(?![\p{L}\p{M}\p{N}_-])|#[\p{L}\p{M}\p{N}_-]+#?)|(?<at>(?<![a-z0-9_.+-])@[\p{L}\p{M}\p{N}_-]+)/giu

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

function richText(value: string | undefined): CardRichNode[] | undefined {
  if (!value) return undefined
  const nodes: CardRichNode[] = []
  let end = 0
  for (const match of value.matchAll(externalRichToken)) {
    const type = match.groups?.link ? 'link' : match.groups?.topic ? 'topic' : 'at'
    const token = type === 'link' ? match[0].replace(/[.,!?;:]+$/, '') : match[0]
    if (type === 'link' && !URL.canParse(token)) continue
    if (match.index > end) nodes.push({ type: 'text', text: value.slice(end, match.index) })
    nodes.push(type === 'link' ? { type, text: token, url: token } : { type, text: token })
    end = match.index + token.length
  }
  if (end < value.length) nodes.push({ type: 'text', text: value.slice(end) })
  return nodes
}

function isRetryableDouyinError(error: unknown): boolean {
  if (error instanceof NetworkError) {
    if (error.code === 'HTTP_ERROR') return error.status === 429 || (error.status !== undefined && error.status >= 500 && error.status < 600)
    if (error.code === 'TIMEOUT' || error.code === 'DNS_TIMEOUT') return true
    if (error.code !== 'NETWORK_ERROR' && error.code !== 'DNS_ERROR') return false
    if (error.code === 'NETWORK_ERROR' && error.cause === undefined) return true
    error = error.cause
  }
  return transientNetworkCodes.has(String(row(error).code))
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
      const json = script.slice(start, i + 1).replace(
        /"(?:\\.|[^"\\])*"|-?\b(?:undefined|NaN|Infinity)\b|\bnew\s+(?:Map|Set)\(\s*(?:\[\s*\]\s*)?\)/g,
        token => token.startsWith('"') ? token : token.startsWith('new') ? '{}' : 'null',
      )
      return JSON.parse(json)
    }
  }
  throw new SyntaxError('Incomplete embedded page state')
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
      const content = script[2].trim()
      if (scriptId === 'RENDER_DATA') {
        state = JSON.parse(content.startsWith('{') ? content : decodeURIComponent(content))
      } else if (scriptId === '_ROUTER_DATA' && content.startsWith('{')) {
        state = JSON.parse(content)
      } else {
        state = assignment(content, /\b(?:window\s*\.\s*)?_ROUTER_DATA\s*=\s*/)
      }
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
  const album = list(item.images)
  let livePhotoCount = 0
  for (const value of album) {
    const pic = row(value), clip = row(pic.video)
    const poster = image(address(pic) ?? address(clip.cover), pic)
    if (poster) images.push(poster)
    const motion = (pic.clip_type ?? pic.clipType) === 2 ? undefined : playUrl(clip)
    if (motion) {
      livePhotoCount++
      media.push({ type: 'live_photo', url: motion, poster: poster?.url })
    } else if (poster) media.push({ type: 'image', url: poster.url })
  }
  const cover = images[0] ?? image(address(video.cover) ?? address(video.cover_original_scale), video)
  const play = playUrl(video)
  if (!album.length && play) media.push({ type: 'video', url: play, poster: cover?.url })
  const duration = number(video.duration)
  const name = text(author.nickname), desc = text(item.desc)
  return {
    type: livePhotoCount ? 'douyin_live_photo' : album.length ? 'douyin_note' : 'douyin_video',
    id, url: `https://www.douyin.com/${album.length ? 'note' : 'video'}/${id}`,
    title: text(item.title, desc, row(item.share_info).share_desc) ?? '抖音作品', description: desc, richText: richText(desc),
    author: name ? { name, avatar: address(author.avatar_thumb ?? author.avatarThumb), label: text(author.signature, author.description, author.desc) } : undefined,
    cover, images, media, livePhotoCount: livePhotoCount || undefined, publishedAt: number(item.create_time ?? item.createTime),
    duration: duration === undefined ? undefined : Math.floor(duration / 1000),
    stats: stats({ 点赞: counts.digg_count ?? counts.diggCount, 评论: counts.comment_count ?? counts.commentCount,
      收藏: counts.collect_count ?? counts.collectCount, 分享: counts.share_count ?? counts.shareCount, 播放: counts.play_count ?? counts.playCount }),
  }
}

function xhsNote(html: string, id: string): Row {
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const state = row(assignment(script[1], /\bwindow\s*\.\s*__INITIAL_STATE__\s*=\s*/))
    const detail = row(row(row(state.note).noteDetailMap)[id])
    const noteData = row(state.noteData), data = row(noteData.data)
    for (const candidate of [detail.note, detail, data.noteData, data.note, data, noteData.noteData]) {
      const note = row(candidate)
      const noteId = note.noteId ?? note.id
      if ((noteId === undefined || noteId === id) && (note.title || note.desc || note.video || note.imageList || note.image_list)) return note
    }
  }
  throw new Error('Requested Xiaohongshu note missing from page state')
}

function parseMediaV2(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[{\[]/.test(value)) return value
  try { return JSON.parse(value) }
  catch { return undefined }
}

function xhsDuration(video: Row): number | undefined {
  const milliseconds = video.durationMs ?? video.duration_ms
  const raw = milliseconds ?? video.duration ?? video.videoDuration ?? video.video_duration
  const duration = typeof raw === 'string' && raw.trim() ? number(Number(raw)) : number(raw)
  if (duration !== undefined && duration >= 0) {
    return Math.floor(milliseconds !== undefined || duration > 10_000 ? duration / 1000 : duration)
  }
}

function xhsVideoUrl(value: unknown): string | undefined {
  const track = row(value)
  const candidates = [value, track.masterUrl, track.master_url, track.url, track.playUrl, track.play_url,
    track.videoUrl, track.video_url, ...list(track.urlList ?? track.url_list), ...list(track.backupUrls ?? track.backup_urls)]
  for (const candidate of candidates) {
    const nested = row(candidate)
    const url = mediaUrl(candidate, nested.url, nested.masterUrl, nested.master_url, nested.playUrl, nested.play_url)
    if (url && URL.canParse(url)) return url
  }
}

function xhsVideoTracks(video: unknown) {
  const tracks: { url: string; duration?: number; priority: number; pixels: number }[] = []
  const direct: { url: string; duration?: number }[] = []
  const sources: { value: unknown; duration?: number }[] = [{ value: video }]
  for (let index = 0; index < sources.length; index++) {
    const { value, duration: inheritedDuration } = sources[index]
    const source = row(value)
    const duration = xhsDuration(source) ?? inheritedDuration
    const stream = source.stream
    const entries = Array.isArray(stream) ? [['', stream] as const] : Object.entries(row(stream))
    for (const [codec, variants] of entries) {
      for (const variant of Array.isArray(variants) ? variants : [variants]) {
        const url = xhsVideoUrl(variant)
        if (!url) continue
        const variantData = row(variant)
        const rank = xhsCodecs.indexOf((text(codec, variantData.codec, variantData.codecName) ?? '').toLowerCase())
        tracks.push({ url, duration: xhsDuration(variantData) ?? duration, priority: rank === -1 ? xhsCodecs.length : rank,
          pixels: (number(variantData.width) ?? 0) * (number(variantData.height) ?? 0) })
      }
    }
    const url = xhsVideoUrl(value)
    if (url) direct.push({ url, duration })
    const children = Array.isArray(value) ? value : [source.media, parseMediaV2(source.mediaV2), source.videoPlayInfo, source.video]
    for (const child of children) {
      if (child) sources.push({ value: child, duration })
    }
  }
  if (!tracks.length) return direct
  return tracks.sort((a, b) => a.priority - b.priority || b.pixels - a.pixels)
}

function xhsImageUrl(...values: unknown[]): string | undefined {
  return mediaUrl(...values)?.replace(/^http:\/\//i, 'https://')
}

function xhsCard(note: Row, id: string, url: string): CardData {
  const author = row(note.user ?? note.author), counts = row(note.interactInfo ?? note.interact_info)
  const images: CardImage[] = [], media: Media = []
  for (const value of list(note.imageList ?? note.image_list)) {
    const pic = row(value)
    const src = xhsImageUrl(pic.urlDefault, pic.url_default, pic.url, ...list(pic.infoList).map(info => row(info).url))
    const poster = image(src, pic)
    if (poster) images.push(poster)
  }
  const tracks = xhsVideoTracks(note.video)
  for (const src of new Set(tracks.map(track => track.url))) {
    media.push({ type: 'video', url: src, poster: images[0]?.url })
  }
  if (!tracks.length) media.push(...images.map(pic => ({ type: 'image' as const, url: pic.url })))
  const name = text(author.nickname, author.nickName), timestamp = number(note.time)
  const description = text(note.desc), title = text(note.title, description) ?? '小红书笔记'
  return { type: tracks.length ? 'xhs_video' : 'xhs_note', id, url, title, description,
    richText: richText(description), titleRichText: richText(title),
    author: name ? { name, avatar: xhsImageUrl(author.avatar, author.avatarUrl) } : undefined,
    images, cover: images[0], media, duration: tracks[0]?.duration, publishedAt: timestamp === undefined ? undefined : Math.floor(timestamp / 1000),
    stats: stats({ 点赞: counts.likedCount ?? counts.liked_count, 收藏: counts.collectedCount ?? counts.collected_count,
      评论: counts.commentCount ?? counts.comment_count, 分享: counts.shareCount ?? counts.share_count }) }
}

export class ExternalClient {
  constructor(private readonly http: HttpClient, private readonly options: { xiaohongshuCookie?: string | null; signal?: AbortSignal }) {}

  private checkFallback(error: unknown): void {
    this.options.signal?.throwIfAborted()
    if (error instanceof NetworkError && !['HTTP_ERROR', 'NETWORK_ERROR', 'TIMEOUT', 'DNS_TIMEOUT', 'DNS_ERROR'].includes(error.code)) throw error
  }

  private async fetchDouyinDetail(id: string): Promise<Row | undefined> {
    const { signal } = this.options
    const query = new URLSearchParams({ aweme_id: id, aid: '6383' })
    const url = `${douyinDetailUrl}?${query}`
    const headers = { 'User-Agent': desktopUA, Referer: 'https://open.douyin.com/',
      Origin: 'https://open.douyin.com', Accept: 'application/json, text/plain, */*' }
    for (let attempt = 0; attempt <= douyinRetryDelays.length; attempt++) {
      signal?.throwIfAborted()
      let retryable: boolean
      try {
        const data = row(await this.http.json(url, { signal, headers, allowedHosts: ['www.douyin.com'] }))
        signal?.throwIfAborted()
        const status = data.status_code
        if (status === 0 || status === '0') return findAweme(data.aweme_detail, id)
        retryable = status === 5 || status === '5'
      } catch (error) {
        this.checkFallback(error)
        retryable = isRetryableDouyinError(error)
      }
      const wait = douyinRetryDelays[attempt]
      if (!retryable || wait === undefined) return undefined
      await delay(wait, undefined, { signal })
    }
  }

  async resolve(link: LinkDescriptor): Promise<CardData> {
    const { signal, xiaohongshuCookie } = this.options
    signal?.throwIfAborted()
    if ((link.type === 'douyin_video' || link.type === 'douyin_note') && /^\d{15,20}$/.test(link.id)) {
      let item = await this.fetchDouyinDetail(link.id)
      if (!item) {
        signal?.throwIfAborted()
        try {
          const data = row(await this.http.json(`https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids=${link.id}`,
            { signal, allowedHosts: ['www.iesdouyin.com'] }))
          item = findAweme(data.item_list, link.id)
        } catch (error) { this.checkFallback(error) }
      }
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
      const headers: Record<string, string> = {
        'User-Agent': ua,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        Origin: `https://${xhsHost}`,
        Referer: `https://${xhsHost}/`,
        'X-Requested-With': 'XMLHttpRequest',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
      }
      if (xiaohongshuCookie) headers.Cookie = xiaohongshuCookie
      const html = await this.http.text(url.href, { headers, allowedHosts: ['.xiaohongshu.com'], signal })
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
