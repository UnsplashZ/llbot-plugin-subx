import type { CardData, HttpClient, HttpOptions, HttpResult, LinkDescriptor, SubscriptionEvent, SubscriptionFeed } from '../../types.js'
import type { CredentialStore } from './credentials.js'
import { LruCache } from '../cache.js'
import { WbiClient } from './wbi.js'
import {
  articleReference, dynamicContent, gallery, image, images, mergeEmbedded, needsOpusDetail, normalizeOpus,
  num, numericId, object, stats, stripPicturePlaceholders, text, url, voteCard, type Row,
} from './opus.js'

type Params = Record<string, string>
type CardLink = Pick<CardData, 'type' | 'id' | 'url'>
const api = 'api.bilibili.com'
const live = 'api.live.bilibili.com'
const www = 'www.bilibili.com'
const topicHost = 'app.bilibili.com'
const credentialHosts = new Set([api, live, www, topicHost])
const pageLimit = 20
const videoPageSize = 30
const dynamicDetailPath = '/x/polymer/web-dynamic/v1/detail'
const opusDetailPath = '/x/polymer/web-dynamic/v1/opus/detail'
const spaceFeedPath = '/x/polymer/web-dynamic/v1/feed/space'
const fingerprintPattern = /^(?:buvid3|buvid4|buvid_fp|b_nut)=/

export class BiliApiError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
    this.name = 'BiliApiError'
  }
}

function invalid(): never { throw new BiliApiError(-1, 'Invalid Bilibili response') }
function requiredObject(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Row
}
function rows(value: unknown): Row[] { return Array.isArray(value) ? value.map(requiredObject) : [] }
function requiredRows(value: unknown): Row[] { return Array.isArray(value) ? value.map(requiredObject) : invalid() }
function identifier(v: unknown): string {
  return numericId(v) ?? invalid()
}
function author(value: unknown): CardData['author'] {
  const row = object(value), name = text(row.name, row.uname, row.author_name, row.nickname)
  const uid = numericId(row.mid) ?? numericId(row.uid)
  const verify = object(row.official_verify ?? row.officialVerify ?? row.official)
  const type = num(verify.type)
  const decoration = { ...object(row.decorateCard), ...object(row.decorate_card), ...object(row.decorate), ...object(row.decoration_card) }
  const fan = object(decoration.fan), plate = object(row.nameplate), medal = object(object(row.fans_medal).medal)
  const vip = object(row.vip), vipLabel = object(vip.label)
  const fanNumber = [fan.num_desc, fan.num_str, decoration.card_number, decoration.fan_card_no, decoration.card_no, decoration.serial,
    row.card_number, row.fan_card_no, row.card_no, row.serial]
    .map(value => text(value) ?? numericId(value)).find(Boolean)
  return name ? {
    uid: uid && /^[1-9]\d*$/.test(uid) ? uid : undefined,
    name, avatar: url(row.face ?? row.avatar), verified: type === undefined ? undefined : type >= 0, label: text(verify.title, verify.desc),
    verifyType: type === 0 || type === 1 ? type : undefined,
    level: num(row.level ?? object(row.level_info).current_level),
    pendant: url(typeof row.pendant === 'string' ? row.pendant : object(row.pendant).image),
    decorationCard: url(typeof row.decoration_card === 'string' ? row.decoration_card : text(decoration.card_url, decoration.image)),
    fanNumber, fanColor: text(fan.color, decoration.fan_color), nameplate: text(row.nameplate, plate.name),
    vipLabel: text(vipLabel.text) ?? (num(vip.status) === 1 ? '大会员' : undefined),
    medalName: text(medal.medal_name, medal.medalName), medalLevel: num(medal.level ?? medal.medal_level ?? medal.medalLevel),
  } : undefined
}
function mergeAuthor(current: CardData['author'], enriched: CardData['author']): CardData['author'] {
  if (!current || !enriched) return current ?? enriched
  return { ...enriched, ...current, avatar: current.avatar ?? enriched.avatar,
    level: current.level ?? enriched.level, verifyType: current.verifyType ?? enriched.verifyType,
    verified: current.verified ?? enriched.verified, label: current.label ?? enriched.label,
    pendant: current.pendant ?? enriched.pendant, decorationCard: current.decorationCard ?? enriched.decorationCard,
    fanNumber: current.fanNumber ?? enriched.fanNumber, fanColor: current.fanColor ?? enriched.fanColor,
    nameplate: current.nameplate ?? enriched.nameplate, vipLabel: current.vipLabel ?? enriched.vipLabel,
    medalName: current.medalName ?? enriched.medalName, medalLevel: current.medalLevel ?? enriched.medalLevel }
}
function items(value: unknown): CardData['items'] {
  return rows(value).flatMap(row => {
    const id = row.bvid ?? row.id ?? row.aid ?? row.ep_id ?? row.cvid ?? row.sid ?? row.season_id
    const title = text(row.long_title, row.title, row.name)
    return id != null && title ? [{ id: String(id), title, description: text(row.intro, row.desc) }] : []
  })
}
function itemCover(value: unknown): CardData['cover'] {
  const row = object(value)
  return image(text(row.cover, row.pic, row.image_url, row.cover_url, row.banner_url)) ?? images(row.image_urls ?? row.covers)[0]
}
function plain(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  return text(v.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim())
}
function chargingVideo(row: Row): boolean {
  return [row.is_upower_exclusive, row.is_charging_arc].some(flag => flag === true || num(flag) === 1)
}
function videoDuration(row: Row): number | undefined {
  const length = text(row.length, row.duration_text)
  return num(row.duration) ?? (length && /^\d+(?::\d+)+$/.test(length) ? length.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0) : undefined)
}
function videoCard(link: CardLink, row: Row): CardData {
  const counts = object(row.stat), rights = object(row.rights)
  const isInteractive = num(rights.is_stein_gate) === 1
  const isCharging = chargingVideo(row) || chargingVideo(rights)
  const pages = rows(row.pages).flatMap(entry => {
    const page = num(entry.page), cid = num(entry.cid)
    return page !== undefined && cid !== undefined ? [{ page, cid, part: typeof entry.part === 'string' ? entry.part : '', duration: num(entry.duration) }] : []
  })
  return { ...link, ...(isInteractive && { type: 'interactive_video', isInteractive }), ...(isCharging && { isCharging }),
    ...(pages.length && { pages }), title: text(row.title) ?? invalid(), description: text(row.desc, row.description),
    cover: image(row.pic ?? row.cover, row.dimension), author: author(row.owner ?? { mid: row.mid ?? row.uid, name: row.author }), duration: videoDuration(row),
    publishedAt: num(row.pubdate ?? row.created), stats: stats({ 播放: counts.view ?? row.play, 弹幕: counts.danmaku ?? row.video_review, 点赞: counts.like, 收藏: counts.favorite, 评论: counts.reply ?? row.comment }) }
}
function liveCard(link: CardLink, room: Row, owner: Row, watched = object(room.watched_show)): CardData {
  return { ...link, title: text(room.title) ?? '直播间', description: plain(room.description) ?? text(room.area_name),
    author: author(owner), cover: image(text(room.user_cover, room.cover, room.keyframe, room.background)), liveStatus: num(room.live_status ?? room.liveStatus),
    roomId: numericId(room.room_id ?? room.roomid) ?? numericId(link.id),
    stats: stats({ 人气: text(watched.text_large) ?? watched.num ?? room.online, 分区: [text(room.parent_area_name), text(room.area_name)].filter(Boolean).join(' · ') || undefined }), publishedAt: startTime(room) }
}
function startTime(room: Row): number | undefined {
  const raw = room.live_time ?? room.live_start_time
  if (num(raw)) return num(raw)
  if (typeof raw === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(raw)) {
    const millis = Date.parse(raw.replace(' ', 'T') + '+08:00')
    if (millis > 0) return millis / 1000
  }
}
function seasonCard(link: CardLink, season: Row, episode?: Row, includeItems = true): CardData {
  const counts = object(season.stat), seasonId = identifier(season.season_id)
  const publish = object(season.publish), latest = object(season.new_ep)
  const seriesTitle = text(season.season_title, season.title) ?? invalid()
  const part = episode && text(episode.long_title, episode.share_copy, episode.title)
  const areas = Array.isArray(season.areas) ? season.areas.map(area => text(area, object(area).name)).filter(Boolean) : []
  const styles = Array.isArray(season.styles) ? season.styles.map(style => text(style, object(style).name)).filter(Boolean) : []
  const typeName = text(season.type_desc), seasonType = num(season.season_type ?? season.type)
  const isFilm = seasonType === 2 || seasonType === 3 || /电影|纪录/.test([typeName, ...styles].join(' '))
  const release = text(publish.pub_time_show, publish.release_date_show), finished = num(publish.is_finish) === 1
  const rawWeekday = publish.weekday ?? season.weekday
  const weekday = num(rawWeekday), day = weekday === undefined ? text(rawWeekday) : '日一二三四五六日'[weekday]
  const schedule = day && (/周|更新/.test(day) ? day : `每周${day}更新`)
  const releaseStatus = isFilm ? text(publish.status_text, publish.release_status, season.status_text, latest.desc)
    ?? (release && /播|映|上线|上映/.test(release) ? undefined : num(publish.is_started) === 0 ? '即将上映' : '已上映')
    : finished ? '已完结' : '连载中'
  const subtitle = [text(season.subtitle), areas.join('/'), styles.join('/')].filter(Boolean).join(' · ')
  return { ...link, seasonId, title: part ? `${seriesTitle} · ${part}` : seriesTitle, subtitle: subtitle || undefined, description: text(season.evaluate, season.subtitle),
    cover: image(episode?.cover ?? season.cover, episode?.dimension), author: author(season.up_info), publishedAt: num(episode?.pub_time),
    duration: num(episode?.duration) === undefined ? undefined : Number(episode?.duration) / 1000, items: includeItems ? items(season.episodes) : undefined,
    statusText: [...new Set([release, releaseStatus, !finished && !isFilm ? schedule : undefined, !isFilm ? text(latest.desc) : undefined].filter(Boolean))].join(' · '),
    stats: stats({ 播放: counts.views, 追番: counts.follow, 弹幕: counts.danmakus, 评分: object(season.rating).score }) }
}
function published(ep: Row, now: number): boolean {
  const when = num(ep.pub_time), explicit = ep.is_published
  if (explicit === false || explicit === 0 || explicit === '0' || (when !== undefined && when > now)) return false
  if (/未开播|未播出|即将上线|敬请期待/.test(text(ep.badge) ?? '')) return false
  // Unknown status codes must not turn scheduled episodes into notifications.
  const status = ep.status ?? ep.episode_status
  if (status != null) return [2, 6, 8, 9, 13].includes(num(status) ?? -1)
  return explicit === true || explicit === 1 || explicit === '1' || (when !== undefined && when > 0)
}

