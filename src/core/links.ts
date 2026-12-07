import type { HttpClient, LinkDescriptor, LinkType } from '../types.js'
import { LruCache } from './cache.js'
import { isRedirectStatus, normalizeHostname, validateSafeUrl } from './http.js'

export type ProbeMode = 'smart' | 'whitelist' | 'all'

export interface LinkResolverOptions {
  probeUnknownUrls: boolean
  probeMode: ProbeMode
  timeoutMs: number
  ignoredDomains: string[]
  maxUrlsPerMessage?: number
  maxHops?: number
  maxConcurrency?: number
}

const MAX_MESSAGE_LENGTH = 10_000
const DEFAULT_MAX_URLS_PER_MESSAGE = 3
const DEFAULT_MAX_HOPS = 5
const DEFAULT_PROBE_CONCURRENCY = 3
const URL_CACHE_LIMIT = 1000
const POSITIVE_URL_TTL_MS = 30 * 60 * 1000
const NEGATIVE_URL_TTL_MS = 15 * 60 * 1000
const DOMAIN_CACHE_LIMIT = 500
const DOMAIN_TTL_MS = 6 * 60 * 60 * 1000

const BILI_SHORT_HOSTS = new Set(['b23.tv', 'bili2233.cn'])
const DOUYIN_SHORT_HOSTS = new Set(['v.douyin.com', 'jx.douyin.com'])
const XHS_SHORT_HOSTS = new Set(['xhslink.com', 'xhslink.cn'])
const KNOWN_SHORT_HOSTS = new Set([
  ...BILI_SHORT_HOSTS,
  ...DOUYIN_SHORT_HOSTS,
  ...XHS_SHORT_HOSTS,
])
const FAST_SHORT_HOSTS = new Set([
  ...KNOWN_SHORT_HOSTS,
  't.cn',
  'dwz.cn',
  'url.cn',
  'bit.ly',
  'tinyurl.com',
])

const DOUYIN_ALLOWED_HOSTS = [
  'douyin.com',
  'v.douyin.com',
  'jx.douyin.com',
  'www.douyin.com',
  'm.douyin.com',
  'iesdouyin.com',
  'www.iesdouyin.com',
  'jingxuan.douyin.com',
]
const XHS_ALLOWED_HOSTS = ['xhslink.com', 'xhslink.cn', 'xiaohongshu.com', 'www.xiaohongshu.com']

const STATIC_EXTENSION =
  /\.(?:png|jpe?g|gif|webp|svg|ico|mp4|mp3|wav|pdf|zip|rar|7z|tar|gz|apk|exe|dmg|css|js|json|xml|txt)$/i
const PAGE_EXTENSION = /\.(?:html?|php|aspx|jsp)$/i

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

const URL_PATTERN =
  /https?:\/\/[^\s<>"'\u3000-\u303f，。！？；：、“”‘’]+|(?<![\w./@-])(?:(?:www|m|space|live|t|music)\.bilibili\.com|bilibili\.com|b23\.tv|bili2233\.cn|(?:www|m|v|jx|jingxuan)\.douyin\.com|douyin\.com|(?:www\.)?iesdouyin\.com|www\.xiaohongshu\.com|xiaohongshu\.com|xhslink\.(?:com|cn)|t\.cn|dwz\.cn|url\.cn|bit\.ly|tinyurl\.com)\/[^\s<>"'\u3000-\u303f，。！？；：、“”‘’]+/gi

const KNOWN_HOST_SUFFIXES = [
  'bilibili.com',
  'b23.tv',
  'bili2233.cn',
  'douyin.com',
  'iesdouyin.com',
  'xiaohongshu.com',
  'xhslink.com',
  'xhslink.cn',
]

function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

function unescapeCommonUrlArtifacts(value: string): string {
  return value
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\&/g, '&')
    .replace(/&amp;/gi, '&')
}

