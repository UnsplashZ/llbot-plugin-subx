import type { CardData, CardImage, HttpClient } from '../../types.js'
import { LruCache } from '../cache.js'
import { NetworkError, normalizeHostname, sanitizeUrlForError } from '../http.js'
import { decodeWebpToPng } from './webp.js'

interface ImageDimensions { width: number; height: number }
interface ImageLimits { maxBytes: number; maxDimension: number; maxPixels: number }
type RasterMetadata = ImageDimensions & { mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' }

export interface ResolvedImage {
  dataUri: string
  mime: 'image/png' | 'image/jpeg' | 'image/gif'
  width: number
  height: number
  // Dimensions observed before the CDN crop, used for the long-image badge.
  sourceDimensions?: ImageDimensions
  cropped?: boolean
}

export interface ImageLoadFailure {
  url: string
  attemptUrl?: string
  reason: 'http_status' | 'max_bytes' | 'max_dimension' | 'max_pixels' | 'unsupported_format'
    | 'webp_decode' | 'timeout' | 'request_error'
  width?: number
  height?: number
  bytes?: number
  status?: number
  maxBytes?: number
  maxDimension?: number
  maxPixels?: number
}

type ImageRejection = Omit<ImageLoadFailure, 'url' | 'attemptUrl'>
type ImageResult = { image: ResolvedImage } | { failure: ImageRejection }
interface ImageCandidate { url: string; kind: 'original' | 'scale' | 'header' }

export interface ImageLoaderOptions {
  maxBytes?: number
  maxDimension?: number
  maxPixels?: number
  concurrency?: number
  cacheLimit?: number
  cacheTtlMs?: number
  timeoutMs?: number
  onFailure?: (failure: ImageLoadFailure) => void
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_DIMENSION = 4096
const DEFAULT_MAX_PIXELS = 16_000_000
const DEFAULT_CONCURRENCY = 4
const DEFAULT_CACHE_LIMIT = 128
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 8_000

const ALLOWED_DATA_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function inspectRasterImage(
  buffer: Buffer,
  limits: ImageLimits,
): RasterMetadata | null {
  const result = inspectRaster(buffer, limits)
  return 'reason' in result ? null : result
}

function dimensionFailure(size: ImageDimensions, limits: ImageLimits): ImageRejection | undefined {
  if (size.width > limits.maxDimension || size.height > limits.maxDimension) {
    return { reason: 'max_dimension', ...size, maxDimension: limits.maxDimension }
  }
  if (size.width * size.height > limits.maxPixels) {
    return { reason: 'max_pixels', ...size, maxPixels: limits.maxPixels }
  }
}

function inspectRaster(buffer: Buffer, limits: ImageLimits): RasterMetadata | ImageRejection {
  if (buffer.length > limits.maxBytes) return { reason: 'max_bytes', bytes: buffer.length, maxBytes: limits.maxBytes }
  if (buffer.length < 12) return { reason: 'unsupported_format', bytes: buffer.length }

  const parsed = parsePng(buffer) ?? parseJpeg(buffer) ?? parseWebp(buffer) ?? parseGif(buffer)
  if (!parsed || parsed.width <= 0 || parsed.height <= 0) return { reason: 'unsupported_format', bytes: buffer.length }
  const failure = dimensionFailure({ width: parsed.width, height: parsed.height }, limits)
  return failure ? { ...failure, bytes: buffer.length } : parsed
}

function parsePng(buf: Buffer): { mime: 'image/png'; width: number; height: number } | null {
  if (buf.length < 57 || buf.readUInt32BE(8) !== 13 || buf.toString('ascii', buf.length - 8, buf.length - 4) !== 'IEND') return null
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return { mime: 'image/png', width, height }
}

function parseGif(buffer: Buffer): { mime: 'image/gif'; width: number; height: number } | null {
  if (buffer.length < 14 || !/^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6)) || buffer.at(-1) !== 0x3b) return null
  return { mime: 'image/gif', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
}

function parseJpeg(buf: Buffer): { mime: 'image/jpeg'; width: number; height: number } | null {
  if (buf.length < 4 || buf.readUInt16BE(0) !== 0xffd8 || buf.lastIndexOf(Buffer.from([0xff, 0xd9])) < 2) return null
  let offset = 2
  while (offset + 4 <= buf.length) {
    while (offset < buf.length && buf[offset] === 0xff) offset++
    if (offset >= buf.length) return null
    const marker = buf[offset++]
    if (marker === 0xd9 || marker === 0xda) return null
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > buf.length) return null
    const segLength = buf.readUInt16BE(offset)
    if (segLength < 2 || offset + segLength > buf.length) return null
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isSof) {
      if (segLength < 7) return null
      const height = buf.readUInt16BE(offset + 3)
      const width = buf.readUInt16BE(offset + 5)
      return { mime: 'image/jpeg', width, height }
    }
    offset += segLength
  }
  return null
}

