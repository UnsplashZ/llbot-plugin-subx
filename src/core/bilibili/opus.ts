import type { CardData, CardEmbeddedResource, CardImage, CardRichNode, CardVote } from '../../types.js'

export type Row = Record<string, unknown>

export function object(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}
export function text(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string' && v.trim().length > 0)
}
export function num(v: unknown): number | undefined {
  if (typeof v !== 'number' && !(typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v))) return undefined
  return Number.isFinite(Number(v)) ? Number(v) : undefined
}
export function url(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  if (v.startsWith('//')) return 'https:' + v
  if (/^https?:\/\//i.test(v)) return v
}
export function image(v: unknown, size?: unknown): CardImage | undefined {
  const row = object(v), dimensions = size ? object(size) : row
  const src = url(typeof v === 'string' ? v : row.url ?? row.src ?? row.img_src)
  if (src) return { url: src, width: num(dimensions.width ?? dimensions.img_width), height: num(dimensions.height ?? dimensions.img_height) }
}
export function images(v: unknown): CardImage[] {
  return Array.isArray(v) ? v.map(pic => image(pic)).filter((pic): pic is CardImage => !!pic) : []
}
export function gallery(pics: CardImage[]): Pick<CardData, 'images' | 'media'> {
  return { images: pics, media: pics.map(pic => ({ type: 'image', url: pic.url })) }
}
export function stats(values: Row): NonNullable<CardData['stats']> {
  return Object.entries(values).flatMap(([label, value]) => typeof value === 'number' || typeof value === 'string' ? [{ label, value }] : [])
}

export function numericId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value)) return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
}

function records(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(object) : []
}

function jump(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\/(?![\/\\])/.test(value)) return `https://www.bilibili.com${value}`
  return url(value)
}

const richTypes: ReadonlyMap<string, CardRichNode['type']> = new Map([
  ['TEXT', 'text'], ['EMOJI', 'emoji'], ['TOPIC', 'topic'], ['AT', 'at'], ['LINK', 'link'],
  ['WEB', 'link'], ['URL', 'link'], ['BV', 'bv'], ['VOTE', 'vote'], ['LOTTERY', 'lottery'], ['GOODS', 'goods'],
])

function richNode(node: Row): CardRichNode[] {
  const emoji = object(node.emoji)
  const label = typeof node.text === 'string' && node.text.length ? node.text : node.orig_text ?? emoji.text
  if (typeof label !== 'string' || !label.length) return []
  const rawType = text(node.type)?.toUpperCase().replace(/^RICH_TEXT_NODE_TYPE_/, '') ?? 'TEXT'
  const type = richTypes.get(rawType) ?? 'text'
  const nodeUrl = jump(text(node.jump_url, node.url))
  return [{ type, text: label, ...(nodeUrl && { url: nodeUrl }), ...(type === 'emoji' && { emojiUrl: url(emoji.icon_url) }) }]
}

function content(value: unknown): { description?: string; richText: CardRichNode[] } {
  const row = object(value), richText = records(row.rich_text_nodes).flatMap(richNode)
  return { description: text(row.text, richText.map(node => node.text).join('')), richText }
}

export function needsOpusDetail(description?: string, ...metadata: Row[]): boolean {
  return !description || /(?:\.{2,}|…|查看全文|展开全文)(?:\s*[）)]|\s*)$/.test(description.trim())
    || (description.match(/\[图片\]/g)?.length ?? 0) >= 2
    || metadata.some(row => [row.is_truncated, row.truncated, row.is_folded].some(flag => flag === true || num(flag) === 1))
}