export function normalizeUrlToken(token: string): string {
  let text = String(token || '').trim()
  const markdownMatch = text.match(/^\[[\s\S]*?\]\(\s*(<[^>]+>|[^\s)]+)\s*\)$/)
  if (markdownMatch) {
    text = markdownMatch[1].replace(/^<|>$/g, '')
  }
  text = unescapeCommonUrlArtifacts(text)
  return text
    .trim()
    .replace(/^[("'“‘（【《「『<]+/g, '')
    .replace(/[)"'”’）】》」』>。,，！!？?；;:：]+$/g, '')
}

function normalizeMarkdownLinks(text: string): string {
  return text.replace(
    /\[[^\]]*\]\(\s*(<[^>]+>|https?:\/\/[^\s)]+)\s*\)/gi,
    (_match, target: string) => ` ${target.replace(/^<|>$/g, '')} `,
  )
}

function jsonCardUrls(block: string): string[] {
  let data: unknown
  try {
    data = JSON.parse(block)
  } catch {
    return []
  }
  const asRecord = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const card = asRecord(data)
  const meta = asRecord(card.meta)
  const detail1 = asRecord(meta.detail_1)
  const detail = asRecord(meta.detail)
  const news = asRecord(meta.news)
  return [detail1.qqdocurl, detail1.url, news.jumpUrl, detail.qqdocurl, detail.url, card.prompt, detail1.preview, card.url]
    .filter((value): value is string => typeof value === 'string' && !!value.trim())
    .map(value => unescapeCommonUrlArtifacts(value.trim()))
}

function extractJsonCardUrls(rawText: string): { urls: string[]; plainText: string } {
  const cqJson = /\[CQ:json,data=([^\]]+)\]/g
  const input = rawText.replace(cqJson, (_match, data: string) => data
    .replace(/&#44;/g, ',')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&amp;/g, '&'))
  const urls: string[] = []
  let hasPlainText = false
  let start = 0
  let cursor = 0
  let depth = 0
  let quoted = false

  for (let i = 0; i < input.length; i++) {
    const char = input[i]
    if (depth === 0) {
      if (char === '{') {
        start = i
        depth = 1
      }
      continue
    }
    if (quoted && char === '\\') {
      i++
      continue
    }
    if (char === '"') quoted = !quoted
    if (quoted) continue
    if (char === '{') depth++
    if (char !== '}') continue
    depth--
    if (depth !== 0) continue

    const cardUrls = jsonCardUrls(input.slice(start, i + 1))
    if (cardUrls.length) {
      urls.push(...cardUrls)
      if (input.slice(cursor, start).trim()) hasPlainText = true
      cursor = i + 1
    }
  }
  if (!urls.length) return { urls, plainText: rawText }
  // Mixed messages have historically also been scanned as text outside CQ segments.
  const plainText = hasPlainText || input.slice(cursor).trim() ? rawText.replace(cqJson, ' ') : ''
  return { urls, plainText }
}

function makeDescriptor(
  type: LinkType,
  id: string,
  url: string,
  meta: Record<string, string> = {},
  keyOverride?: string,
): LinkDescriptor {
  const key = keyOverride ?? `${type}:${id}`
  return { type, id, url, key, meta }
}

function keepPreferredDescriptor(descriptors: Map<string, LinkDescriptor>, candidate: LinkDescriptor): void {
  const existing = descriptors.get(candidate.key)
  if (!existing || (candidate.type === 'xhs_note' && candidate.meta.xsec_token && !existing.meta.xsec_token)) {
    descriptors.set(candidate.key, candidate)
  }
}

function parseXhsDirectUrl(parsed: URL, depth = 0): LinkDescriptor | null {
  const host = normalizeHostname(parsed.hostname)
  if (!matchesDomain(host, 'xiaohongshu.com')) return null

  const match = parsed.pathname.match(/^\/(?:explore|discovery\/item)\/([0-9a-f]{24})\/?$/i)
  if (match) {
    const noteId = match[1]
    const xsecToken = parsed.searchParams.get('xsec_token') ?? ''
    const xsecSource = parsed.searchParams.get('xsec_source') ?? ''
    const canonicalParams = new URLSearchParams()
    if (xsecToken) canonicalParams.set('xsec_token', xsecToken)
    if (xsecSource) canonicalParams.set('xsec_source', xsecSource)
    const queryString = parsed.search ? unescapeCommonUrlArtifacts(parsed.search) : ''
    const canonicalSearch = canonicalParams.toString() ? `?${canonicalParams.toString()}` : ''
    const meta: Record<string, string> = {}
    if (queryString) meta.queryString = queryString
    if (xsecToken) meta.xsec_token = xsecToken
    if (xsecSource) meta.xsec_source = xsecSource
    return makeDescriptor(
      'xhs_note',
      noteId,
      `https://www.xiaohongshu.com/explore/${noteId}${canonicalSearch}`,
      meta,
    )
  }

  if (depth < 2) {
    const redirectPath = parsed.searchParams.get('redirectPath')
    if (redirectPath) {
      const candidates = [redirectPath]
      try {
        const decoded = decodeURIComponent(redirectPath)
        if (decoded !== redirectPath) candidates.push(decoded)
      } catch {
        // ignore malformed percent encoding
      }
      for (const candidate of candidates) {
        try {
          const nested = new URL(unescapeCommonUrlArtifacts(candidate), 'https://www.xiaohongshu.com')
          const result = parseXhsDirectUrl(nested, depth + 1)
          if (result) return result
        } catch {
          // ignore invalid nested URL
        }
      }
    }
  }

  return null
}

function parseUrlToDescriptor(rawUrl: string): LinkDescriptor | null {
  const cleaned = normalizeUrlToken(rawUrl)
  if (!cleaned) return null

  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned.replace(/^\/+/, '')}`
  let parsed: URL
  try {
    parsed = validateSafeUrl(withScheme).parsed
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null

  const host = normalizeHostname(parsed.hostname)
  let pathname = parsed.pathname
  let segments = pathname.split('/').filter(Boolean)
  const cleanHref = `${parsed.protocol}//${host}${pathname}${parsed.search}`

  // Bilibili short links
  if (BILI_SHORT_HOSTS.has(host)) {
    const shortId = segments.join('/')
    if (/^[a-zA-Z0-9]+$/.test(shortId)) {
      return makeDescriptor('short', shortId, `https://${host}/${shortId}`, { host })
    }
    return null
  }

  // Douyin short links
  if (DOUYIN_SHORT_HOSTS.has(host)) {
    const code = segments[0] ?? ''
    if (/^[a-zA-Z0-9_-]{5,32}$/.test(code)) {
      return makeDescriptor('douyin_short', code, `https://${host}/${code}`, { host })
    }
    return null
  }

  // Xiaohongshu short links
  if (XHS_SHORT_HOSTS.has(host)) {
    const rawPath = `${pathname.replace(/^\/+/, '')}${parsed.search}`
    if (rawPath.length >= 5 && rawPath.length <= 200) {
      return makeDescriptor('xhs_short', rawPath, `https://${host}/${rawPath}`, { host })
    }
    return null
  }

  // Xiaohongshu direct links
  if (matchesDomain(host, 'xiaohongshu.com')) {
    return parseXhsDirectUrl(parsed)
  }

  // Douyin direct links (strict domain check — rejects evil-douyin.com)
  if (matchesDomain(host, 'douyin.com') || matchesDomain(host, 'iesdouyin.com')) {
    const noteMatch = pathname.match(/^\/(?:[a-z]+\/)*note\/(\d{15,20})\/?$/i)
    if (noteMatch) {
      return makeDescriptor('douyin_note', noteMatch[1], `https://www.douyin.com/note/${noteMatch[1]}`)
    }
    const videoMatch = pathname.match(/^\/(?:[a-z]+\/)*video\/(\d{15,20})\/?$/i)
    if (videoMatch) {
      return makeDescriptor('douyin_video', videoMatch[1], `https://www.douyin.com/video/${videoMatch[1]}`)
    }
    return null
  }

  // Bilibili domains (strict domain check — rejects evilbilibili.com)
  if (!matchesDomain(host, 'bilibili.com')) {
    return null
  }

  // Strip optional Bilibili locale prefix (e.g., /zh-Hans/video/BV..., /zh-Hant/..., /en/...)
  const localeStripped = pathname.replace(/^\/(?:zh-hans|zh-hant|en|ja|ko)(?=\/|$)/i, '') || '/'
  if (localeStripped !== pathname) {
    pathname = localeStripped
    segments = pathname.split('/').filter(Boolean)
  }

  // Live
  if (host === 'live.bilibili.com') {
    const roomMatch = pathname.match(/^\/(?:h5\/|blanc\/)?(\d+)(?:\/|$)/)
    if (roomMatch) {
      return makeDescriptor('live', roomMatch[1], `https://live.bilibili.com/${roomMatch[1]}`)
    }
    return null
  }

  // Dynamic
  if (host === 't.bilibili.com') {
    const dynMatch = pathname.match(/^\/(\d+)(?:\/|$)/)
    if (dynMatch) {
      return makeDescriptor('dynamic', dynMatch[1], `https://t.bilibili.com/${dynMatch[1]}`)
    }
    return null
  }

  if (host === 'm.bilibili.com' && segments[0] === 'dynamic' && /^\d+$/.test(segments[1] ?? '')) {
    return makeDescriptor('dynamic', segments[1], `https://t.bilibili.com/${segments[1]}`)
  }

  // Space (user / favlist / channel_series)
  const isSpaceHost = host === 'space.bilibili.com'
  const isBiliSpacePath = segments[0] === 'space' && /^\d+$/.test(segments[1] ?? '')
  if ((isSpaceHost && /^\d+$/.test(segments[0] ?? '')) || isBiliSpacePath) {
    const uid = isSpaceHost ? segments[0] : segments[1]
    const rest = isSpaceHost ? segments.slice(1) : segments.slice(2)

    if (rest.length === 0 || rest[0] === 'dynamic') {
      return makeDescriptor('user', uid, `https://space.bilibili.com/${uid}`)
    }

    if (rest[0] === 'favlist') {
      const fid = parsed.searchParams.get('fid')
      const ctype = parsed.searchParams.get('ctype')
      if (fid && /^\d+$/.test(fid)) {
        if (ctype === '21') {
          return makeDescriptor(
            'channel_series',
            fid,
            cleanHref,
            { uid, seriesId: fid, seriesType: 'season' },
            `channel_series:season:${uid}:${fid}`,
          )
        }
        return makeDescriptor(
          'favorite_list',
          fid,
          cleanHref,
          { mediaId: fid, favoriteType: 'video' },
          `favorite_list:video:${fid}`,
        )
      }
      return null
    }

    if (
      rest[0] === 'channel' &&
      (rest[1] === 'collectiondetail' || rest[1] === 'seriesdetail')
    ) {
      const sid = parsed.searchParams.get('sid')
      if (sid && /^\d+$/.test(sid)) {
        const seriesType = rest[1] === 'collectiondetail' ? 'season' : 'series'
        return makeDescriptor(
          'channel_series',
          sid,
          cleanHref,
          { uid, seriesId: sid, seriesType },
          `channel_series:${seriesType}:${uid}:${sid}`,
        )
      }
      return null
    }

    return null
  }

  // Note
  if (pathname === '/h5/note-app/view') {
    const cvid = parsed.searchParams.get('cvid')
    if (cvid && /^\d+$/.test(cvid)) {
      return makeDescriptor('note', cvid, cleanHref)
    }
  }

  // Topic
  if (
    (segments[0] === 'v' && segments[1] === 'topic' && segments[2] === 'detail') ||
    (host === 'm.bilibili.com' && segments[0] === 'topic-detail')
  ) {
    const topicId = parsed.searchParams.get('topic_id')
    if (topicId && /^\d+$/.test(topicId)) {
      return makeDescriptor('topic', topicId, cleanHref)
    }
  }

  // Series via /list/<uid>?sid=<sid>
  if (segments[0] === 'list' && /^\d+$/.test(segments[1] ?? '')) {
    const sid = parsed.searchParams.get('sid')
    if (sid && /^\d+$/.test(sid)) {
      return makeDescriptor(
        'channel_series',
        sid,
        cleanHref,
        { uid: segments[1], seriesId: sid, seriesType: 'series' },
        `channel_series:series:${segments[1]}:${sid}`,
      )
    }
  }

  // Series via /medialist/play/<uid>?business_id=<sid>
  if (segments[0] === 'medialist' && segments[1] === 'play' && /^\d+$/.test(segments[2] ?? '')) {
    const businessId = parsed.searchParams.get('business_id')
    if (businessId && /^\d+$/.test(businessId)) {
      return makeDescriptor(
        'channel_series',
        businessId,
        cleanHref,
        { uid: segments[2], seriesId: businessId, seriesType: 'series' },
        `channel_series:series:${segments[2]}:${businessId}`,
      )
    }
  }

  // Favorite list via /medialist/detail/ml<id>
  const mlMatch = pathname.match(/^\/medialist\/detail\/ml(\d+)(?:\/|$)/i)
  if (mlMatch) {
    return makeDescriptor(
      'favorite_list',
      mlMatch[1],
      `https://www.bilibili.com/medialist/detail/ml${mlMatch[1]}`,
      { mediaId: mlMatch[1], favoriteType: 'video' },
      `favorite_list:video:${mlMatch[1]}`,
    )
  }

  // Cheese / Course
  if (segments[0] === 'cheese' && segments[1] === 'play' && segments[2]) {
    const target = segments[2]
    if (/^ep\d+$/i.test(target)) {
      const epId = target.slice(2)
      return makeDescriptor(
        'cheese_video',
        epId,
        `https://www.bilibili.com/cheese/play/ep${epId}`,
        { epId },
        `cheese_video:ep:${epId}`,
      )
    }
    if (/^ss\d+$/i.test(target)) {
      const seasonId = target.slice(2)
      return makeDescriptor(
        'cheese_video',
        seasonId,
        `https://www.bilibili.com/cheese/play/ss${seasonId}`,
        { seasonId },
        `cheese_video:season:${seasonId}`,
      )
    }
  }

  // Opus
  const opusMatch = pathname.match(/^\/opus\/(\d+)(?:\/|$)/)
  if (opusMatch) {
    return makeDescriptor('opus', opusMatch[1], `https://www.bilibili.com/opus/${opusMatch[1]}`)
  }

  // Bangumi ss / ep / md
  const epMatch = pathname.match(/^\/bangumi\/play\/ep(\d+)(?:\/|$)/i)
  if (epMatch) {
    return makeDescriptor('ep', epMatch[1], `https://www.bilibili.com/bangumi/play/ep${epMatch[1]}`)
  }
  const ssMatch = pathname.match(/^\/bangumi\/play\/ss(\d+)(?:\/|$)/i)
  if (ssMatch) {
    return makeDescriptor('bangumi', ssMatch[1], `https://www.bilibili.com/bangumi/play/ss${ssMatch[1]}`)
  }
  const mdMatch = pathname.match(/^\/bangumi\/media\/md(\d+)(?:\/|$)/i)
  if (mdMatch) {
    return makeDescriptor('media', mdMatch[1], `https://www.bilibili.com/bangumi/media/md${mdMatch[1]}`)
  }

  // Article & Article List
  const rlMatch = pathname.match(/^\/read\/readlist\/rl(\d+)(?:\/|$)/i)
  if (rlMatch) {
    return makeDescriptor('article_list', rlMatch[1], `https://www.bilibili.com/read/readlist/rl${rlMatch[1]}`)
  }
  const cvMatch = pathname.match(/^\/read\/cv(\d+)(?:\/|$)/i)
  if (cvMatch) {
    return makeDescriptor('article', cvMatch[1], `https://www.bilibili.com/read/cv${cvMatch[1]}`)
  }

  // Audio & Audio List
  const auMatch = pathname.match(/^\/audio\/au(\d+)(?:\/|$)/i)
  if (auMatch) {
    return makeDescriptor('audio', auMatch[1], `https://www.bilibili.com/audio/au${auMatch[1]}`)
  }
  const amMatch = pathname.match(/^\/audio\/am(\d+)(?:\/|$)/i)
  if (amMatch) {
    return makeDescriptor('audio_list', amMatch[1], `https://www.bilibili.com/audio/am${amMatch[1]}`)
  }

  // Video (BV / av)
  const videoMatch = pathname.match(/^\/video\/(BV[a-zA-Z0-9]{10}|av\d+)(?:\/|$)/i)
  if (videoMatch) {
    const id = videoMatch[1].startsWith('bv') || videoMatch[1].startsWith('Bv') || videoMatch[1].startsWith('bV')
      ? `BV${videoMatch[1].slice(2)}`
      : videoMatch[1].toLowerCase().startsWith('av')
        ? `av${videoMatch[1].slice(2)}`
        : videoMatch[1]
    return makeDescriptor('video', id, `https://www.bilibili.com/video/${id}`)
  }

  return null
}

function extractPlainTokenDescriptors(textWithoutUrls: string): LinkDescriptor[] {
  const results: LinkDescriptor[] = []
  const patterns: Array<{ regex: RegExp; build: (m: RegExpMatchArray) => LinkDescriptor }> = [
    {
      regex: /(?<![a-zA-Z0-9_/.-])(BV[a-zA-Z0-9]{10})(?![a-zA-Z0-9])/g,
      build: (m) => makeDescriptor('video', m[1], `https://www.bilibili.com/video/${m[1]}`),
    },
    {
      regex: /(?<![a-zA-Z0-9_/.-])(av\d+)(?![a-zA-Z0-9])/gi,
      build: (m) => {
        const id = `av${m[1].slice(2)}`
        return makeDescriptor('video', id, `https://www.bilibili.com/video/${id}`)
      },
    },
    {
      regex: /(?<![a-zA-Z0-9_/.-])cv(\d+)(?![a-zA-Z0-9])/gi,
      build: (m) => makeDescriptor('article', m[1], `https://www.bilibili.com/read/cv${m[1]}`),
    },
    {
      regex: /(?<![a-zA-Z0-9_/.-])ml(\d+)(?![a-zA-Z0-9])/gi,
      build: (m) =>
        makeDescriptor(
          'favorite_list',
          m[1],
          `https://www.bilibili.com/medialist/detail/ml${m[1]}`,
          { mediaId: m[1], favoriteType: 'video' },
          `favorite_list:video:${m[1]}`,
        ),
    },
    {
      regex: /(?<![a-zA-Z0-9_/.-])au(\d+)(?![a-zA-Z0-9])/gi,
      build: (m) => makeDescriptor('audio', m[1], `https://www.bilibili.com/audio/au${m[1]}`),
    },
    {
      regex: /(?<![a-zA-Z0-9_/.-])am(\d+)(?![a-zA-Z0-9])/gi,
      build: (m) => makeDescriptor('audio_list', m[1], `https://www.bilibili.com/audio/am${m[1]}`),
    },
    {
      regex: /(?<![a-zA-Z0-9_/.-])rl(\d+)(?![a-zA-Z0-9])/gi,
      build: (m) => makeDescriptor('article_list', m[1], `https://www.bilibili.com/read/readlist/rl${m[1]}`),
    },
  ]

  for (const { regex, build } of patterns) {
    for (const match of textWithoutUrls.matchAll(regex)) {
      results.push(build(match))
    }
  }

  return results
}

export function extractCandidateUrls(text: string): string[] {
  const normalized = normalizeMarkdownLinks(unescapeCommonUrlArtifacts(String(text || '')))
  const matches = normalized.match(URL_PATTERN) ?? []
  const seen = new Set<string>()
  const urls: string[] = []
  for (const raw of matches) {
    const cleaned = normalizeUrlToken(raw)
    if (!cleaned) continue
    const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`
    if (!seen.has(withScheme)) {
      seen.add(withScheme)
      urls.push(withScheme)
    }
  }
  return urls
}

function isResolvedType(type: LinkType): boolean {
  return type !== 'short' && type !== 'douyin_short' && type !== 'xhs_short' && type !== 'unknown'
}

function isKnownPlatformUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = normalizeHostname(parsed.hostname)
    return KNOWN_HOST_SUFFIXES.some((suffix) => matchesDomain(host, suffix))
  } catch {
    return false
  }
}

interface ProbeCacheEntry {
  url: string
}

interface DomainMissEntry {
  misses: number
}

export class LinkResolver {
  private readonly urlCache = new LruCache<ProbeCacheEntry>(URL_CACHE_LIMIT, POSITIVE_URL_TTL_MS)
  private readonly domainCache = new LruCache<DomainMissEntry>(DOMAIN_CACHE_LIMIT, DOMAIN_TTL_MS)
  private readonly inFlight = new Map<string, { signal?: AbortSignal; promise: Promise<string> }>()
  private readonly maxUrlsPerMessage: number
  private readonly maxHops: number
  private readonly maxConcurrency: number

  constructor(
    private readonly http: HttpClient,
    private readonly options: LinkResolverOptions,
  ) {
    this.maxUrlsPerMessage = options.maxUrlsPerMessage ?? DEFAULT_MAX_URLS_PER_MESSAGE
    this.maxHops = options.maxHops ?? DEFAULT_MAX_HOPS
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_PROBE_CONCURRENCY)
  }

  extract(content: string): LinkDescriptor[] {
    if (!content || typeof content !== 'string') return []
    const bounded = content.length > MAX_MESSAGE_LENGTH ? content.slice(0, MAX_MESSAGE_LENGTH) : content

    const { urls, plainText } = extractJsonCardUrls(bounded)
    const normalizedText = normalizeMarkdownLinks(unescapeCommonUrlArtifacts([...urls, plainText].join(' ')))
    const descriptors = new Map<string, LinkDescriptor>()

    const candidateUrls = extractCandidateUrls(normalizedText)

    for (const url of candidateUrls) {
      if (this.isIgnoredUrl(url)) continue
      const parsed = parseUrlToDescriptor(url)
      if (parsed) {
        keepPreferredDescriptor(descriptors, parsed)
      } else if (this.options.probeUnknownUrls && !isKnownPlatformUrl(url) && this.shouldProbeUrl(url)) {
        keepPreferredDescriptor(descriptors, makeDescriptor('unknown', url, url, {}, `unknown:${url}`))
      }
    }

    // Strip all URLs before matching standalone plain tokens (BV/av/cv/ml/au/am/rl)
    // so evil hosts like https://evil-bilibili.com/video/BV1xx do NOT leak plain BV IDs.
    const textWithoutUrls = normalizedText.replace(URL_PATTERN, ' ')
    for (const plain of extractPlainTokenDescriptors(textWithoutUrls)) {
      if (!this.isIgnoredUrl(plain.url)) keepPreferredDescriptor(descriptors, plain)
    }

    return [...descriptors.values()]
  }

  async resolve(link: LinkDescriptor, signal?: AbortSignal): Promise<LinkDescriptor | null> {
    if (signal?.aborted || this.isIgnoredUrl(link.url)) return null
    if (isResolvedType(link.type)) {
      return link
    }

    if (link.type === 'unknown' && (!this.options.probeUnknownUrls || !this.shouldProbeUrl(link.url))) {
      return null
    }

    const allowedHosts =
      link.type === 'douyin_short' ? DOUYIN_ALLOWED_HOSTS : link.type === 'xhs_short' ? XHS_ALLOWED_HOSTS : undefined
    const fallbackGetOnNonRedirect = link.type === 'douyin_short' || link.type === 'xhs_short'

    const landingUrl = await this.probeRedirects(link.url, {
      allowedHosts,
      fallbackGetOnNonRedirect,
      signal,
    })

    if (!landingUrl || landingUrl === link.url) {
      return null
    }

    const parsed = parseUrlToDescriptor(landingUrl)
    if (!parsed || !isResolvedType(parsed.type)) {
      return null
    }
    return parsed
  }

  async resolveText(content: string, signal?: AbortSignal): Promise<LinkDescriptor[]> {
    if (signal?.aborted) return []
    const extracted = this.extract(content)
    if (extracted.length === 0) return []

    const resolvedMap = new Map<string, LinkDescriptor>()
    const toProbe: LinkDescriptor[] = []

    for (const item of extracted) {
      if (isResolvedType(item.type)) {
        keepPreferredDescriptor(resolvedMap, item)
      } else if (toProbe.length < this.maxUrlsPerMessage) {
        toProbe.push(item)
      }
    }

    if (toProbe.length === 0) {
      return Array.from(resolvedMap.values())
    }

    let nextIndex = 0
    const probeResults: Array<LinkDescriptor | null> = new Array(toProbe.length).fill(null)
    const workerCount = Math.min(this.maxConcurrency, toProbe.length)

    const worker = async () => {
      while (nextIndex < toProbe.length) {
        if (signal?.aborted) return
        const current = nextIndex
        nextIndex += 1
        probeResults[current] = await this.resolve(toProbe[current], signal)
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()))

    if (signal?.aborted) return []
    for (const item of probeResults) {
      if (item) keepPreferredDescriptor(resolvedMap, item)
    }

    return Array.from(resolvedMap.values())
  }

  private isIgnoredUrl(url: string): boolean {
    if (!this.options.ignoredDomains.length) return false
    const parsed = URL.parse(url)
    if (!parsed) return true
    const hostname = normalizeHostname(parsed.hostname)
    return this.options.ignoredDomains.some((rule) => {
      const domain = rule.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
      return domain && matchesDomain(hostname, domain)
    })
  }

  shouldProbeUrl(rawUrl: string): boolean {
    let safe: ReturnType<typeof validateSafeUrl>
    try {
      safe = validateSafeUrl(rawUrl)
    } catch {
      return false
    }

    const { parsed, hostname } = safe
    if (this.isIgnoredUrl(rawUrl)) return false
    if (KNOWN_HOST_SUFFIXES.some((domain) => hostname.includes(domain) && !matchesDomain(hostname, domain))) return false
    const mode = this.options.probeMode
    if (mode === 'all') return true
    if (mode === 'whitelist') return FAST_SHORT_HOSTS.has(hostname)
    if (mode === 'smart' && FAST_SHORT_HOSTS.has(hostname)) {
      return true
    }

    let pathname: string
    try {
      pathname = decodeURIComponent(parsed.pathname)
    } catch {
      return false
    }

    if (pathname === '/' || STATIC_EXTENSION.test(pathname)) {
      return false
    }
    const segmentCount = pathname.split('/').filter(Boolean).length
    return (
      segmentCount <= 2 &&
      pathname.length <= 40 &&
      !PAGE_EXTENSION.test(pathname) &&
      parsed.search.slice(1).length <= 128
    )
  }

  clearCaches(): void {
    this.urlCache.clear()
    this.domainCache.clear()
    this.inFlight.clear()
  }

  private async probeRedirects(
    rawUrl: string,
    opts: { allowedHosts?: string[]; fallbackGetOnNonRedirect: boolean; signal?: AbortSignal },
  ): Promise<string> {
    let initialSafe: ReturnType<typeof validateSafeUrl>
    try {
      initialSafe = validateSafeUrl(rawUrl, opts.allowedHosts)
    } catch {
      return rawUrl
    }

    const canonicalUrl = initialSafe.parsed.href
    const cacheKey = JSON.stringify([
      canonicalUrl,
      this.maxHops,
      opts.fallbackGetOnNonRedirect,
      opts.allowedHosts ? [...opts.allowedHosts].sort() : null,
    ])

    const cached = this.urlCache.get(cacheKey)
    if (cached) {
      return cached.url
    }

    const existing = this.inFlight.get(cacheKey)
    if (existing && existing.signal === opts.signal) {
      return existing.promise
    }

    if (
      this.options.probeMode !== 'all' &&
      !FAST_SHORT_HOSTS.has(initialSafe.hostname) &&
      (this.domainCache.get(initialSafe.hostname)?.misses ?? 0) >= 3
    ) {
      return rawUrl
    }

    const promise = this.followManualRedirects(canonicalUrl, initialSafe.hostname, opts)
      .then((outcome) => {
        if (outcome.cacheable) {
          this.urlCache.set(
            cacheKey,
            { url: outcome.url },
            outcome.positive ? POSITIVE_URL_TTL_MS : NEGATIVE_URL_TTL_MS,
          )
        }
        return outcome.url
      })
      .finally(() => {
        if (this.inFlight.get(cacheKey)?.promise === promise) this.inFlight.delete(cacheKey)
      })

    this.inFlight.set(cacheKey, { signal: opts.signal, promise })
    return promise
  }

  private async followManualRedirects(
    initialUrl: string,
    initialHostname: string,
    opts: { allowedHosts?: string[]; fallbackGetOnNonRedirect: boolean; signal?: AbortSignal },
  ): Promise<{ url: string; positive: boolean; cacheable: boolean }> {
    const deadlineMs = Date.now() + this.options.timeoutMs
    let currentUrl = initialUrl
    let positive = false
    let lastStatus = 0
    let interrupted = false
    const visited = new Set<string>([initialUrl])

    try {
      for (let hop = 0; hop < this.maxHops; hop += 1) {
        const remaining = deadlineMs - Date.now()
        if (remaining <= 0 || opts.signal?.aborted) {
          interrupted = true
          break
        }

        const currentHost = normalizeHostname(new URL(currentUrl).hostname)
        const ua = XHS_SHORT_HOSTS.has(currentHost) ? IOS_UA : DESKTOP_UA

        let response = await this.http.request(currentUrl, {
          method: 'HEAD',
          headers: { 'User-Agent': ua },
          timeoutMs: remaining,
          maxBytes: 64 * 1024,
          allowedHosts: opts.allowedHosts,
          followRedirects: false,
          signal: opts.signal,
        })

        const isRedirect = isRedirectStatus(response.status)
        if (
          !isRedirect &&
          ([405, 501, 403].includes(response.status) || opts.fallbackGetOnNonRedirect || FAST_SHORT_HOSTS.has(currentHost))
        ) {
          const retryRemaining = deadlineMs - Date.now()
          if (retryRemaining <= 0 || opts.signal?.aborted) {
            interrupted = true
            break
          }
          response = await this.http.request(currentUrl, {
            method: 'GET',
            headers: { 'User-Agent': ua },
            timeoutMs: retryRemaining,
            maxBytes: 64 * 1024,
            allowedHosts: opts.allowedHosts,
            followRedirects: false,
            signal: opts.signal,
          })
        }

        lastStatus = response.status
        const location = response.headers.get('location')
        if (!(isRedirectStatus(response.status)) || !location) {
          break
        }

        const nextHref = new URL(location, currentUrl).href
        const safeNext = validateSafeUrl(nextHref, opts.allowedHosts)
        if (this.isIgnoredUrl(safeNext.parsed.href) || visited.has(safeNext.parsed.href)) {
          break
        }
        visited.add(safeNext.parsed.href)
        currentUrl = safeNext.parsed.href

        const parsedLanding = parseUrlToDescriptor(currentUrl)
        if (parsedLanding && isResolvedType(parsedLanding.type)) {
          positive = true
          break
        }
      }
    } catch {
      interrupted = true
    }

    if (!FAST_SHORT_HOSTS.has(initialHostname)) {
      if (!interrupted && !positive && lastStatus >= 200 && lastStatus < 300) {
        const prev = this.domainCache.get(initialHostname)
        this.domainCache.set(initialHostname, { misses: (prev?.misses ?? 0) + 1 }, DOMAIN_TTL_MS)
      } else if (positive) {
        this.domainCache.set(initialHostname, { misses: 0 }, DOMAIN_TTL_MS)
      }
    }

    return { url: positive ? currentUrl : initialUrl, positive, cacheable: !interrupted && lastStatus < 500 && lastStatus !== 429 }
  }
}