function riskControl(error: unknown): error is BiliApiError {
  return error instanceof BiliApiError && (error.code === -352 || error.code === -412)
}

function fingerprintCookies(cookie: string): string[] {
  return cookie.split(/;\s*/).filter(part => fingerprintPattern.test(part))
}

function articleCard(link: CardLink, data: Row, canonicalUrl?: string, dynamic?: CardData, html?: string): CardData {
  const counts = object(data.stats), pics = images(data.image_urls)
  const summary = text(data.summary) ?? plain(data.content)
  const holder = html?.match(/<(div|article)\b[^>]*(?:id="read-article-holder"|class="[^"\n]*(?:article-holder|opus-module-content)[^"\n]*")[^>]*>([\s\S]*?)<\/\1>/i)
  const htmlBody = plain(holder?.[2]?.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<\/p>/gi, '\n'))?.slice(0, 2500)
  const dynamicBody = dynamic?.description
  const body = dynamicBody && (!summary || !needsOpusDetail(dynamicBody)) ? dynamicBody : summary ?? htmlBody
  const description = body && (pics.length || dynamic?.images?.length) ? text(stripPicturePlaceholders(body)) : body
  const primary = author({ mid: data.mid, uid: data.uid, name: text(data.author_name, data.author, data.uname), face: data.author_face, ...object(data.author) })
  const articleStats = stats({ 阅读: counts.view ?? data.view, 点赞: counts.like ?? data.like, 收藏: counts.favorite ?? data.favorite })
  const seen = new Set(dynamic?.images?.map(pic => pic.url)), extra = gallery(pics.filter(pic => !seen.has(pic.url)))
  return { ...dynamic, ...link, canonicalUrl, title: text(data.title, dynamic?.title) ?? invalid(), description,
    richText: body === dynamicBody ? dynamic?.richText : undefined,
    author: mergeAuthor(primary, dynamic?.author),
    publishedAt: [data.publish_time, data.ctime, data.ptime, dynamic?.publishedAt].map(num).find(value => value !== undefined && value > 0),
    cover: image(text(data.banner_url, data.origin_image_url)) ?? dynamic?.cover ?? pics[0],
    images: [...(dynamic?.images ?? []), ...(extra.images ?? [])], media: [...(dynamic?.media ?? []), ...(extra.media ?? [])],
    stats: articleStats.length ? articleStats : dynamic?.stats,
  }
}

