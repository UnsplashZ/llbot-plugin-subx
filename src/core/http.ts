import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import zlib from 'node:zlib'
import ipaddr from 'ipaddr.js'
import type { HttpClient, HttpOptions, HttpResult } from '../types.js'

export interface DnsLookupEntry {
  address: string
  family: 4 | 6
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<DnsLookupEntry[]>

export type RequestFn = (
  url: string | URL,
  options: http.RequestOptions,
  callback?: (res: http.IncomingMessage) => void,
) => http.ClientRequest

export interface SafeHttpClientOptions {
  timeoutMs?: number
  dnsTimeoutMs?: number
  maxRedirects?: number
  maxBytes?: number
  maxConcurrency?: number
  userAgent?: string
  lookup?: DnsLookupFn
  httpRequest?: RequestFn
  httpsRequest?: RequestFn
}

export type NetworkErrorCode =
  | 'INVALID_URL'
  | 'SSRF_BLOCKED'
  | 'HOST_NOT_ALLOWED'
  | 'DNS_ERROR'
  | 'DNS_TIMEOUT'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'REDIRECT_LOOP'
  | 'TOO_MANY_REDIRECTS'
  | 'RESPONSE_TOO_LARGE'
  | 'UNSUPPORTED_ENCODING'
  | 'HTTP_ERROR'
  | 'NETWORK_ERROR'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_DNS_TIMEOUT_MS = 3_000
const DEFAULT_MAX_REDIRECTS = 5
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const DEFAULT_MAX_CONCURRENCY = 8
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'cookie2',
  'host',
  'referer',
  'origin',
])

const EXTRA_BLOCKED_IPV4_CIDRS: Array<[ipaddr.IPv4, number]> = [
  [ipaddr.IPv4.parse('100.64.0.0'), 10],
  [ipaddr.IPv4.parse('192.0.0.0'), 24],
  [ipaddr.IPv4.parse('192.0.2.0'), 24],
  [ipaddr.IPv4.parse('192.88.99.0'), 24],
  [ipaddr.IPv4.parse('198.18.0.0'), 15],
  [ipaddr.IPv4.parse('198.51.100.0'), 24],
  [ipaddr.IPv4.parse('203.0.113.0'), 24],
]

const EXTRA_BLOCKED_IPV6_CIDRS: Array<[ipaddr.IPv6, number]> = [
  [ipaddr.IPv6.parse('::'), 96],
  [ipaddr.IPv6.parse('64:ff9b::'), 96],
  [ipaddr.IPv6.parse('64:ff9b:1::'), 48],
  [ipaddr.IPv6.parse('100::'), 64],
  [ipaddr.IPv6.parse('2001::'), 23],
  [ipaddr.IPv6.parse('2001:db8::'), 32],
  [ipaddr.IPv6.parse('2002::'), 16],
  [ipaddr.IPv6.parse('3fff::'), 20],
  [ipaddr.IPv6.parse('fec0::'), 10],
]

