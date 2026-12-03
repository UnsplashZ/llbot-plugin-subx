import type { CardData, CardImage, HttpClient, HttpOptions, HttpResult, LinkDescriptor, SubscriptionEvent, SubscriptionFeed } from '../../types.js'
import type { CredentialStore } from './credentials.js'
import { LruCache } from '../cache.js'
import { WbiClient } from './wbi.js'

type Row = Record<string, unknown>
type Params = Record<string, string>
type CardLink = Pick<CardData, 'type' | 'id' | 'url'>
const api = 'api.bilibili.com'
const live = 'api.live.bilibili.com'
const www = 'www.bilibili.com'
const topicHost = 'app.bilibili.com'
const credentialHosts = new Set([api, live, www, topicHost])
const pageLimit = 20
const videoPageSize = 30

export class BiliApiError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
    this.name = 'BiliApiError'
  }
}

function invalid(): never { throw new BiliApiError(-1, 'Invalid Bilibili response') }
function object(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}
function requiredObject(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Row
}
function rows(value: unknown): Row[] { return Array.isArray(value) ? value.map(requiredObject) : [] }
function requiredRows(value: unknown): Row[] { return Array.isArray(value) ? value.map(requiredObject) : invalid() }
function text(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string' && v.trim().length > 0)
}
function num(v: unknown): number | undefined {
  if (typeof v !== 'number' && !(typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v))) return undefined
  return Number.isFinite(Number(v)) ? Number(v) : undefined
}
function identifier(v: unknown): string {
  if (typeof v === 'string' && /^\d+$/.test(v)) return v
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v)
  return invalid()
}
function url(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  if (v.startsWith('//')) return 'https:' + v
  if (/^https?:\/\//i.test(v)) return v
}
function image(v: unknown, size?: unknown): CardImage | undefined {
  const row = object(v), dimensions = size ? object(size) : row
  const src = url(typeof v === 'string' ? v : row.url ?? row.src ?? row.img_src)
  if (src) return { url: src, width: num(dimensions.width ?? dimensions.img_width), height: num(dimensions.height ?? dimensions.img_height) }
}
function images(v: unknown): CardImage[] {
  return Array.isArray(v) ? v.map(pic => image(pic)).filter((pic): pic is CardImage => !!pic) : []
}
function gallery(pics: CardImage[]): Pick<CardData, 'images' | 'media'> {
  return { images: pics, media: pics.map(pic => ({ type: 'image', url: pic.url })) }
}
function author(value: unknown): CardData['author'] {
  const row = object(value), name = text(row.name, row.uname, row.author_name, row.nickname)
  const uid = text(row.mid, row.uid) ?? num(row.mid ?? row.uid)?.toString()
  const verify = object(row.official_verify ?? row.officialVerify ?? row.official)
  const type = num(verify.type)
  const decoration = object(row.decorate ?? row.decorate_card ?? row.decorateCard), fan = object(decoration.fan)
  const vip = object(row.vip), vipLabel = object(vip.label)
  return name ? {
    uid: uid && /^[1-9]\d*$/.test(uid) ? uid : undefined,
    name, avatar: url(row.face ?? row.avatar), verified: type === undefined ? undefined : type >= 0, label: text(verify.title, verify.desc),
    verifyType: type === 0 || type === 1 ? type : undefined,
    level: num(row.level ?? object(row.level_info).current_level),
    pendant: url(typeof row.pendant === 'string' ? row.pendant : object(row.pendant).image),
    decorationCard: url(decoration.card_url ?? decoration.image), fanNumber: text(fan.num_str), fanColor: text(fan.color),
    vipLabel: text(vipLabel.text) ?? (num(vip.status) === 1 ? '大会员' : undefined),
  } : undefined
}
function stats(values: Row): CardData['stats'] {
  return Object.entries(values).flatMap(([label, value]) => typeof value === 'number' || typeof value === 'string' ? [{ label, value }] : [])
}
function items(value: unknown): CardData['items'] {
  return rows(value).flatMap(row => {
    const id = row.bvid ?? row.id ?? row.aid ?? row.ep_id
    const title = text(row.long_title, row.title, row.name)
    return id != null && title ? [{ id: String(id), title, description: text(row.intro, row.desc) }] : []
  })
}
function plain(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  return text(v.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim())
}
function rich(v: unknown): string | undefined {
  const row = object(v)
  return text(row.text, rows(row.rich_text_nodes).map(node => text(node.text, node.orig_text)).join(''))
}
function videoCard(link: CardLink, row: Row): CardData {
  const counts = object(row.stat)
  const length = text(row.length, row.duration_text)
  const duration = num(row.duration) ?? (length && /^\d+(?::\d+)+$/.test(length) ? length.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0) : undefined)
  return { ...link, title: text(row.title) ?? invalid(), description: text(row.desc, row.description),
    cover: image(row.pic ?? row.cover, row.dimension), author: author(row.owner ?? { name: row.author }), duration,
    publishedAt: num(row.pubdate ?? row.created), stats: stats({ 播放: counts.view ?? row.play, 弹幕: counts.danmaku ?? row.video_review, 点赞: counts.like, 收藏: counts.favorite, 评论: counts.reply ?? row.comment }) }
}
function dynamicCard(link: CardLink, row: Row): CardData {
  const modules = requiredObject(row.modules), owner = object(modules.module_author), body = object(modules.module_dynamic)
  const major = object(body.major), opus = object(major.opus), archive = object(major.archive), article = object(major.article)
  const common = object(major.common ?? major.pgc ?? major.music ?? major.live)
  const description = text(rich(body.desc), rich(opus.summary), archive.desc, article.desc, common.desc, common.desc1)
  const rawPics = opus.pics ?? object(major.draw).items ?? article.covers
  const pics: CardImage[] = []
  const media: NonNullable<CardData['media']> = []
  for (const raw of Array.isArray(rawPics) ? rawPics : []) {
    const pic = image(raw)
    if (!pic) continue
    pics.push(pic)
    const motion = url(object(raw).live_url ?? object(raw).liveUrl)
    media.push(motion ? { type: 'live_photo', url: motion, poster: pic.url } : { type: 'image', url: pic.url })
  }
  const clip = url(archive.play_url ?? archive.video_url)
  if (clip) media.push({ type: 'video', url: clip, poster: url(archive.cover) })
  const counts = object(modules.module_stat)
  const result: CardData = { ...link, title: text(opus.title, archive.title, article.title, common.title) ?? '',
    description, cover: image(archive.cover ?? common.cover) ?? pics[0], images: pics, media, author: author(owner), publishedAt: num(owner.pub_ts),
    stats: stats({ 点赞: object(counts.like).count, 评论: object(counts.comment).count, 转发: object(counts.forward).count }) }
  const original = object(row.orig)
  if (original.modules) {
    const id = identifier(original.id_str ?? original.id)
    result.original = dynamicCard({ type: 'dynamic', id, url: `https://t.bilibili.com/${id}` }, original)
  }
  return result
}
function liveCard(link: CardLink, room: Row, owner: Row): CardData {
  return { ...link, title: text(room.title) ?? '直播间', description: plain(room.description) ?? text(room.area_name),
    author: author(owner), cover: image(text(room.user_cover, room.cover, room.keyframe, room.background)), liveStatus: num(room.live_status ?? room.liveStatus),
    stats: stats({ 人气: room.online, 分区: [text(room.parent_area_name), text(room.area_name)].filter(Boolean).join(' · ') || undefined }), publishedAt: startTime(room) }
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
  return { ...link, seasonId, title: part ? `${seriesTitle} · ${part}` : seriesTitle, description: text(season.evaluate, season.subtitle),
    cover: image(episode?.cover ?? season.cover, episode?.dimension), author: author(season.up_info), publishedAt: num(episode?.pub_time),
    duration: num(episode?.duration) === undefined ? undefined : Number(episode?.duration) / 1000, items: includeItems ? items(season.episodes) : undefined,
    statusText: [text(publish.release_date_show), num(publish.is_finish) === 1 ? '已完结' : '连载中', text(latest.desc)].filter(Boolean).join(' · '),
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

export class BiliClient {
  private readonly wbi: WbiClient
  private readonly authorCache = new LruCache<NonNullable<CardData['author']>>(256, 10 * 60 * 1000)
  private fingerprint?: { cookie: string; expires: number }
  private fingerprintPending?: Promise<string>
  constructor(private readonly http: HttpClient, private readonly credentials: Pick<CredentialStore, 'get'>, private readonly signal?: AbortSignal) {
    const wbiHttp: HttpClient = {
      request: (address, options) => http.request(address, options),
      text: (address, options) => http.text(address, options),
      json: async <T>(address: string, options?: HttpOptions) => await this.envelope(new URL(address), true, options?.headers?.Cookie) as T,
    }
    this.wbi = new WbiClient(wbiHttp, () => this.effectiveCookie(), signal)
  }

  private async effectiveCookie(cookie?: string | null): Promise<string> {
    const original = cookie ?? (await this.credentials.get()).cookie ?? ''
    if (/(?:^|;\s*)buvid3=/.test(original)) return original
    if (!this.fingerprint || this.fingerprint.expires <= Date.now()) {
      const generated = await (this.fingerprintPending ??= this.loadFingerprint().finally(() => { this.fingerprintPending = undefined }))
      return [original, generated].filter(Boolean).join('; ')
    }
    return [original, this.fingerprint.cookie].filter(Boolean).join('; ')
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

  async isLoggedIn(): Promise<boolean> {
    const response = await this.envelope(new URL(`https://${api}/x/web-interface/nav`), true, await this.effectiveCookie())
    return object(response.data).isLogin === true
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
    const envelope = await this.envelope(new URL(`https://${host}${path}?${query}`), false, await this.effectiveCookie())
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
    try {
      const data = await this.get('/x/web-interface/card', { mid: uid, photo: 'false' })
      const enriched = author(requiredObject(data.card))
      if (enriched) this.authorCache.set(uid, enriched)
      return enriched
    } catch {
      return undefined
    }
  }

  private async enrichCardAuthor(card: CardData): Promise<CardData> {
    const current = card.author
    if (!current?.uid || (current.level !== undefined && current.verifyType !== undefined && current.pendant !== undefined)) return card
    const enriched = await this.enrichAuthor(current.uid)
    if (enriched) {
      card.author = { ...current,
        level: current.level ?? enriched.level, verifyType: current.verifyType ?? enriched.verifyType,
        verified: current.verified ?? enriched.verified, label: current.label ?? enriched.label,
        pendant: current.pendant ?? enriched.pendant, vipLabel: current.vipLabel ?? enriched.vipLabel,
      }
    }
    return card
  }

  async resolve(link: LinkDescriptor): Promise<CardData> {
    const { type, id, meta } = link
    const base = { type, id, url: link.url }
    switch (type) {
      case 'video': {
        const params: Params = /^BV/i.test(id) ? { bvid: id } : { aid: identifier(id.replace(/^av/i, '')) }
        return this.enrichCardAuthor(videoCard({ ...base, type }, await this.get('/x/web-interface/view', params)))
      }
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
      case 'dynamic': case 'opus': {
        const data = await this.get('/x/polymer/web-dynamic/v1/detail', { id, features: 'itemOpusStyle' })
        return this.enrichCardAuthor(dynamicCard({ ...base, type }, requiredObject(data.item)))
      }
      case 'article': {
        const data = await this.get('/x/article/viewinfo', { id: id.replace(/^cv/, '') })
        const pics = images(data.image_urls), counts = object(data.stats)
        let description = text(data.summary) ?? plain(data.content)
        if (!description) {
          const address = new URL(`https://${www}/read/cv${identifier(id.replace(/^cv/, ''))}`)
          const html = (await this.request(address, await this.effectiveCookie(), true)).body.toString('utf8')
          const holder = html.match(/<(div|article)\b[^>]*(?:id="read-article-holder"|class="[^"\n]*(?:article-holder|opus-module-content)[^"\n]*")[^>]*>([\s\S]*?)<\/\1>/i)
          description = plain(holder?.[2]?.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<\/p>/gi, '\n'))?.slice(0, 2500)
        }
        return this.enrichCardAuthor({ ...base, type, title: text(data.title) ?? invalid(), description,
          author: author(typeof data.author === 'object' ? data.author : { mid: data.mid, uid: data.uid, name: text(data.author_name, data.author, data.uname), face: data.author_face }), publishedAt: num(data.publish_time),
          cover: image(text(data.banner_url, data.origin_image_url)) ?? pics[0], ...gallery(pics), stats: stats({ 阅读: counts.view ?? data.view, 点赞: counts.like ?? data.like, 收藏: counts.favorite ?? data.favorite }) })
      }
      case 'live': {
        const room = await this.get('/room/v1/Room/get_info', { room_id: id }, live)
        const owner = await this.get('/live_user/v1/Master/info', { uid: identifier(room.uid) }, live)
        return liveCard({ ...base, type }, room, requiredObject(owner.info))
      }
      case 'user': {
        const profile = await this.profile(id)
        const relation = 'follower' in profile ? profile : await this.get('/x/relation/stat', { vmid: id })
        return { ...base, type, title: text(profile.name) ?? invalid(), author: author(profile), description: text(profile.sign),
          cover: image(profile.top_photo), stats: stats({ 粉丝: relation.follower, 关注: relation.following, 获赞: profile.likes }), liveStatus: num(object(profile.live_room).liveStatus) }
      }
      case 'favorite_list': {
        const data = await this.get('/x/v3/fav/resource/list', { media_id: id, pn: '1', ps: '20', platform: 'web' })
        const info = requiredObject(data.info), first = rows(data.medias)[0]
        return { ...base, type, title: text(info.title) ?? invalid(), description: text(info.intro), author: author(info.upper),
          cover: image(text(info.cover, first?.cover)), items: items(data.medias), stats: stats({ 内容: info.media_count, 收藏: object(info.cnt_info).collect }) }
      }
      case 'audio': case 'audio_list': {
        const list = type === 'audio_list', sid = id.replace(/^a[um]/i, '')
        const root = '/audio/music-service-c/web', row = await this.get(`${root}/${list ? 'menu' : 'song'}/info`, { sid }, www)
        const songs = list ? await this.get(`${root}/song/of-menu`, { sid, pn: '1', ps: '20' }, www) : undefined
        const counts = object(row.statistic)
        return { ...base, type, title: text(row.title) ?? invalid(), description: text(row.intro), author: author({ name: text(row.author, row.uname), face: row.face }),
          duration: num(row.duration), cover: image(row.cover), publishedAt: num(row.passtime ?? row.ctime), items: items(songs?.data ?? songs?.list),
          stats: stats({ 播放: counts.play, 收藏: counts.collect, 评论: counts.comment, 曲目: songs?.totalSize ?? row.song_num ?? row.song_count }) }
      }
      case 'topic': {
        const data = await this.get('/x/topic/web/details/top', { topic_id: id }, topicHost)
        const topic = object(data.topic_item ?? data), counts = object(topic.count ?? topic)
        return { ...base, type, title: text(topic.name, topic.topic_name) ?? invalid(), description: text(topic.description, topic.desc),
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
        return { ...base, type, title: text(info.name, info.title) ?? invalid(), description: text(info.description, info.intro), cover: image(text(info.cover, first?.pic)),
          author: author(info.upper ?? { name: first?.author }), items: items(archives.archives), stats: stats({ 视频: info.total ?? object(archives.page).total }) }
      }
      case 'article_list': {
        const data = await this.get('/x/article/list/web/articles', { id: id.replace(/^rl/, '') }), info = requiredObject(data.list)
        return { ...base, type, title: text(info.name, info.title) ?? invalid(), description: text(info.summary, info.intro), cover: image(info.image_url),
          author: author(data.author), items: items(data.articles), stats: stats({ 专栏: info.articles_count ?? rows(data.articles).length, 阅读: info.read }) }
      }
      case 'note': {
        const data = await this.get('/x/note/publish/info', { cvid: id.replace(/^cv/, '') })
        let content = data.content
        if (typeof content === 'string' && content.trimStart().startsWith('[')) {
          try { content = JSON.parse(content) } catch { invalid() }
        }
        const blocks = rows(content), pics = images(blocks.map(block => object(block.insert).imageUpload))
        return { ...base, type, title: text(data.title) ?? `笔记 cv${id}`, description: text(data.summary, blocks.map(block => text(block.insert)).join('').trim(), plain(content)),
          cover: pics[0] ?? image(data.banner_url), ...gallery(pics), author: author(data.author ?? data), stats: stats({ 图片: pics.length }) }
      }
      case 'cheese_video': {
        const season = meta.seasonId ?? (/^ss/.test(id) ? id.slice(2) : undefined)
        const ep = meta.epId ?? id.replace(/^ep/, '')
        const data = await this.get('/pugv/view/web/season', season ? { season_id: season } : { ep_id: ep })
        const episode = season ? undefined : rows(data.episodes).find(item => String(item.id) === ep)
        return { ...base, type, title: text(episode?.title, data.title) ?? invalid(), description: text(data.subtitle, data.desc), cover: image(text(episode?.cover, data.cover)),
          seasonId: identifier(data.season_id ?? season), author: author(data.up_info), items: items(data.episodes), stats: stats({ 课时: data.ep_count ?? rows(data.episodes).length, 播放: object(data.stat).play }) }
      }
      default: throw new BiliApiError(-1, 'Unsupported Bilibili link type')
    }
  }

  private async dynamicFeed(uid: string, old: string | undefined, feed: SubscriptionFeed, includeVideos: boolean) {
    const previous = BigInt(identifier(old ?? '0'))
    let newest = previous, offset = ''
    const offsets = new Set<string>(), seen = new Set<string>()
    for (let page = 1; page <= pageLimit; page++) {
      const data = await this.get('/x/polymer/web-dynamic/v1/feed/space', { host_mid: uid, offset, features: 'itemOpusStyle', timezone_offset: '-480' }, api, true)
      let crossed = false
      for (const item of requiredRows(data.items)) {
        const id = identifier(item.id_str ?? item.id), value = BigInt(id)
        const tag = object(object(item.modules).module_tag)
        const pinned = tag.text === '置顶' || item.is_top === true || item.is_top === 1
        if (!pinned && value <= previous) crossed = true
        if (value > newest) newest = value
        if (old === undefined || value <= previous || seen.has(id)) continue
        seen.add(id)
        if (item.type === 'DYNAMIC_TYPE_AV' && !includeVideos) continue
        const archive = object(object(object(object(item.modules).module_dynamic).major).archive)
        const videoId = text(archive.bvid) ?? (archive.aid === undefined ? undefined : `av${identifier(archive.aid)}`)
        const key = item.type === 'DYNAMIC_TYPE_AV' && videoId ? `video:${videoId}` : `dynamic:${id}`
        feed.events.push({ key, cursor: id, card: dynamicCard({ type: 'dynamic', id, url: `https://t.bilibili.com/${id}` }, item) })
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
          feed.events.push({ key: `video:${id}`, cursor: id, card: videoCard({ type: 'video', id, url: `https://www.bilibili.com/video/${id}` }, row) })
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

  private async liveFeed(uid: string, cursors: Params, feed: SubscriptionFeed) {
    const profile = await this.profile(uid)
    const room = profile.live_room === null ? { liveStatus: 0 } : profile.live_room === undefined
      ? await this.get('/room/v1/Room/getRoomInfoOld', { mid: uid }, live) : requiredObject(profile.live_room)
    const status = num(room.liveStatus ?? room.live_status) ?? invalid()
    const online = status === 1
    const roomId = online ? identifier(room.roomid ?? room.room_id) : ''
    let details = room, start = startTime(room)
    if (online && !start) {
      details = await this.get('/room/v1/Room/get_info', { room_id: roomId }, live)
      if (num(details.live_status) !== 1) throw new BiliApiError(-1, 'Inconsistent Bilibili live status')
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
      const card = liveCard({ type: 'live', id: roomId, url: `https://live.bilibili.com/${roomId}` }, details, profile)
      card.publishedAt = start ?? Math.floor(Date.now() / 1000)
      feed.events.push({ key: `live:${uid}:${session}:${generation}`, cursor: String(generation), card })
    }
  }

  async userFeed(uid: string, cursors: Params): Promise<SubscriptionFeed> {
    const feed: SubscriptionFeed = { events: [], cursors: { ...cursors } }
    const anonymous = !/(?:^|;\s*)SESSDATA=[^;\s]+/i.test((await this.credentials.get()).cookie ?? '')
    const failures: BiliApiError[] = []
    const collect = async (load: (part: SubscriptionFeed) => Promise<void>): Promise<boolean> => {
      const part: SubscriptionFeed = { events: [], cursors: {} }
      try { await load(part) }
      catch (error) {
        if (!anonymous || !riskControl(error)) throw error
        failures.push(error)
        return false
      }
      feed.events.push(...part.events)
      Object.assign(feed.cursors, part.cursors)
      return true
    }
    const videosAvailable = await collect(part => this.videoFeed(uid, cursors, part))
    await collect(part => this.dynamicFeed(uid, cursors.dynamic, part, !videosAvailable))
    await collect(part => this.liveFeed(uid, cursors, part))
    if (failures.length === 3) throw failures[0]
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