export class BiliClient {
  private readonly wbi: WbiClient
  private readonly authorCache = new LruCache<NonNullable<CardData['author']>>(256, 10 * 60 * 1000)
  private readonly authorPending = new Map<string, Promise<CardData['author']>>()
  private fingerprint?: { cookie: string; expires: number }
  private fingerprintPending?: Promise<string>
  constructor(private readonly http: HttpClient, private readonly credentials: Pick<CredentialStore, 'get'>, private readonly signal?: AbortSignal) {
    const wbiHttp: HttpClient = {
      request: (address, options) => http.request(address, options),
      text: (address, options) => http.text(address, options),
      json: async <T>(address: string, options?: HttpOptions) => {
        const endpoint = new URL(address), cookie = options?.headers?.Cookie ?? ''
        const response = await this.envelope(endpoint, true, cookie)
        const anonymous = fingerprintCookies(cookie).join('; ')
        if (response.code === -101 && cookie !== anonymous && !object(response.data).wbi_img) {
          return await this.envelope(endpoint, true, anonymous) as T
        }
        return response as T
      },
    }
    this.wbi = new WbiClient(wbiHttp, () => this.effectiveCookie(), signal)
  }

  private async effectiveCookie(): Promise<string> {
    const original = (await this.credentials.get()).cookie ?? ''
    const configured = new Set(fingerprintCookies(original).map(part => part.split('=', 1)[0]))
    if (configured.has('buvid3') && configured.has('buvid4')) return original
    const generated = this.fingerprint && this.fingerprint.expires > Date.now() ? this.fingerprint.cookie
      : await (this.fingerprintPending ??= this.loadFingerprint().finally(() => { this.fingerprintPending = undefined }))
    return [original, ...fingerprintCookies(generated).filter(part => !configured.has(part.split('=', 1)[0]))].filter(Boolean).join('; ')
  }

  private async loadFingerprint(): Promise<string> {
    let cookie = ''
    try {
      const response = await this.request(new URL(`https://${api}/x/frontend/finger/spi`))
      if (response.status === 200) {
        const envelope = object(JSON.parse(response.body.toString('utf8')))
        const data = object(envelope.data)
        const buvid3 = text(data.b_3), buvid4 = text(data.b_4)
        if (envelope.code === 0 && buvid3 && buvid4 && !/[;\r\n]/.test(buvid3 + buvid4)) cookie = `buvid3=${buvid3}; buvid4=${buvid4}`
      }
    } catch { cookie = '' }
    this.fingerprint = { cookie, expires: Date.now() + (cookie ? 6 * 3600_000 : 60_000) }
    return cookie
  }

  async getAccountInfo(): Promise<{ loggedIn: boolean; uid?: string; name?: string }> {
    const response = await this.envelope(new URL(`https://${api}/x/web-interface/nav`), true, await this.effectiveCookie())
    const data = object(response.data)
    if (response.code !== 0 || data.isLogin !== true) return { loggedIn: false }
    const uid = numericId(data.mid ?? data.uid), name = text(data.uname, data.name)
    return { loggedIn: true, ...(uid && { uid }), ...(name && { name }) }
  }

  async isLoggedIn(): Promise<boolean> {
    return (await this.getAccountInfo()).loggedIn
  }

  private async request(address: URL, cookie?: string | null, followRedirects = false): Promise<HttpResult> {
    const path = address.pathname
    if (address.protocol !== 'https:' || !credentialHosts.has(address.hostname)) throw new BiliApiError(-1, 'Invalid Bilibili endpoint')
    const response = await this.http.request(address.href, {
      allowedHosts: [address.hostname], followRedirects, signal: this.signal,
      headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', ...(cookie ? { Cookie: cookie } : {}) },
    }).catch(() => { throw new BiliApiError(-1, `Bilibili request failed (${path})`) })
    if (response.status < 200 || response.status >= 300) throw new BiliApiError(-response.status, `Bilibili HTTP ${response.status} (${path})`)
    return response
  }

  private async envelope(address: URL, anonymousNav = false, cookie?: string | null): Promise<Row> {
    const response = await this.request(address, cookie)
    let envelope: Row
    try {
      // The Node 22 JSON reviver exposes the original lexeme before integer rounding.
      envelope = requiredObject(JSON.parse(response.body.toString('utf8'), (_key: string, value: unknown, context?: { source?: string }) =>
        typeof value === 'number' && !Number.isSafeInteger(value) && /^\d+$/.test(context?.source ?? '') ? context!.source : value))
    } catch { return invalid() }
    if (typeof envelope.code !== 'number') invalid()
    if (envelope.code !== 0 && !(anonymousNav && envelope.code === -101)) {
      throw new BiliApiError(envelope.code, `Bilibili API ${envelope.code} (${address.pathname})`)
    }
    return envelope
  }

  private async get(path: string, params: Params, host = api, signed = false): Promise<Row> {
    const query = signed ? await this.wbi.sign(params).catch(error => {
      if (error instanceof BiliApiError) throw error
      throw new BiliApiError(-1, 'Bilibili WBI signing failed')
    }) : new URLSearchParams(params).toString()
    const address = new URL(`https://${host}${path}?${query}`)
    const cookie = await this.effectiveCookie(), anonymous = fingerprintCookies(cookie).join('; ')
    const envelope = await this.envelope(address, false, cookie).catch(error => {
      if (!(error instanceof BiliApiError && error.code === -101) || cookie === anonymous) throw error
      return this.envelope(address, false, anonymous)
    })
    return requiredObject(envelope.data ?? envelope.result)
  }
  private async profile(uid: string): Promise<Row> {
    try { return await this.get('/x/space/wbi/acc/info', { mid: uid }, api, true) }
    catch (error) {
      if (!riskControl(error) && !(error instanceof BiliApiError && error.code === -403)) throw error
      const data = await this.get('/x/web-interface/card', { mid: uid, photo: 'true' }).catch(() => { throw error })
      const card = requiredObject(data.card)
      return { ...card, top_photo: object(card.space).l_img, follower: data.follower, following: card.attention, likes: data.like_num }
    }
  }
  private season(params: Params) { return this.get('/pgc/view/web/season', params) }