export function sanitizeUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.replace(/\.+$/, '')
    const portPart = parsed.port ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${host}${portPart}${parsed.pathname}`
  } catch {
    return rawUrl.split(/[?#]/, 1)[0].slice(0, 120)
  }
}

export class NetworkError extends Error {
  readonly code: NetworkErrorCode
  readonly status?: number
  readonly bytes?: number
  readonly safeUrl?: string

  constructor(
    code: NetworkErrorCode,
    message: string,
    options: { status?: number; bytes?: number; url?: string; cause?: unknown } = {},
  ) {
    const safeUrl = options.url ? sanitizeUrlForError(options.url) : undefined
    const fullMessage = safeUrl ? `${message} (${safeUrl})` : message
    super(fullMessage, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'NetworkError'
    this.code = code
    this.status = options.status
    this.bytes = options.bytes
    this.safeUrl = safeUrl
  }
}

export function normalizeHostname(rawHostname: string): string {
  return rawHostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
}

export function isPublicIpAddress(rawAddress: string): boolean {
  const cleaned = rawAddress.replace(/^\[|\]$/g, '').trim()
  if (!cleaned || cleaned.includes('%')) return false

  let parsed: ipaddr.IPv4 | ipaddr.IPv6
  try {
    parsed = ipaddr.parse(cleaned)
  } catch {
    return false
  }

  if (parsed.kind() === 'ipv4') {
    const ipv4 = parsed as ipaddr.IPv4
    if (ipv4.range() !== 'unicast') return false
    return !EXTRA_BLOCKED_IPV4_CIDRS.some(([network, prefix]) => ipv4.match(network, prefix))
  }

  const ipv6 = parsed as ipaddr.IPv6
  if (ipv6.isIPv4MappedAddress()) {
    return isPublicIpAddress(ipv6.toIPv4Address().toString())
  }
  if (ipv6.range() !== 'unicast') return false
  if (EXTRA_BLOCKED_IPV6_CIDRS.some(([network, prefix]) => ipv6.match(network, prefix))) {
    return false
  }
  const firstPart = ipv6.parts[0]
  return (firstPart & 0xe000) === 0x2000
}

export function isHostAllowed(hostname: string, allowedHosts?: string[]): boolean {
  if (!allowedHosts) return true
  if (allowedHosts.length === 0) return false
  const normalizedHost = normalizeHostname(hostname)
  for (const rule of allowedHosts) {
    const trimmed = rule.trim().toLowerCase().replace(/\.+$/, '')
    if (!trimmed) continue
    if (trimmed.startsWith('*.')) {
      const suffix = trimmed.slice(2)
      if (!suffix || suffix.includes('*') || !suffix.includes('.')) continue
      if (normalizedHost.endsWith(`.${suffix}`)) return true
    } else if (trimmed.startsWith('.')) {
      const suffix = trimmed.slice(1)
      if (!suffix || suffix.includes('*') || !suffix.includes('.')) continue
      if (normalizedHost === suffix || normalizedHost.endsWith(`.${suffix}`)) return true
    } else {
      if (normalizedHost === trimmed) return true
    }
  }
  return false
}

interface ParsedSafeUrl {
  parsed: URL
  hostname: string
  origin: string
  port: number
}

export function validateSafeUrl(rawUrl: string, allowedHosts?: string[]): ParsedSafeUrl {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch (error) {
    throw new NetworkError('INVALID_URL', 'Invalid URL', { url: rawUrl, cause: error })
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new NetworkError('SSRF_BLOCKED', `Unsupported protocol: ${parsed.protocol}`, { url: rawUrl })
  }

  if (parsed.username || parsed.password) {
    throw new NetworkError('SSRF_BLOCKED', 'URL userinfo is not allowed', { url: rawUrl })
  }

  const defaultPort = parsed.protocol === 'https:' ? 443 : 80
  const explicitPort = parsed.port ? Number(parsed.port) : defaultPort
  if (explicitPort !== 80 && explicitPort !== 443) {
    throw new NetworkError('SSRF_BLOCKED', `Disallowed port: ${explicitPort}`, { url: rawUrl })
  }
  if ((parsed.protocol === 'http:' && explicitPort !== 80) || (parsed.protocol === 'https:' && explicitPort !== 443)) {
    throw new NetworkError('SSRF_BLOCKED', `Port ${explicitPort} does not match ${parsed.protocol}`, { url: rawUrl })
  }

  const hostname = normalizeHostname(parsed.hostname)
  if (!hostname) {
    throw new NetworkError('INVALID_URL', 'URL hostname is empty', { url: rawUrl })
  }

  if (net.isIP(hostname) !== 0 && !isPublicIpAddress(hostname)) {
    throw new NetworkError('SSRF_BLOCKED', 'Non-public IP address is blocked', { url: rawUrl })
  }

  if (!isHostAllowed(hostname, allowedHosts)) {
    throw new NetworkError('HOST_NOT_ALLOWED', `Host ${hostname} is not allowed`, { url: rawUrl })
  }

  const normalizedUrl = new URL(parsed.href)
  normalizedUrl.hostname = net.isIP(hostname) === 6 ? `[${hostname}]` : hostname
  normalizedUrl.port = ''
  normalizedUrl.hash = ''

  return {
    parsed: normalizedUrl,
    hostname,
    origin: `${normalizedUrl.protocol}//${normalizedUrl.host}`,
    port: explicitPort,
  }
}

