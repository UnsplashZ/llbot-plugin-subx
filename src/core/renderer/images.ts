import type { CardData, HttpClient } from '../../types.js'
import { LruCache } from '../cache.js'
import { decodeWebpToPng } from './webp.js'

export interface ResolvedImage {
  dataUri: string
  mime: 'image/png' | 'image/jpeg' | 'image/gif'
  width: number
  height: number
}

export interface ImageLoaderOptions {
  maxBytes?: number
  maxDimension?: number
  maxPixels?: number
  concurrency?: number
  cacheLimit?: number
  cacheTtlMs?: number
  timeoutMs?: number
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
  limits: { maxBytes: number; maxDimension: number; maxPixels: number },
): { mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; width: number; height: number } | null {
  if (buffer.length < 12 || buffer.length > limits.maxBytes) return null

  const parsed = parsePng(buffer) ?? parseJpeg(buffer) ?? parseWebp(buffer) ?? parseGif(buffer)
  if (!parsed) return null
  if (parsed.width <= 0 || parsed.height <= 0) return null
  if (parsed.width > limits.maxDimension || parsed.height > limits.maxDimension) return null
  if (parsed.width * parsed.height > limits.maxPixels) return null
  return parsed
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

async function resolveRasterImage(
  buffer: Buffer,
  limits: { maxBytes: number; maxDimension: number; maxPixels: number },
  declaredMime?: string,
): Promise<ResolvedImage | null> {
  const meta = inspectRasterImage(buffer, limits)
  if (!meta || (declaredMime && meta.mime !== declaredMime)) return null
  if (meta.mime === 'image/webp') {
    try {
      const png = await decodeWebpToPng(buffer, meta)
      return {
        dataUri: `data:image/png;base64,${png.toString('base64')}`,
        mime: 'image/png',
        width: meta.width,
        height: meta.height,
      }
    } catch {
      return null
    }
  }
  return {
    dataUri: `data:${meta.mime};base64,${buffer.toString('base64')}`,
    mime: meta.mime,
    width: meta.width,
    height: meta.height,
  }
}

async function decodeSafeDataUri(
  rawUrl: string,
  limits: { maxBytes: number; maxDimension: number; maxPixels: number },
): Promise<ResolvedImage | null> {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawUrl)
  if (!match) return null
  const declaredMime = match[1].toLowerCase()
  if (!ALLOWED_DATA_MIME.has(declaredMime)) return null
  const compactBase64 = match[2].replace(/\s+/g, '')
  if (compactBase64.length > 4 * Math.ceil(limits.maxBytes / 3)) return null
  const buffer = Buffer.from(compactBase64, 'base64')
  return resolveRasterImage(buffer, limits, declaredMime)
}

export class ImageLoader {
  private readonly cache: LruCache<ResolvedImage | null>
  private readonly inFlight = new Map<string, Promise<ResolvedImage | null>>()
  private readonly limits: { maxBytes: number; maxDimension: number; maxPixels: number }
  private readonly concurrency: number
  private readonly timeoutMs: number

  constructor(private readonly http: HttpClient, options: ImageLoaderOptions = {}) {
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

  async load(rawUrl: string | undefined): Promise<ResolvedImage | null> {
    if (!rawUrl || typeof rawUrl !== 'string') return null
    const url = normalizeImageUrl(rawUrl)
    if (!url) return null

    if (url.startsWith('data:')) {
      return decodeSafeDataUri(url, this.limits)
    }

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }

    if (/\.svgz?$/i.test(parsed.pathname)) return null

    const cached = this.cache.get(url)
    if (cached !== undefined) return cached

    const pending = this.inFlight.get(url)
    if (pending) return pending

    const task = this.fetchAndValidate(url).finally(() => {
      this.inFlight.delete(url)
    })
    this.inFlight.set(url, task)
    return task
  }

  async loadMany(urls: string[]): Promise<Map<string, ResolvedImage | null>> {
    const unique = Array.from(new Set(urls.map((item) => item.trim()).filter(Boolean)))
    const results = new Map<string, ResolvedImage | null>()
    if (unique.length === 0) return results

    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < unique.length) {
        const index = cursor++
        const rawUrl = unique[index]
        const resolved = await this.load(rawUrl)
        results.set(rawUrl, resolved)
      }
    }

    const workers = Array.from(
      { length: Math.min(this.concurrency, unique.length) },
      () => worker(),
    )
    await Promise.all(workers)
    return results
  }

  private async fetchAndValidate(url: string): Promise<ResolvedImage | null> {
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
        this.cache.set(url, null, 60_000)
        return null
      }
      const resolved = await resolveRasterImage(response.body, this.limits)
      if (!resolved) {
        this.cache.set(url, null, 60_000)
        return null
      }
      this.cache.set(url, resolved)
      return resolved
    } catch {
      this.cache.set(url, null, 30_000)
      return null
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
  const urls = new Set<string>()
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
    for (const url of candidates) if (url?.trim()) urls.add(url.trim())
    if (data.latestDynamic) collect(data.latestDynamic)
    if (data.original) collect(data.original)
  }
  collect(card)
  return [...urls]
}