  private async enrichAuthor(uid: string): Promise<CardData['author']> {
    const cached = this.authorCache.get(uid)
    if (cached) return cached
    const pending = this.authorPending.get(uid)
    if (pending) return pending
    const request = this.get('/x/web-interface/card', { mid: uid, photo: 'false' }).then(data => {
      const enriched = author(requiredObject(data.card))
      if (enriched) this.authorCache.set(uid, enriched)
      return enriched
    }).catch(() => undefined).finally(() => { this.authorPending.delete(uid) })
    this.authorPending.set(uid, request)
    return request
  }

  private async enrichCardAuthor(card: CardData, lookup = true): Promise<CardData> {
    const current = card.author
    if (!current?.uid) return card
    const cached = this.authorCache.get(current.uid)
    const hasProfile = current.level !== undefined && current.verifyType !== undefined && current.pendant !== undefined && current.vipLabel !== undefined
    const enriched = cached ?? (lookup && !hasProfile ? await this.enrichAuthor(current.uid) : undefined)
    card.author = mergeAuthor(current, enriched)
    return card
  }

  private async opusItem(id: string): Promise<Row> {
    const data = await this.get(opusDetailPath, { id })
    return normalizeOpus(requiredObject(data.item ?? data))
  }

  private async dynamicItem(id: string): Promise<Row> {
    const data = await this.get(dynamicDetailPath, { id, features: 'itemOpusStyle' })
    return normalizeOpus(requiredObject(data.item))
  }

  private async resolveVideo(link: CardLink): Promise<CardData> {
    const params: Params = /^BV/i.test(link.id) ? { bvid: link.id } : { aid: identifier(link.id.replace(/^av/i, '')) }
    return this.enrichCardAuthor(videoCard({ ...link, type: 'video' }, await this.get('/x/web-interface/view', params)), true)
  }

  private async resolveDynamic(link: CardLink, article?: Row | null): Promise<CardData> {
    const source = await this.dynamicItem(link.id).then(row => ({ row, fullOpus: false })).catch(async error => {
      if (link.type !== 'opus' && article === undefined) throw error
      const row = await this.opusItem(link.id).catch(() => { throw error })
      return { row, fullOpus: true }
    })
    return this.dynamicCard(link, source.row, article === undefined, article, source.fullOpus)
  }