class ConcurrencyGate {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly maxConcurrency: number) {}

  async acquire(signal?: AbortSignal, deadlineMs?: number): Promise<() => void> {
    if (signal?.aborted) {
      throw new NetworkError('ABORTED', 'Request aborted before acquiring slot')
    }
    if (this.active < this.maxConcurrency) {
      this.active += 1
      return this.createReleaser()
    }
    return new Promise<() => void>((resolve, reject) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined

      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new NetworkError('ABORTED', 'Request aborted while waiting for concurrency slot'))
      }

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        const idx = this.queue.indexOf(grant)
        if (idx >= 0) this.queue.splice(idx, 1)
      }

      const grant = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.active += 1
        resolve(this.createReleaser())
      }

      if (deadlineMs !== undefined) {
        const remaining = deadlineMs - Date.now()
        if (remaining <= 0) {
          settled = true
          reject(new NetworkError('TIMEOUT', 'Request timed out waiting for concurrency slot'))
          return
        }
        timer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          reject(new NetworkError('TIMEOUT', 'Request timed out waiting for concurrency slot'))
        }, remaining)
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      this.queue.push(grant)
    })
  }

  private createReleaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active -= 1
      const next = this.queue.shift()
      if (next) next()
    }
  }
}

function normalizeHeaders(
  input: Record<string, string> | undefined,
  defaultUa: string,
): Record<string, string> {
  const result: Record<string, string> = {}
  let hasUa = false
  if (input) {
    for (const [key, value] of Object.entries(input)) {
      const lower = key.toLowerCase()
      if (lower === 'accept-encoding') continue
      if (lower === 'user-agent') hasUa = true
      result[key] = value
    }
  }
  if (!hasUa) {
    result['User-Agent'] = defaultUa
  }
  result['Accept-Encoding'] = 'gzip, deflate, br, identity'
  return result
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADERS.has(key.toLowerCase())) continue
    cleaned[key] = value
  }
  return cleaned
}

export function isRedirectStatus(status: number): boolean {
  return [301, 302, 303, 307, 308].includes(status)
}

function toWebHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.set(key, value)
    }
  }
  return headers
}

async function resolveWithTimeout(
  lookup: DnsLookupFn,
  hostname: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DnsLookupEntry[]> {
  if (net.isIP(hostname) !== 0) {
    const family = net.isIP(hostname) as 4 | 6
    return [{ address: hostname, family }]
  }
  if (signal?.aborted) {
    throw new NetworkError('ABORTED', 'Request aborted during DNS lookup')
  }
  if (timeoutMs <= 0) {
    throw new NetworkError('DNS_TIMEOUT', `DNS lookup timed out for ${hostname}`)
  }

  return new Promise<DnsLookupEntry[]>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new NetworkError('ABORTED', `DNS lookup aborted for ${hostname}`))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      reject(new NetworkError('DNS_TIMEOUT', `DNS lookup timed out for ${hostname}`))
    }, timeoutMs)

    signal?.addEventListener('abort', onAbort, { once: true })

    Promise.resolve().then(() => lookup(hostname, { all: true }))
      .then((entries) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(entries)
      })
      .catch((error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(new NetworkError('DNS_ERROR', `DNS lookup failed for ${hostname}`, { cause: error }))
      })
  })
}

function validateDnsEntries(entries: DnsLookupEntry[], url: string): DnsLookupEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new NetworkError('DNS_ERROR', 'DNS lookup returned no addresses', { url })
  }
  for (const entry of entries) {
    const family = net.isIP(entry?.address ?? '')
    if (!entry || (family !== 4 && family !== 6) || entry.family !== family || !isPublicIpAddress(entry.address)) {
      throw new NetworkError('SSRF_BLOCKED', 'DNS resolved to an unsafe IP address', { url })
    }
  }
  return entries.map(({ address, family }) => ({ address, family }))
}