export function stripPicturePlaceholders(description: string): string {
  return description.replace(/\s*\[图片\]\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function articleReference(row: Row): { isArticle: boolean; id?: string } {
  const basic = object(row.basic), major = object(object(object(row.modules).module_dynamic).major)
  const opus = object(major.opus), article = object(major.article)
  const jumps = [row.jump_url, basic.jump_url, opus.jump_url, article.jump_url]
  const cv = jumps.map(value => text(value)?.match(/\/read\/cv(\d+)(?=$|[/?#])/i)?.[1]).find(Boolean)
  const isArticle = !!cv || row.type === 'DYNAMIC_TYPE_ARTICLE' || major.type === 'MAJOR_TYPE_ARTICLE'
    || num(basic.comment_type) === 12 || (basic.article_type != null && !['', '0', 'false'].includes(String(basic.article_type)))
  const id = [article.id, row.cvid, basic.cvid, basic.article_id, basic.rid_str, basic.comment_id_str, basic.rid, basic.comment_id]
    .map(value => numericId(value) ?? text(value)?.match(/^cv(\d+)$/i)?.[1]).find(value => value && value !== '0')
  return { isArticle, id: cv ?? (isArticle ? id : undefined) }
}

const resourceKinds: Readonly<Record<string, CardEmbeddedResource['kind']>> = {
  archive: 'video', ugc_season: 'video', pgc: 'bangumi', live: 'live', live_rcmd: 'live', article: 'article',
  common: 'common', courses: 'generic', course: 'generic', medialist: 'generic', music: 'generic',
  audio: 'generic', playlist: 'generic', cheese: 'generic', note: 'generic', topic: 'generic',
}

function resource(kind: CardEmbeddedResource['kind'], row: Row): CardEmbeddedResource[] {
  const title = text(row.title, row.name, row.room_title, row.head_text)
  const cover = url(text(row.cover, row.cover_url, row.pic, row.image, row.keyframe)) ?? images(row.covers)[0]?.url
  const bvid = text(row.bvid), roomId = numericId(row.room_id), epid = numericId(row.epid ?? row.ep_id)
  const articleId = kind === 'article' ? numericId(row.id ?? row.cvid) : undefined
  const address = jump(text(row.jump_url, row.url, row.link, row.uri))
    ?? (bvid ? `https://www.bilibili.com/video/${bvid}` : undefined)
    ?? (kind === 'live' && roomId ? `https://live.bilibili.com/${roomId}` : undefined)
    ?? (kind === 'bangumi' && epid ? `https://www.bilibili.com/bangumi/play/ep${epid}` : undefined)
    ?? (articleId ? `https://www.bilibili.com/read/cv${articleId}` : undefined)
  if (!title && !cover && !address) return []
  const counts = object(row.stat ?? row.stats), watched = object(row.watched_show)
  const cardStats = Array.isArray(row.stats)
    ? records(row.stats).flatMap(entry => typeof entry.label === 'string' ? stats({ [entry.label]: entry.value }) : [])
    : stats({ 播放: counts.play ?? counts.view, 弹幕: counts.danmaku, 评论: counts.comment, 收藏: counts.favorite ?? counts.collect,
      粉丝: counts.fans, 人气: text(watched.text_large) ?? watched.num ?? row.online })
  return [{ kind, title: title ?? '', cover, url: address, subtitle: text(row.subtitle, row.sub_title, row.desc1, row.area_name_v2, row.area_name),
    desc: text(row.desc, row.description, row.desc2, row.desc_second, row.summary), badge: text(row.badge_text, row.head_text, row.badge, object(row.badge).text),
    stats: cardStats.length ? cardStats : undefined }]
}

function liveResource(row: Row): Row {
  let content = object(row.content)
  if (typeof row.content === 'string') {
    try { content = object(JSON.parse(row.content)) } catch { return row }
  }
  return { ...row, ...content, ...object(content.live_play_info) }
}

function linkCard(row: Row): CardEmbeddedResource[] {
  const card = object(row.card ?? row), type = text(row.card_type, card.card_type, card.type)
  switch (type) {
    case 'LINK_CARD_TYPE_UGC': return resource('link_card', object(card.ugc ?? card))
    case 'LINK_CARD_TYPE_COMMON': return resource('link_card', object(card.common ?? card))
    case 'LINK_CARD_TYPE_EVA3_VOTE': return []
    default: return resource('link_card', card)
  }
}

function embedded(row: Row): CardEmbeddedResource[] {
  return [
    ...Object.entries(resourceKinds).flatMap(([key, kind]) => {
      const value = row[key]
      const entries = Array.isArray(value) ? records(value) : [object(value)]
      return entries.flatMap(entry => resource(kind, key === 'live_rcmd' ? liveResource(entry) : entry))
    }),
    ...records(row.opus_link_cards).flatMap(linkCard),
  ]
}

function resourceKey(address?: string): string | undefined {
  if (!address) return undefined
  const parsed = URL.parse(address)
  if (parsed?.hostname.endsWith('.bilibili.com')) return `${parsed.hostname}${parsed.pathname.replace(/\/$/, '')}`
  return address
}

export function mergeEmbedded(...groups: CardEmbeddedResource[][]): CardEmbeddedResource[] {
  const cards: CardEmbeddedResource[] = []
  for (const card of groups.flat()) {
    const key = resourceKey(card.url)
    const index = cards.findIndex(existing => {
      const prior = resourceKey(existing.url)
      if (key && prior) return key === prior
      return !!card.title && existing.title === card.title
        && (!existing.cover || !card.cover || existing.cover === card.cover)
        && (existing.kind === card.kind || existing.kind === 'common' || card.kind === 'common')
    })
    if (index === -1) cards.push(card)
    else {
      const existing = cards[index]
      cards[index] = { ...existing, title: existing.title || card.title, url: existing.url ?? card.url, cover: existing.cover ?? card.cover,
        subtitle: existing.subtitle ?? card.subtitle, desc: existing.desc ?? card.desc, badge: existing.badge ?? card.badge, stats: existing.stats ?? card.stats }
    }
  }
  return cards
}

export function voteCard(value: unknown, fallback?: CardVote): CardVote | undefined {
  const row = object(value), data = object(row.data), info = object(row.info ?? data.info)
  const vote = object(row.vote ?? data.vote)
  const layers = [info, vote, data, row]
  const pick = (...keys: string[]) => layers.flatMap(layer => keys.map(key => layer[key]))
  const voteId = pick('vote_id', 'voteId', 'rid', 'id').map(numericId).find(id => id && id !== '0') ?? fallback?.voteId
  const title = text(...pick('title')) ?? fallback?.title
  const desc = text(...pick('desc', 'description')) ?? fallback?.desc
  const fields = pick('options', 'choices', 'items').find((entry): entry is unknown[] => Array.isArray(entry) && entry.length > 0)
  const options = fields?.flatMap(entry => {
    const item = object(entry), label = text(entry, item.desc, item.name, item.text)
    const picture = image(item.image ?? item.img_url)?.url
    return label || picture ? [{ desc: label ?? '', count: num(item.cnt ?? item.count ?? item.votes), image: picture }] : []
  })
  const joinNum = pick('join_num', 'joinNum', 'cnt', 'participant', 'total_num').map(num).find(value => value !== undefined) ?? fallback?.joinNum
  const choiceCnt = pick('choice_cnt', 'choiceCnt', 'choice_count', 'choiceCount').map(num).find(value => value !== undefined) ?? fallback?.choiceCnt
  if (voteId || title || desc || options?.length || joinNum !== undefined || choiceCnt !== undefined) {
    return { voteId, title, desc, joinNum, choiceCnt, options: options?.length ? options : fallback?.options ?? [] }
  }
}

// Opus detail uses an array of modules and a separate paragraph format for text and attachments.
export function normalizeOpus(row: Row): Row {
  if (!Array.isArray(row.modules)) return row
  const modules: Row = {}
  const paragraphs: Row[] = []
  for (const module of records(row.modules)) {
    const key = text(module.module_type)?.toLowerCase().replace(/^module_type_/, 'module_')
    if (key) modules[key] = module[key]
    paragraphs.push(...records(object(module.module_content).paragraphs))
  }
  const nodes: Row[] = [], pics: Row[] = [], links: Row[] = []
  let vote: unknown
  for (const paragraph of paragraphs) {
    const line = records(object(paragraph.text).nodes).map(node => node.type === 'TEXT_NODE_TYPE_WORD'
      ? { text: object(node.word).words } : object(node.rich ?? node))
    if (line.length) {
      if (nodes.length) nodes.push({ text: '\n' })
      nodes.push(...line)
    }
    pics.push(...records(object(paragraph.pic).pics))
    const link = object(paragraph.link_card), card = object(link.card)
    if ((link.card_type ?? card.type) === 'LINK_CARD_TYPE_EVA3_VOTE') vote ??= card.vote ?? card.eva3_vote ?? card.vote_card ?? card
    else if (paragraph.link_card) links.push(link)
  }
  const title = object(modules.module_title), body = object(modules.module_dynamic), major = object(body.major)
  const opus = object(major.opus), additional = object(body.additional)
  // Some Opus responses expose the associated cv only in the copyright text.
  const copyright = text(object(modules.module_copyright).right_text)
  const cv = copyright?.match(/\bcv(\d+)\b/i)?.[1]
  return { ...row, cvid: row.cvid ?? cv, jump_url: row.jump_url ?? (cv ? `/read/cv${cv}` : undefined),
    modules: { ...modules, module_dynamic: { ...body,
      major: { ...major, opus: { ...opus, title: text(title.text, title.title, opus.title), summary: nodes.length ? { rich_text_nodes: nodes } : opus.summary,
        pics: pics.length ? pics : opus.pics } },
      additional: { ...additional, opus_link_cards: [...records(additional.opus_link_cards), ...links], vote: additional.vote ?? vote },
    } } }
}

export function dynamicContent(row: Row) {
  const modules = object(row.modules), author = object(modules.module_author), body = object(modules.module_dynamic)
  const major = object(body.major), additional = object(body.additional), interaction = object(modules.module_interaction)
  const opus = object(major.opus), archive = object(major.archive), article = object(major.article)
  const common = object(major.common ?? major.pgc ?? major.music ?? major.live)
  const desc = content(body.desc), summary = content(opus.summary)
  const selected = needsOpusDetail(desc.description, object(body.desc)) && !needsOpusDetail(summary.description, object(opus.summary)) ? summary : desc
  const description = text(selected.description, summary.description, archive.desc, article.desc, common.desc, common.desc1)
  const richText = selected.richText.length ? selected.richText : summary.description === description ? summary.richText : []
  const topic = object(body.topic ?? modules.module_topic), topicName = text(topic.name)
  const topicNode: CardRichNode | undefined = topicName
    ? { type: 'topic', text: `#${topicName.replace(/^#|#$/g, '')}#`, url: jump(text(topic.jump_url, topic.url)) }
    : undefined
  const pictures = [opus.pics, object(major.draw).items, article.covers].flatMap(value => Array.isArray(value) ? value : [])
  const pics: CardImage[] = [], media: NonNullable<CardData['media']> = []
  for (const raw of pictures) {
    const pic = image(raw)
    if (!pic || pics.some(existing => existing.url === pic.url)) continue
    pics.push(pic)
    const motion = url(object(raw).live_url ?? object(raw).liveUrl)
    media.push(motion ? { type: 'live_photo', url: motion, poster: pic.url } : { type: 'image', url: pic.url })
  }
  const clip = url(archive.play_url ?? archive.video_url)
  if (clip) media.push({ type: 'video', url: clip, poster: url(archive.cover) })
  const counts = object(modules.module_stat)
  return {
    title: text(opus.title, archive.title, article.title, common.title), description, richText, topicNode, author, pics, media,
    cover: image(text(archive.cover, common.cover, opus.cover, article.cover)) ?? pics[0],
    stats: stats({ 点赞: object(counts.like).count, 评论: object(counts.comment).count, 转发: object(counts.forward).count }),
    embeddedCards: mergeEmbedded(embedded(major), embedded(additional), records(opus.opus_link_cards ?? opus.link_cards).flatMap(linkCard)),
    vote: voteCard(additional.vote ?? major.vote ?? interaction.vote ?? interaction.vote_info),
    needsDetail: needsOpusDetail(desc.description, object(body.desc), body) || needsOpusDetail(description, object(opus.summary)),
    incompleteBody: needsOpusDetail(selected.description, selected === desc ? object(body.desc) : object(opus.summary), body),
    isOpus: major.type === 'MAJOR_TYPE_OPUS',
  }
}