function parseWebp(buf: Buffer): { mime: 'image/webp'; width: number; height: number } | null {
  if (buf.length < 30 || buf.readUInt32LE(4) + 8 > buf.length) return null
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null
  }
  const chunk = buf.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
    return { mime: 'image/webp', width, height }
  }
  if (chunk === 'VP8L') {
    if (buf[20] !== 0x2f) return null
    const bits = buf.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return { mime: 'image/webp', width, height }
  }
  if (chunk === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null
    const width = buf.readUInt16LE(26) & 0x3fff
    const height = buf.readUInt16LE(28) & 0x3fff
    return { mime: 'image/webp', width, height }
  }
  return null
}

function normalizeImageUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (trimmed.startsWith('//')) return `https:${trimmed}`
  return trimmed
}

function imageReferer(url: string): string | undefined {
  const hostname = new URL(url).hostname.replace(/\.+$/, '')
  const platforms = [
    { domains: ['hdslb.com', 'bilibili.com'], referer: 'https://www.bilibili.com/' },
    { domains: ['xhscdn.com', 'xiaohongshu.com'], referer: 'https://www.xiaohongshu.com/' },
    { domains: ['douyinpic.com', 'byteimg.com', 'snssdk.com', 'douyin.com', 'iesdouyin.com'], referer: 'https://www.douyin.com/' },
  ]
  return platforms.find(platform => platform.domains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`)))?.referer
}

function validDimensions(size?: Partial<ImageDimensions>): ImageDimensions | undefined {
  const width = size?.width, height = size?.height
  if (typeof width === 'number' && typeof height === 'number'
    && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return { width, height }
  }
}

function biliImageCdn(url: string): ((suffix: string) => string) | undefined {
  const parsed = new URL(url)
  const hostname = normalizeHostname(parsed.hostname)
  const extension = /\.(jpe?g|png|webp)$/i.exec(parsed.pathname)?.[1].toLowerCase()
  if (!(hostname === 'hdslb.com' || hostname.endsWith('.hdslb.com')) || parsed.search
    || /@|%40/i.test(parsed.pathname) || !extension || parsed.username || parsed.password) return
  const output = extension === 'jpeg' ? 'jpg' : extension
  return suffix => {
    const target = new URL(parsed.href)
    target.pathname += `@${suffix}.${output}`
    target.hash = ''
    return target.href
  }
}

function cdnPreview(cdn: (suffix: string) => string, limits: ImageLimits, size?: ImageDimensions, header = false): ImageCandidate {
  if (header || size && size.height / size.width >= 1.8) {
    const scale = Math.min(1, limits.maxDimension / 1620, Math.sqrt(limits.maxPixels / (1080 * 1620)))
    return { url: cdn(`${Math.max(1, Math.floor(1080 * scale))}w_${Math.max(1, Math.floor(1620 * scale))}h_!header`), kind: 'header' }
  }
  if (size) {
    const longest = Math.max(size.width, size.height)
    const scale = Math.min(1, 1600 / longest, limits.maxDimension / longest, Math.sqrt(limits.maxPixels / (size.width * size.height)))
    const side = size.width >= size.height ? 'w' : 'h'
    return { url: cdn(`${Math.max(1, Math.floor(longest * scale))}${side}`), kind: 'scale' }
  }
  return { url: cdn(`${Math.max(1, Math.min(1080, limits.maxDimension, Math.floor(Math.sqrt(limits.maxPixels))))}w`), kind: 'scale' }
}

async function resolveRasterImage(
  buffer: Buffer,
  limits: ImageLimits,
  declaredMime?: string,
): Promise<ImageResult> {
  const meta = inspectRaster(buffer, limits)
  if ('reason' in meta) return { failure: meta }
  if (declaredMime && meta.mime !== declaredMime) return { failure: { reason: 'unsupported_format', bytes: buffer.length, width: meta.width, height: meta.height } }
  if (meta.mime === 'image/webp') {
    try {
      const png = await decodeWebpToPng(buffer, meta)
      return { image: {
        dataUri: `data:image/png;base64,${png.toString('base64')}`,
        mime: 'image/png',
        width: meta.width,
        height: meta.height,
      } }
    } catch {
      return { failure: { reason: 'webp_decode', bytes: buffer.length, width: meta.width, height: meta.height } }
    }
  }
  return { image: {
    dataUri: `data:${meta.mime};base64,${buffer.toString('base64')}`,
    mime: meta.mime,
    width: meta.width,
    height: meta.height,
  } }
}

async function decodeSafeDataUri(
  rawUrl: string,
  limits: ImageLimits,
): Promise<ImageResult> {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawUrl)
  if (!match) return { failure: { reason: 'unsupported_format' } }
  const declaredMime = match[1].toLowerCase()
  if (!ALLOWED_DATA_MIME.has(declaredMime)) return { failure: { reason: 'unsupported_format' } }
  const compactBase64 = match[2].replace(/\s+/g, '')
  if (compactBase64.length > 4 * Math.ceil(limits.maxBytes / 3)) return { failure: { reason: 'max_bytes', maxBytes: limits.maxBytes } }
  const buffer = Buffer.from(compactBase64, 'base64')
  return resolveRasterImage(buffer, limits, declaredMime)
}

export class ImageLoader {
  private readonly cache: LruCache<ResolvedImage | null>
  private readonly inFlight = new Map<string, Promise<ResolvedImage | null>>()
  private readonly limits: ImageLimits
  private readonly concurrency: number
  private readonly timeoutMs: number

  constructor(private readonly http: HttpClient, private readonly options: ImageLoaderOptions = {}) {
    this.limits = {
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
      maxDimension: options.maxDimension ?? DEFAULT_MAX_DIMENSION,
      maxPixels: options.maxPixels ?? DEFAULT_MAX_PIXELS,
    }
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.cache = new LruCache<ResolvedImage | null>(
      options.cacheLimit ?? DEFAULT_CACHE_LIMIT,
      options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
    )
  }

  clear(): void {
    this.cache.clear()
    this.inFlight.clear()
  }

  private reject(url: string, failure: ImageRejection, attemptUrl?: string): null {
    this.options.onFailure?.({ url, ...failure, ...(attemptUrl && attemptUrl !== url ? { attemptUrl } : {}) })
    return null
  }

  async load(rawUrl: string | undefined, dimensions?: Partial<ImageDimensions>): Promise<ResolvedImage | null> {
    if (!rawUrl || typeof rawUrl !== 'string') return null
    const url = normalizeImageUrl(rawUrl)
    if (!url) return null

    if (url.startsWith('data:')) {
      const result = await decodeSafeDataUri(url, this.limits)
      return 'image' in result ? result.image : this.reject('data:', result.failure)
    }

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return this.reject('[invalid URL]', { reason: 'request_error' })
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return this.reject('[unsupported URL]', { reason: 'request_error' })
    }

    if (/\.svgz?$/i.test(parsed.pathname)) return this.reject(sanitizeUrlForError(url), { reason: 'unsupported_format' })

    const cached = this.cache.get(url)
    if (cached !== undefined) return cached

    const pending = this.inFlight.get(url)
    if (pending) return pending

    const task = this.fetchAndValidate(url, validDimensions(dimensions)).finally(() => {
      this.inFlight.delete(url)
    })
    this.inFlight.set(url, task)
    return task
  }

  async loadMany(urls: (string | CardImage)[]): Promise<Map<string, ResolvedImage | null>> {
    const unique = new Map<string, ImageDimensions | undefined>()
    for (const item of urls) {
      const url = (typeof item === 'string' ? item : item.url).trim()
      if (url) unique.set(url, validDimensions(typeof item === 'string' ? undefined : item) ?? unique.get(url))
    }
    const entries = [...unique]
    const results = new Map<string, ResolvedImage | null>()
    if (entries.length === 0) return results

    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < entries.length) {
        const index = cursor++
        const [rawUrl, dimensions] = entries[index]
        const resolved = await this.load(rawUrl, dimensions)
        results.set(rawUrl, resolved)
      }
    }

    const workers = Array.from(
      { length: Math.min(this.concurrency, entries.length) },
      () => worker(),
    )
    await Promise.all(workers)
    return results
  }

  private async fetchAndValidate(url: string, dimensions?: ImageDimensions): Promise<ResolvedImage | null> {
    const cdn = biliImageCdn(url)
    const candidates: ImageCandidate[] = []
    if (cdn && dimensions && dimensionFailure(dimensions, this.limits)) candidates.push(cdnPreview(cdn, this.limits, dimensions))
    candidates.push({ url, kind: 'original' })
    const attempts = new Map<string, number>()
    const timedOut = new Set<string>()
    let sourceDimensions = dimensions
    let lastFailure!: ImageRejection
    let lastUrl = url
    for (const candidate of candidates) {
      const count = attempts.get(candidate.url) ?? 0
      if (count >= (timedOut.has(candidate.url) ? 2 : 1)) continue
      attempts.set(candidate.url, count + 1)
      const result = await this.fetchImage(candidate.url)
      if ('image' in result) {
        const resolved = candidate.kind === 'original' ? result.image : { ...result.image, sourceDimensions, cropped: candidate.kind === 'header' }
        this.cache.set(url, resolved)
        return resolved
      }
      lastFailure = result.failure
      lastUrl = candidate.url
      if (result.failure.reason === 'timeout') timedOut.add(candidate.url)
      else timedOut.delete(candidate.url)
      const observed = validDimensions(result.failure)
      if (observed && (candidate.kind === 'original' || !sourceDimensions)) sourceDimensions = observed
      if (!cdn || !['max_bytes', 'max_dimension', 'max_pixels'].includes(result.failure.reason)) continue
      if (candidate.kind === 'original') candidates.push(cdnPreview(cdn, this.limits, observed))
      else if (candidate.kind === 'scale') candidates.push(cdnPreview(cdn, this.limits, observed, true))
    }
    this.cache.set(url, null, lastFailure.reason === 'request_error' || lastFailure.reason === 'timeout' ? 30_000 : 60_000)
    return this.reject(sanitizeUrlForError(url), lastFailure, sanitizeUrlForError(lastUrl))
  }

  private async fetchImage(url: string): Promise<ImageResult> {
    try {
      const referer = imageReferer(url)
      const response = await this.http.request(url, {
        method: 'GET',
        timeoutMs: this.timeoutMs,
        maxBytes: this.limits.maxBytes,
        headers: {
          Accept: 'image/png,image/jpeg,image/webp,image/gif',
          ...(referer ? { Referer: referer } : {}),
        },
      })
      if (response.status < 200 || response.status >= 300) {
        return { failure: { reason: 'http_status', status: response.status, bytes: response.body.length } }
      }
      return await resolveRasterImage(response.body, this.limits)
    } catch (error) {
      if (error instanceof NetworkError) {
        if (error.code === 'RESPONSE_TOO_LARGE') return { failure: { reason: 'max_bytes', maxBytes: this.limits.maxBytes, bytes: error.bytes, status: error.status } }
        if (error.code === 'TIMEOUT' || error.code === 'DNS_TIMEOUT') return { failure: { reason: 'timeout' } }
        if (error.code === 'HTTP_ERROR') return { failure: { reason: 'http_status', status: error.status } }
      }
      return { failure: { reason: 'request_error' } }
    }
  }
}

export function cardPictureUrls(card: CardData): string[] {
  const urls = [
    card.cover?.url,
    ...(card.images ?? []).slice(0, 9).map(image => image.url),
    ...(card.media ?? []).slice(0, 6).map(media => media.poster ?? (media.type === 'image' ? media.url : undefined)),
  ]
  return [...new Set(urls.flatMap(url => url?.trim() ? [url.trim()] : []))]
}

export function collectCardImageUrls(card: CardData): string[] {
  return collectCardImages(card).map(image => image.url)
}

export function collectCardImages(card: CardData): CardImage[] {
  const images = new Map<string, CardImage>()
  function collect(data: CardData): void {
    const { author } = data
    const candidates = [author?.avatar, author?.pendant, author?.decorationCard, author?.nameplate,
      ...cardPictureUrls(data),
      ...(data.richText ?? []).map(node => node.emojiUrl),
      ...(data.titleRichText ?? []).map(node => node.emojiUrl),
      ...(data.vote?.options ?? []).map(option => option.image),
      ...(data.embeddedCards ?? []).map(resource => resource.cover),
      ...(data.sections ?? []).flatMap(section => section.items.map(item => item.avatar)),
    ]
    for (const url of candidates) if (url?.trim() && !images.has(url.trim())) images.set(url.trim(), { url: url.trim() })
    for (const image of [data.cover, ...(data.images ?? []).slice(0, 9)]) {
      if (image?.url.trim() && validDimensions(image)) images.set(image.url.trim(), { ...image, url: image.url.trim() })
    }
    if (data.latestDynamic) collect(data.latestDynamic)
    if (data.original) collect(data.original)
  }
  collect(card)
  return [...images.values()]
}