export class SafeHttpClient implements HttpClient {
  private readonly timeoutMs: number
  private readonly dnsTimeoutMs: number
  private readonly maxRedirects: number
  private readonly maxBytes: number
  private readonly userAgent: string
  private readonly lookup: DnsLookupFn
  private readonly httpRequest: RequestFn
  private readonly httpsRequest: RequestFn
  private readonly gate: ConcurrencyGate

  constructor(options: SafeHttpClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.dnsTimeoutMs = options.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.userAgent = options.userAgent ?? DEFAULT_UA
    this.lookup = options.lookup ?? ((host, opts) => dns.promises.lookup(host, opts) as Promise<DnsLookupEntry[]>)
    this.httpRequest = options.httpRequest ?? http.request
    this.httpsRequest = options.httpsRequest ?? https.request
    this.gate = new ConcurrencyGate(Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY))
  }

  async request(url: string, options: HttpOptions = {}): Promise<HttpResult> {
    const totalTimeoutMs = options.timeoutMs ?? this.timeoutMs
    const maxBytes = options.maxBytes ?? this.maxBytes
    const followRedirects = options.followRedirects ?? true
    const deadlineMs = Date.now() + totalTimeoutMs
    const signal = options.signal

    const release = await this.gate.acquire(signal, deadlineMs)
    try {
      let currentUrl = url
      let currentMethod = options.method ?? 'GET'
      let currentBody = options.body
      let currentHeaders = normalizeHeaders(options.headers, this.userAgent)
      let currentOrigin: string | null = null
      const visited = new Set<string>()

      for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
        const target = validateSafeUrl(currentUrl, options.allowedHosts)
        if (currentOrigin !== null && currentOrigin !== target.origin) {
          currentHeaders = stripCrossOriginHeaders(currentHeaders)
        }
        currentOrigin = target.origin

        const canonicalHref = target.parsed.href
        if (visited.has(canonicalHref)) {
          throw new NetworkError('REDIRECT_LOOP', 'Redirect loop detected', { url: canonicalHref })
        }
        visited.add(canonicalHref)

        const result = await this.executeSingleHop(target, {
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          maxBytes,
          deadlineMs,
          signal,
        })

        const isRedirect = isRedirectStatus(result.status)
        const location = result.headers.get('location')
        if (!followRedirects || !isRedirect || !location) {
          return result
        }

        if (hop >= this.maxRedirects) {
          throw new NetworkError('TOO_MANY_REDIRECTS', `Exceeded maximum redirects (${this.maxRedirects})`, {
            url: canonicalHref,
            status: result.status,
          })
        }

        let nextHref: string
        try {
          nextHref = new URL(location, canonicalHref).href
        } catch (error) {
          throw new NetworkError('INVALID_URL', 'Invalid redirect Location header', {
            url: canonicalHref,
            cause: error,
          })
        }

        if (currentMethod === 'POST' && [301, 302, 303].includes(result.status)) {
          currentMethod = 'GET'
          currentBody = undefined
          for (const key of Object.keys(currentHeaders)) {
            if (['content-length', 'content-type', 'transfer-encoding'].includes(key.toLowerCase())) delete currentHeaders[key]
          }
        }

        currentUrl = nextHref
      }

      throw new NetworkError('TOO_MANY_REDIRECTS', 'Exceeded maximum redirects', { url })
    } finally {
      release()
    }
  }

  async text(url: string, options: HttpOptions = {}): Promise<string> {
    const result = await this.request(url, options)
    if (result.status >= 400) {
      throw new NetworkError('HTTP_ERROR', `HTTP ${result.status}`, {
        url: result.url,
        status: result.status,
      })
    }
    return result.body.toString('utf8')
  }

  async json<T>(url: string, options: HttpOptions = {}): Promise<T> {
    const bodyText = await this.text(url, options)
    try {
      return JSON.parse(bodyText) as T
    } catch (error) {
      throw new NetworkError('NETWORK_ERROR', 'Failed to parse JSON response', {
        url,
        cause: error,
      })
    }
  }

  private async executeSingleHop(
    target: ParsedSafeUrl,
    params: {
      method: 'GET' | 'HEAD' | 'POST'
      headers: Record<string, string>
      body?: string
      maxBytes: number
      deadlineMs: number
      signal?: AbortSignal
    },
  ): Promise<HttpResult> {
    const remainingBeforeDns = params.deadlineMs - Date.now()
    if (remainingBeforeDns <= 0) {
      throw new NetworkError('TIMEOUT', 'Request timed out', { url: target.parsed.href })
    }

    const dnsBudget = Math.min(this.dnsTimeoutMs, remainingBeforeDns)
    const rawEntries = await resolveWithTimeout(this.lookup, target.hostname, dnsBudget, params.signal)
    const validatedEntries = validateDnsEntries(rawEntries, target.parsed.href)

    const pinnedLookup: NonNullable<http.RequestOptions['lookup']> = (
      _hostname: string,
      lookupOptions: number | dns.LookupOptions,
      callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
    ) => {
      const family = typeof lookupOptions === 'number' ? lookupOptions : lookupOptions?.family
      const all = typeof lookupOptions === 'object' && Boolean(lookupOptions?.all)
      const candidates = validatedEntries.filter((entry) => !family || entry.family === family)
      if (candidates.length === 0) {
        callback(new Error('No validated address for requested family') as NodeJS.ErrnoException, '')
        return
      }
      if (all) {
        callback(null, candidates)
      } else {
        callback(null, candidates[0].address, candidates[0].family)
      }
    }

    const remainingMs = params.deadlineMs - Date.now()
    if (remainingMs <= 0) {
      throw new NetworkError('TIMEOUT', 'Request timed out', { url: target.parsed.href })
    }
    if (params.signal?.aborted) {
      throw new NetworkError('ABORTED', 'Request aborted', { url: target.parsed.href })
    }

    const requestHeaders: Record<string, string> = { ...params.headers }
    let bodyBuffer: Buffer | undefined
    if (params.body !== undefined && params.method === 'POST') {
      bodyBuffer = Buffer.from(params.body, 'utf8')
      const hasLength = Object.keys(requestHeaders).some((k) => k.toLowerCase() === 'content-length')
      if (!hasLength) {
        requestHeaders['Content-Length'] = String(bodyBuffer.byteLength)
      }
    }

    return new Promise<HttpResult>((resolve, reject) => {
      let settled = false
      let req: http.ClientRequest | undefined

      const cleanup = () => {
        clearTimeout(timer)
        params.signal?.removeEventListener('abort', onAbort)
      }

      const fail = (error: NetworkError) => {
        if (settled) return
        settled = true
        cleanup()
        req?.destroy()
        reject(error)
      }

      const succeed = (result: HttpResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }

      const onAbort = () => {
        fail(new NetworkError('ABORTED', 'Request aborted', { url: target.parsed.href }))
      }

      const timer = setTimeout(() => {
        fail(new NetworkError('TIMEOUT', 'Request timed out', { url: target.parsed.href }))
      }, remainingMs)

      params.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        const send = target.parsed.protocol === 'https:' ? this.httpsRequest : this.httpRequest
        req = send(
          target.parsed,
          {
            method: params.method,
            headers: requestHeaders,
            agent: false,
            lookup: pinnedLookup,
            timeout: remainingMs,
          },
          (res) => {
            const status = res.statusCode ?? 0
            const webHeaders = toWebHeaders(res.headers)
            if (params.method === 'HEAD' || (isRedirectStatus(status) && webHeaders.has('location'))) {
              res.destroy()
              succeed({
                url: target.parsed.href,
                status,
                headers: webHeaders,
                body: Buffer.alloc(0),
              })
              return
            }

            const contentEncoding = (webHeaders.get('content-encoding') ?? '').trim().toLowerCase()
            const encodings = contentEncoding
              ? contentEncoding.split(',').map((item) => item.trim()).filter(Boolean)
              : []
            const supportedEncodings = new Set(['identity', 'gzip', 'x-gzip', 'deflate', 'br'])
            if (encodings.some((enc) => !supportedEncodings.has(enc))) {
              res.destroy()
              fail(
                new NetworkError(
                  'UNSUPPORTED_ENCODING',
                  `Unsupported Content-Encoding: ${contentEncoding}`,
                  { url: target.parsed.href, status },
                ),
              )
              return
            }

            const declaredLength = Number(webHeaders.get('content-length') ?? '')
            if (Number.isFinite(declaredLength) && declaredLength > params.maxBytes) {
              res.destroy()
              fail(
                new NetworkError(
                  'RESPONSE_TOO_LARGE',
                  `Response exceeds maxBytes (${params.maxBytes})`,
                  { url: target.parsed.href, status, bytes: declaredLength },
                ),
              )
              return
            }

            let stream: NodeJS.ReadableStream = res
            const decoders: NodeJS.ReadWriteStream[] = []
            try {
              for (let idx = encodings.length - 1; idx >= 0; idx -= 1) {
                const enc = encodings[idx]
                if (enc === 'identity') continue
                const decoder = enc === 'br'
                  ? zlib.createBrotliDecompress()
                  : enc === 'deflate'
                    ? zlib.createInflate()
                    : zlib.createGunzip()
                decoders.push(decoder)
                stream = stream.pipe(decoder)
              }
            } catch (error) {
              res.destroy()
              fail(new NetworkError('NETWORK_ERROR', 'Failed to initialize response decoder', { url: target.parsed.href, status, cause: error }))
              return
            }

            const destroyStreams = () => {
              res.destroy()
              for (const decoder of decoders) {
                if ('destroy' in decoder && typeof decoder.destroy === 'function') decoder.destroy()
              }
            }

            for (const decoder of decoders) {
              decoder.on('error', (error: Error) => {
                destroyStreams()
                fail(new NetworkError('NETWORK_ERROR', error.message || 'Response decompression failed', { url: target.parsed.href, status, cause: error }))
              })
            }

            const chunks: Buffer[] = []
            let totalBytes = 0
            stream.on('data', (chunk: Buffer | string) => {
              if (settled) return
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              totalBytes += buf.byteLength
              if (totalBytes > params.maxBytes) {
                destroyStreams()
                fail(
                  new NetworkError(
                    'RESPONSE_TOO_LARGE',
                    `Response exceeded maxBytes (${params.maxBytes})`,
                    { url: target.parsed.href, status, bytes: totalBytes },
                  ),
                )
                return
              }
              chunks.push(buf)
            })

            stream.on('end', () => {
              succeed({
                url: target.parsed.href,
                status,
                headers: webHeaders,
                body: Buffer.concat(chunks, totalBytes),
              })
            })

            res.on('error', (error) => {
              fail(
                new NetworkError('NETWORK_ERROR', 'Response stream error', {
                  url: target.parsed.href,
                  cause: error,
                }),
              )
            })
          },
        )

        req.on('timeout', () => {
          fail(new NetworkError('TIMEOUT', 'Request timed out', { url: target.parsed.href }))
        })

        req.on('error', (error) => {
          if (error instanceof NetworkError) {
            fail(error)
          } else {
            fail(
              new NetworkError('NETWORK_ERROR', 'HTTP request failed', {
                url: target.parsed.href,
                cause: error,
              }),
            )
          }
        })

        if (settled) {
          req.destroy()
          return
        }

        if (bodyBuffer) {
          req.end(bodyBuffer)
        } else {
          req.end()
        }
      } catch (error) {
        if (error instanceof NetworkError) {
          fail(error)
        } else {
          fail(
            new NetworkError('NETWORK_ERROR', 'Failed to dispatch HTTP request', {
              url: target.parsed.href,
              cause: error,
            }),
          )
        }
      }
    })
  }
}
