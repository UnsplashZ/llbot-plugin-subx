import { writeFile } from 'node:fs/promises'
import type { HttpClient, HttpResult } from '../../types.js'
import { NetworkError } from '../http.js'
import { MediaDownloadError } from './cleanup.js'

export const DEFAULT_MAX_DURATION_SECONDS = 600
export const DEFAULT_MAX_FILE_SIZE_BYTES = 100 * 1024 ** 2

export function checkDuration(seconds: number, maxSeconds: number): void {
  if (seconds > maxSeconds) {
    throw new MediaDownloadError('DURATION_LIMIT', `Video duration (${seconds}s) exceeds ${maxSeconds}s`)
  }
}

export function knownDuration(seconds?: number): number | undefined {
  return seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

export function checkSize(bytes: number, maxBytes: number): void {
  if (bytes > maxBytes) throw new MediaDownloadError('FILE_SIZE_LIMIT', `Media exceeds ${maxBytes} bytes`)
}

export function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`Invalid ${name}`)
  return value
}

function httpsMediaUrl(url: string): string {
  return url.trim().replace(/^(?:http:)?\/\//i, 'https://')
}

interface MediaRequest {
  maxBytes: number
  signal: AbortSignal
  headers: Record<string, string> | ((url: string) => Record<string, string>)
}

export async function fetchMedia(
  http: HttpClient, urls: readonly string[], options: MediaRequest,
  validate?: (result: HttpResult) => void,
): Promise<HttpResult> {
  let failure: unknown = new MediaDownloadError('NO_STREAMS', 'No media download URL is available')
  for (const url of new Set(urls.map(httpsMediaUrl).filter(Boolean))) {
    options.signal.throwIfAborted()
    try {
      const { maxBytes, signal } = options
      const headers = typeof options.headers === 'function' ? options.headers(url) : options.headers
      const result = await http.request(url, { headers, maxBytes, signal, timeoutMs: 120_000 })
      options.signal.throwIfAborted()
      const { status, body } = result
      const completeRange = status === 206 && result.headers.get('content-range') === `bytes 0-${body.length - 1}/${body.length}`
      if (status !== 200 && !completeRange) throw new NetworkError('HTTP_ERROR', `Unexpected media HTTP status ${status}`, { url, status })
      checkSize(body.length, options.maxBytes)
      if (!body.length) throw new MediaDownloadError('INVALID_MEDIA', 'Empty media response')
      validate?.(result)
      return result
    } catch (error) {
      options.signal.throwIfAborted()
      failure = error instanceof NetworkError && error.code === 'RESPONSE_TOO_LARGE'
        ? new MediaDownloadError('FILE_SIZE_LIMIT', `Media exceeds ${options.maxBytes} bytes`, { cause: error })
        : error
    }
  }
  throw failure
}

export async function writeMedia(path: string, body: Buffer, signal: AbortSignal): Promise<void> {
  await writeFile(path, body, { flag: 'wx', mode: 0o600, signal })
}

export function requireMp4(body: Buffer): void {
  if (body.length < 12 || body.toString('ascii', 4, 8) !== 'ftyp') {
    throw new MediaDownloadError('INVALID_MEDIA', 'Expected an MP4 media response')
  }
}

function findBox(body: Buffer, type: string): Buffer | undefined {
  for (let offset = 0; offset + 8 <= body.length;) {
    let size = body.readUInt32BE(offset)
    let header = 8
    if (size === 1) {
      header = 16
      if (offset + header > body.length) return
      const extended = body.readBigUInt64BE(offset + 8)
      if (extended > BigInt(body.length - offset)) return
      size = Number(extended)
    } else if (size === 0) size = body.length - offset
    if (size < header || offset + size > body.length) return
    if (body.toString('ascii', offset + 4, offset + 8) === type) return body.subarray(offset + header, offset + size)
    offset += size
  }
}

// Parser metadata can omit duration. Read the bounded MP4 response's movie header as a fallback.
export function mp4Duration(body: Buffer): number | undefined {
  const movie = findBox(body, 'moov')
  const header = movie && findBox(movie, 'mvhd')
  if (!header) return
  if (header[0] === 0 && header.length >= 20) return knownDuration(header.readUInt32BE(16) / header.readUInt32BE(12))
  if (header[0] === 1 && header.length >= 32) return knownDuration(Number(header.readBigUInt64BE(24)) / header.readUInt32BE(20))
}