  private async dynamicCard(link: CardLink, row: Row, lookupAuthor = true, article?: Row | null, fullOpus = false): Promise<CardData> {
    requiredObject(row.modules)
    const primary = dynamicContent(row)
    const reference = articleReference(row)
    const needsDetail = primary.needsDetail || (primary.isOpus && !primary.embeddedCards.length) || (link.type === 'opus' && !reference.id)
    const detail = !fullOpus && needsDetail ? await this.opusItem(link.id).catch(() => undefined) : undefined
    const fallback = detail && dynamicContent(detail)
    const cv = reference.id ?? (detail && articleReference(detail).id)
    const convert = link.type === 'opus' && cv
    const selected = fallback?.description && (!primary.description || (!fallback.incompleteBody && (primary.incompleteBody || fallback.description.length >= primary.description.length)))
      ? fallback : primary
    let { description, richText } = selected
    if (!richText.length && description === primary.description) richText = primary.richText
    const pics = new Map(primary.pics.map(pic => [pic.url, pic])), media = [...primary.media]
    for (const pic of fallback?.pics ?? []) if (!pics.has(pic.url)) pics.set(pic.url, pic)
    for (const item of fallback?.media ?? []) {
      const index = media.findIndex(existing => existing.url === item.url || (existing.type === 'image' && existing.url === item.poster))
      if (index === -1) media.push(item)
      else if (item.type === 'live_photo') media[index] = item
    }
    const useArticleBody = selected.incompleteBody
    if (article === undefined && cv && (convert || useArticleBody)) {
      article = await this.get('/x/article/viewinfo', { id: cv }).catch(() => null)
    }
    if (article && useArticleBody) {
      const summary = text(article.summary) ?? plain(article.content)
      if (summary && (!description || !needsOpusDetail(summary))) {
        if (summary !== description) richText = [{ type: 'text', text: summary }]
        description = summary
      }
    }
    for (const pic of images(article?.image_urls)) {
      if (pics.has(pic.url)) continue
      pics.set(pic.url, pic)
      media.push({ type: 'image', url: pic.url })
    }
    if (pics.size && description) {
      description = text(stripPicturePlaceholders(description))
      richText = richText.map(node => node.type === 'text' && node.text.includes('[图片]')
        ? { ...node, text: node.text.replace(/\s*\[图片\]\s*/g, '\n') } : node).filter(node => node.text.length)
      if (!description) richText = richText.filter(node => node.text.trim().length)
    }
    const topic = primary.topicNode ?? fallback?.topicNode
    if (topic && !richText.some(node => node.type === 'topic' && node.text.replace(/#/g, '') === topic.text.replace(/#/g, ''))) {
      richText = [topic, { type: 'text', text: ' ' }, ...(richText.length ? richText : description ? [{ type: 'text', text: description } as const] : [])]
    }
    let vote = voteCard(fallback?.vote, primary.vote)
    if (vote?.voteId) {
      const data = await this.get('/x/vote/vote_info', { vote_id: vote.voteId }).catch(() => undefined)
      if (data) vote = voteCard(data, vote)
    }
    const embeddedCards = mergeEmbedded(primary.embeddedCards, fallback?.embeddedCards ?? [])
    const owner = mergeAuthor(author(primary.author), author(fallback?.author))
    const card: CardData = { ...link, title: text(primary.title, fallback?.title, article?.title) ?? '', description,
      richText: richText.length ? richText : undefined, vote, embeddedCards: embeddedCards.length ? embeddedCards : undefined,
      cover: primary.cover ?? fallback?.cover ?? image(text(article?.banner_url, article?.origin_image_url)) ?? pics.values().next().value,
      images: [...pics.values()], media, author: owner, publishedAt: num(primary.author.pub_ts ?? fallback?.author.pub_ts),
      stats: primary.stats.length ? primary.stats : fallback?.stats ?? [],
    }
    const original = normalizeOpus(object(object(row.orig).item ?? row.orig ?? detail?.orig))
    if (original.modules) {
      const id = identifier(original.id_str ?? original.id)
      card.original = await this.dynamicCard({ type: 'dynamic', id, url: `https://t.bilibili.com/${id}` }, original, lookupAuthor)
      if (articleReference(original).isArticle) card.isArticleOrig = true
    }
    if (convert) {
      const previewOnly = !fullOpus && selected === primary && !primary.isOpus && !primary.richText.length
        && !!text(article?.summary, plain(article?.content))
      const parsed = { ...card, title: card.title || `专栏 cv${cv}`,
        ...(previewOnly && { description: undefined, richText: undefined }) }
      return this.enrichCardAuthor(articleCard({ ...link, type: 'article', id: cv }, article ?? {}, `https://${www}/opus/${link.id}`, parsed), lookupAuthor)
    }
    return this.enrichCardAuthor(card, lookupAuthor)
  }

  private async latestDynamic(uid: string): Promise<CardData | undefined> {
    const data = await this.get(spaceFeedPath, { host_mid: uid, offset: '', features: 'itemOpusStyle', timezone_offset: '-480' }, api, true)
    const sorted = (Array.isArray(data.items) ? data.items.slice(0, 5) : []).map(object).sort((a, b) =>
      (num(object(object(b.modules).module_author).pub_ts) ?? 0) - (num(object(object(a.modules).module_author).pub_ts) ?? 0))
    const row = sorted.find(item => numericId(item.id_str ?? item.id) && item.modules)
    if (row) {
      const id = identifier(row.id_str ?? row.id)
      return this.dynamicCard({ type: 'dynamic', id, url: `https://t.bilibili.com/${id}` }, normalizeOpus(row))
    }
  }

  private async resolveArticle(link: CardLink): Promise<CardData> {
    const cv = identifier(link.id.replace(/^cv/i, '')), address = new URL(`https://${www}/read/cv${cv}`)
    const [info, page] = await Promise.allSettled([
      this.get('/x/article/viewinfo', { id: cv }),
      this.effectiveCookie().then(cookie => this.request(address, cookie, true)),
    ])
    const data = info.status === 'fulfilled' ? info.value : null
    const final = page.status === 'fulfilled' ? URL.parse(page.value.url) : null
    const opusId = final?.hostname === www ? final.pathname.match(/^\/opus\/(\d+)\/?$/)?.[1] : undefined
    const canonical = opusId ? `https://${www}/opus/${opusId}` : undefined
    const dynamic = opusId && canonical ? await this.resolveDynamic({ type: 'dynamic', id: opusId, url: canonical }, data).catch(() => undefined) : undefined
    if (info.status === 'rejected' && !dynamic?.title) throw info.reason
    const html = page.status === 'fulfilled' ? page.value.body.toString('utf8') : undefined
    return this.enrichCardAuthor(articleCard(link, data ?? {}, canonical, dynamic, html))
  }

  private async resolveLive(link: CardLink): Promise<CardData> {
    const params = { room_id: link.id }
    try {
      const data = await this.get('/xlive/web-room/v1/index/getInfoByRoom', params, live)
      const room = requiredObject(data.room_info), anchor = requiredObject(data.anchor_info)
      const owner = requiredObject(anchor.base_info), level = object(anchor.live_info)
      identifier(room.room_id)
      return this.enrichCardAuthor(liveCard(link, room, { ...owner, uid: owner.uid ?? room.uid, level: owner.level ?? level.level }, object(data.watched_show ?? room.watched_show)))
    } catch {
      const room = await this.get('/room/v1/Room/get_info', params, live)
      const owner = await this.get('/live_user/v1/Master/info', { uid: identifier(room.uid) }, live)
      return this.enrichCardAuthor(liveCard(link, room, { ...requiredObject(owner.info), uid: room.uid }))
    }
  }

  private async resolveFavorite(link: CardLink, type?: string): Promise<CardData> {
    const subtype = type === 'article' || type === 'cheese' ? type : 'video'
    const subtitle = { video: '视频收藏夹', article: '专栏收藏夹', cheese: '课程收藏夹' }[subtype]
    let payload: unknown
    if (subtype === 'video') {
      payload = await this.get('/x/v3/fav/resource/list', { media_id: link.id, pn: '1', ps: '20', platform: 'web' })
    } else {
      const cookie = await this.effectiveCookie()
      if (/(?:^|;\s*)SESSDATA=[^;\s]+/i.test(cookie)) {
        // These endpoints read the signed-in account's own favorites.
        const uid = subtype === 'cheese' ? (await this.getAccountInfo().catch(() => undefined))?.uid : undefined
        const path = subtype === 'article' ? '/x/article/favorites/list/all?pn=1&ps=16'
          : uid ? `/pugv/app/web/favorite/page?pn=1&ps=10&mid=${uid}` : undefined
        if (path) payload = (await this.envelope(new URL(`https://${api}${path}`), false, cookie).catch(() => undefined))?.data
      }
    }
    const data = object(payload), info = object(data.info), nested = object(data.data)
    const content = [payload, data.medias, data.items, data.list, data.articles, data.data, nested.list, nested.items].find(Array.isArray)
    const first = rows(content)[0]
    return { ...link, title: text(info.title, data.title) ?? subtitle, subtitle, description: text(info.intro, info.desc, first?.title),
      author: author(info.upper), cover: itemCover(info) ?? itemCover(first), items: items(content),
      stats: stats({ 内容: info.media_count ?? data.total ?? rows(content).length, 收藏: object(info.cnt_info).collect }) }
  }

  async resolve(link: LinkDescriptor): Promise<CardData> {
    const { type, id, meta } = link
    const base = { type, id, url: link.url }
    switch (type) {
      case 'video': return this.resolveVideo({ ...base, type })
      case 'bangumi': case 'media': case 'ep': {
        let seasonId = id.replace(/^(md|ss|ep)/i, '')
        if (type === 'media') {
          const review = await this.get('/pgc/review/user', { media_id: seasonId })
          seasonId = identifier(requiredObject(review.media).season_id)
        }
        const data = await this.season(type === 'ep' ? { ep_id: seasonId } : { season_id: seasonId })
        const episode = type === 'ep' ? rows(data.episodes).find(ep => String(ep.id) === seasonId) : undefined
        return seasonCard({ ...base, type }, data, episode)
      }
      case 'dynamic': case 'opus': return this.resolveDynamic({ ...base, type })
      case 'article': return this.resolveArticle({ ...base, type })
      case 'live': return this.resolveLive({ ...base, type })
      case 'user': {
        const profile = await this.profile(id)
        const [relation, upstat, latestDynamic] = await Promise.all([
          'follower' in profile ? profile : this.get('/x/relation/stat', { vmid: id }),
          this.get('/x/space/upstat', { mid: id }).catch(() => undefined),
          this.latestDynamic(id).catch(() => undefined),
        ])
        const profileAuthor = author({ mid: id, ...profile })
        return { ...base, type, title: text(profile.name) ?? invalid(), author: profileAuthor, description: text(profile.sign), latestDynamic,
          cover: image(profile.top_photo), stats: stats({ 粉丝: relation.follower, 关注: relation.following, 播放: object(upstat?.archive).view, 获赞: upstat?.likes ?? profile.likes }),
          liveStatus: num(object(profile.live_room).liveStatus) }
      }
      case 'favorite_list': return this.resolveFavorite({ ...base, type }, meta.favoriteType)
      case 'audio': case 'audio_list': {
        const list = type === 'audio_list', sid = id.replace(/^a[um]/i, '')
        const root = '/audio/music-service-c/web', row = await this.get(`${root}/${list ? 'menu' : 'song'}/info`, { sid }, www)
        const songs = list ? await this.get(`${root}/song/of-menu`, { sid, pn: '1', ps: '20' }, www) : undefined
        const counts = object(row.statistic)
        const tracks = songs?.data ?? songs?.list ?? row.songs
        return { ...base, type, title: text(row.title) ?? invalid(), subtitle: list ? '歌单' : '音频', description: text(row.intro), author: author({ name: text(row.author, row.uname), face: row.face }),
          duration: num(row.duration), cover: itemCover(row) ?? itemCover(rows(tracks)[0]), publishedAt: num(row.passtime ?? row.ctime), items: items(tracks),
          stats: stats({ 播放: counts.play, 收藏: counts.collect, 评论: counts.comment, 曲目: songs?.totalSize ?? row.song_num ?? row.song_count }) }
      }
      case 'topic': {
        const data = await this.get('/x/topic/web/details/top', { topic_id: id }, topicHost)
        const topic = object(data.topic_item ?? data), counts = object(topic.count ?? topic)
        return { ...base, type, title: text(topic.name, topic.topic_name) ?? invalid(), subtitle: '话题', description: text(topic.description, topic.desc),
          cover: image(topic.icon ?? topic.cover), author: author(topic.creator ?? { name: topic.creator_name }), stats: stats({ 浏览: counts.view ?? counts.view_count, 讨论: counts.discuss ?? counts.discuss_count }) }
      }
      case 'channel_series': {
        const seriesId = meta.seriesId ?? id, isSeason = meta.seriesType === 'season'
        let info: Row, archives: Row
        if (isSeason) {
          archives = await this.get('/x/polymer/web-space/seasons_archives_list', { mid: meta.uid, season_id: seriesId, page_num: '1', page_size: '20' })
          info = requiredObject(archives.meta)
        } else {
          info = requiredObject((await this.get('/x/series/series', { series_id: seriesId })).meta)
          archives = await this.get('/x/series/archives', { mid: identifier(info.mid ?? meta.uid), series_id: seriesId, pn: '1', ps: '20' })
        }
        const first = rows(archives.archives)[0]
        return { ...base, type, title: text(info.name, info.title) ?? invalid(), subtitle: isSeason ? '合集' : '列表', description: text(info.description, info.intro), cover: itemCover(info) ?? itemCover(first),
          author: author(info.upper ?? { name: first?.author }), items: items(archives.archives), stats: stats({ 视频: info.total ?? object(archives.page).total }) }
      }
      case 'article_list': {
        const data = await this.get('/x/article/list/web/articles', { id: id.replace(/^rl/, '') }), info = requiredObject(data.list)
        return { ...base, type, title: text(info.name, info.title) ?? invalid(), subtitle: '专栏文集', description: text(info.summary, info.intro), cover: itemCover(info) ?? itemCover(rows(data.articles)[0]),
          author: author(data.author), items: items(data.articles), stats: stats({ 专栏: info.articles_count ?? rows(data.articles).length, 阅读: info.read }) }
      }
      case 'note': {
        const data = await this.get('/x/note/publish/info', { cvid: id.replace(/^cv/, '') })
        let content = data.content
        if (typeof content === 'string' && content.trimStart().startsWith('[')) {
          try { content = JSON.parse(content) } catch { invalid() }
        }
        const blocks = rows(content), pics = images(blocks.map(block => object(block.insert).imageUpload))
        if (!pics.length) pics.push(...images(data.image_urls ?? data.images))
        return { ...base, type, title: text(data.title) ?? `笔记 cv${id.replace(/^cv/i, '')}`, subtitle: '笔记', description: text(data.summary, blocks.map(block => text(block.insert)).join('').trim(), plain(content)),
          cover: pics[0] ?? itemCover(data), ...gallery(pics), author: author(data.author ?? data), stats: stats({ 图片: pics.length }) }
      }
      case 'cheese_video': {
        const season = meta.seasonId ?? (/^ss/.test(id) ? id.slice(2) : undefined)
        const ep = meta.epId ?? id.replace(/^ep/, '')
        const data = await this.get('/pugv/view/web/season', season ? { season_id: season } : { ep_id: ep })
        const episodes = rows(data.episodes), episode = season ? undefined : episodes.find(item => String(item.id) === ep)
        return { ...base, type, title: text(episode?.title, data.title) ?? invalid(), subtitle: text(data.title) ?? '课程', description: text(data.subtitle, data.desc),
          cover: itemCover(episode) ?? itemCover(data) ?? itemCover(episodes[0]), seasonId: identifier(data.season_id ?? season),
          author: author(data.up_info), items: items(episodes), stats: stats({ 课时: data.ep_count ?? episodes.length, 播放: object(data.stat).play }) }
      }
      default: throw new BiliApiError(-1, 'Unsupported Bilibili link type')
    }
  }

  private async dynamicFeed(uid: string, old: string | undefined, feed: SubscriptionFeed, includeVideos: boolean, includeArticles: boolean) {
    const previous = BigInt(identifier(old ?? '0'))
    let newest = previous, offset = ''
    const offsets = new Set<string>(), seen = new Set<string>()
    for (let page = 1; page <= pageLimit; page++) {
      const data = await this.get(spaceFeedPath, { host_mid: uid, offset, features: 'itemOpusStyle', timezone_offset: '-480' }, api, true)
      let crossed = false
      for (const item of requiredRows(data.items)) {
        const id = identifier(item.id_str ?? item.id), value = BigInt(id)
        const modules = object(item.modules), tag = object(modules.module_tag)
        const pinned = tag.text === '置顶' || item.is_top === true || item.is_top === 1
        if (!pinned && value <= previous) crossed = true
        if (value > newest) newest = value
        if (old === undefined || value <= previous || seen.has(id)) continue
        seen.add(id)
        if (item.type === 'DYNAMIC_TYPE_LIVE_RCMD') continue
        const article = articleReference(item)
        if (article.isArticle && !includeArticles) continue
        const dynamic = object(modules.module_dynamic), major = object(dynamic.major), archive = object(major.archive)
        const archivePost = item.type === 'DYNAMIC_TYPE_AV' || major.type === 'MAJOR_TYPE_ARCHIVE'
        const action = text(object(modules.module_author).pub_action)?.trim()
        const descriptions = [object(dynamic.desc), object(object(major.opus).summary)]
        const description = descriptions.map(desc => text(desc.text, (Array.isArray(desc.rich_text_nodes) ? desc.rich_text_nodes : [])
          .map(node => text(object(node).text, object(node).orig_text) ?? '').join(''))?.trim()).find(Boolean)
        const title = text(archive.title)?.trim()
        const independent = action === '发布了动态视频' || /^动态视频[｜|]/.test(title ?? '')
          || (!!title || !!text(archive.bvid) || archive.aid !== undefined) && !!description
            && description !== title && description !== action && !/^(?:投稿|发布)了(?:一个|新)?视频[：:。！!\s]*$/.test(description)
        const automatic = archivePost && !independent
        if (automatic && !includeVideos) continue
        const videoId = automatic ? text(archive.bvid) ?? (numericId(archive.aid) && `av${archive.aid}`) : undefined
        const key = videoId ? `video:${videoId}` : article.id ? `article:cv${article.id}` : `dynamic:${id}`
        const link: CardLink = { type: 'dynamic', id, url: `https://t.bilibili.com/${id}` }
        const card = await this.resolveDynamic(link).catch(() => {
          this.signal?.throwIfAborted()
          return this.dynamicCard(link, normalizeOpus(item), true)
        })
        feed.events.push({ key, cursor: id, card, kind: 'dynamic' })
      }
      if (old === undefined || crossed || data.has_more === false || data.has_more === 0) {
        feed.cursors.dynamic = String(newest)
        return
      }
      offset = text(data.offset) ?? invalid()
      if (offsets.has(offset)) throw new BiliApiError(-1, 'Repeated Bilibili dynamic offset')
      offsets.add(offset)
    }
    throw new BiliApiError(-1, 'Bilibili dynamic page limit reached before cursor')
  }

  private async videoFeed(uid: string, cursors: Params, feed: SubscriptionFeed) {
    const previous = cursors.video, since = num(cursors.videoTime)
    const knownAtWatermark = new Set((cursors.videoIds ?? previous ?? '').split(',').filter(Boolean))
    const seen = new Set<string>(), newestIds = new Set(knownAtWatermark)
    let newest = previous ?? '0', newestTime = since ?? 0
    for (let page = 1; page <= pageLimit; page++) {
      const data = await this.get('/x/space/wbi/arc/search', { mid: uid, pn: String(page), ps: String(videoPageSize), order: 'pubdate' }, api, true)
      const videos = requiredRows(object(data.list).vlist)
      let crossed = false
      for (const row of videos) {
        const id = text(row.bvid) ?? `av${identifier(row.aid)}`, time = num(row.created) ?? invalid()
        const pinned = row.is_top === 1 || row.is_top === true
        if (since === undefined && crossed && !pinned) continue
        if (since === undefined && id === previous) {
          if (time > newestTime) {
            newest = id
            newestTime = time
            newestIds.clear()
          }
          if (time === newestTime) newestIds.add(id)
          if (!pinned) crossed = true
          continue
        }
        if (since !== undefined && time < since) {
          if (!pinned) crossed = true
          continue
        }
        if (seen.has(id)) continue
        seen.add(id)
        if (time > newestTime || newest === '0') {
          newest = id
          newestTime = time
          newestIds.clear()
        }
        if (time === newestTime) newestIds.add(id)
        if (previous !== undefined && !knownAtWatermark.has(id)) {
          const link: CardLink = { type: 'video', id, url: `https://www.bilibili.com/video/${id}` }
          const card = await this.resolveVideo(link).catch(() => {
            this.signal?.throwIfAborted()
            return this.enrichCardAuthor(videoCard(link, { mid: uid, ...row }), true)
          })
          if (chargingVideo(row)) card.isCharging = true
          card.duration ??= videoDuration(row)
          feed.events.push({ key: `video:${id}`, cursor: id, card, kind: 'video', videoBvid: text(row.bvid), videoDuration: card.duration })
        }
      }
      const count = num(object(data.page).count)
      const exhausted = count === undefined ? videos.length < videoPageSize : page * videoPageSize >= count
      if (previous === undefined || crossed || exhausted) {
        feed.cursors.video = newest
        feed.cursors.videoTime = String(newestTime)
        feed.cursors.videoIds = [...newestIds].join(',')
        return
      }
      if (!videos.length) invalid()
    }
    throw new BiliApiError(-1, 'Bilibili archive page limit reached before cursor')
  }

  private async articleFeed(uid: string, cursors: Params, feed: SubscriptionFeed) {
    const data = await this.get('/x/space/article', { mid: uid, pn: '1', ps: '12', sort: 'publish_time' }, api, true)
    const articles = requiredRows(data.articles)
    const previous = cursors.article, since = num(cursors.articleTime)
    const previousId = BigInt(identifier(previous ?? '0'))
    const knownIds = new Set((cursors.articleIds ?? previous ?? '').split(',').filter(Boolean))
    const newestIds = new Set(knownIds)
    let newest = previousId, newestTime = since ?? 0
    const seen = new Set<string>()
    for (const row of articles) {
      const id = identifier(row.id ?? row.cvid), value = BigInt(id)
      const time = [row.publish_time, row.ctime, row.ptime].map(num).find(value => value !== undefined && value > 0) ?? 0
      if (seen.has(id)) continue
      seen.add(id)
      if (previous !== undefined && (since === undefined || !time ? value > previousId
        : time > since || time === since && !knownIds.has(id))) {
        const link: CardLink = { type: 'article', id, url: `https://www.bilibili.com/read/cv${id}` }
        const card = await this.resolveArticle(link).catch(() => {
          this.signal?.throwIfAborted()
          return this.enrichCardAuthor(articleCard(link, { mid: uid, ...row }), true)
        })
        feed.events.push({ key: `article:cv${id}`, cursor: id, card, kind: 'article' })
      }
      if (value > newest) newest = value
      if (!time || time < newestTime) continue
      if (time > newestTime) { newestIds.clear(); newestTime = time }
      newestIds.add(id)
    }
    feed.cursors.article = String(newest)
    if (newestTime) {
      feed.cursors.articleTime = String(newestTime)
      feed.cursors.articleIds = [...newestIds].sort().join(',')
    }
  }

  private async liveFeed(uid: string, cursors: Params, feed: SubscriptionFeed) {
    const profile = await this.profile(uid)
    const room = profile.live_room === null ? { liveStatus: 0 } : profile.live_room === undefined
      ? await this.get('/room/v1/Room/getRoomInfoOld', { mid: uid }, live) : requiredObject(profile.live_room)
    const status = num(room.liveStatus ?? room.live_status)
    if (status !== 0 && status !== 1) return
    const online = status === 1
    const roomId = online ? identifier(room.roomid ?? room.room_id) : ''
    let details = room, start = startTime(room)
    if (online && !start) {
      details = await this.get('/room/v1/Room/get_info', { room_id: roomId }, live)
      if (num(details.live_status) !== 1) return
      start = startTime(details)
    }
    const session = online ? `${roomId}:${start ?? ''}` : ''
    const [priorRoom, priorStart] = (cursors.liveSession ?? '').split(':')
    const changed = online && (cursors.live !== '1' || !!priorRoom && priorRoom !== roomId || !!priorStart && !!start && priorStart !== String(start))
    const generation = BigInt(identifier(cursors.liveGeneration ?? '0')) + (changed ? 1n : 0n)
    feed.cursors.live = online ? '1' : '0'
    feed.cursors.liveSession = online && !start && priorStart && priorRoom === roomId ? cursors.liveSession : session
    feed.cursors.liveGeneration = String(generation)
    if (changed && cursors.live !== undefined) {
      const link: CardLink = { type: 'live', id: roomId, url: `https://live.bilibili.com/${roomId}` }
      const card = await this.resolveLive(link).catch(() => {
        this.signal?.throwIfAborted()
        return this.enrichCardAuthor(liveCard(link, details, { mid: uid, ...profile }), true)
      })
      card.publishedAt = start ?? card.publishedAt ?? Math.floor(Date.now() / 1000)
      card.liveStatus ??= 1
      feed.events.push({ key: `live:${uid}:${session}:${generation}`, cursor: String(generation), card, kind: 'live' })
    }
  }

  async userFeed(uid: string, cursors: Params): Promise<SubscriptionFeed & { riskCode?: number }> {
    const feed: SubscriptionFeed & { riskCode?: number } = { events: [], cursors: { ...cursors } }
    const hasSession = /(?:^|;\s*)SESSDATA=[^;\s]+/i.test((await this.credentials.get()).cookie ?? '')
    const isRisk = (error: unknown): error is BiliApiError => riskControl(error) || error instanceof BiliApiError && error.code === -429
    const failures: unknown[] = []
    let loggedIn: boolean | undefined
    const collect = async (load: (part: SubscriptionFeed) => Promise<void>, optional = false): Promise<boolean> => {
      const part: SubscriptionFeed = { events: [], cursors: {} }
      try { await load(part) }
      catch (error) {
        this.signal?.throwIfAborted()
        if (!optional) {
          // Keep anonymous fallback behavior for the existing feeds. A configured cookie can have expired.
          loggedIn ??= hasSession && await this.isLoggedIn().catch(() => false)
          this.signal?.throwIfAborted()
          if (!loggedIn && (hasSession || !isRisk(error))) throw error
        }
        failures.push(error)
        if (isRisk(error)) feed.riskCode ??= error.code
        return false
      }
      feed.events.push(...part.events)
      Object.assign(feed.cursors, part.cursors)
      return true
    }
    const videosAvailable = await collect(part => this.videoFeed(uid, cursors, part))
    const articlesAvailable = await collect(part => this.articleFeed(uid, cursors, part), true)
    await collect(part => this.dynamicFeed(uid, cursors.dynamic, part, !videosAvailable, !articlesAvailable))
    await collect(part => this.liveFeed(uid, cursors, part))
    if (failures.length === 4) throw failures.find(isRisk) ?? failures[0]
    feed.events.sort(compareEvents)
    return feed
  }

  async bangumiFeed(seasonId: string, cursors: Params): Promise<SubscriptionFeed> {
    const season = await this.season({ season_id: seasonId }), now = Date.now() / 1000
    const seen = new Set((cursors.episodes ?? '').split(',').filter(Boolean)), events: SubscriptionEvent[] = []
    for (const episode of requiredRows(season.episodes)) {
      if (!published(episode, now)) continue
      const id = identifier(episode.id ?? episode.ep_id)
      if (seen.has(id)) continue
      seen.add(id)
      if (cursors.episodes !== undefined) {
        const card = seasonCard({ type: 'ep', id, url: `https://www.bilibili.com/bangumi/play/ep${id}` }, season, episode, false)
        events.push({ key: `ep:${id}`, cursor: id, card })
      }
    }
    return { events: events.sort(compareEvents), cursors: { ...cursors, episodes: [...seen].join(',') } }
  }
}

function compareEvents(a: SubscriptionEvent, b: SubscriptionEvent): number {
  return (a.card.publishedAt ?? 0) - (b.card.publishedAt ?? 0) || a.key.localeCompare(b.key, 'en', { numeric: true })
}
