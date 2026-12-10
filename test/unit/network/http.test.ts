import http from 'node:http'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import zlib from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SafeHttpClient, isPublicIpAddress, validateSafeUrl, type RequestFn, type SafeHttpClientOptions } from '../../../src/core/http.js'

const ipv4 = { address: '8.8.8.8', family: 4 as const }
const ipv6 = { address: '2606:4700:4700::1111', family: 6 as const }
type Reply = { status?: number; headers?: Record<string, string>; chunks?: string[]; hang?: boolean }
function transport(replies: Reply[], options: SafeHttpClientOptions = {}) {
  const requests: { url: string; options: http.RequestOptions; end: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }[] = []
  const responses: PassThrough[] = []
  const send: RequestFn = (url, opts, callback) => {
    const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
    const reply = replies[requests.length]
    requests.push({ url: String(url), options: opts, end: req.end, destroy: req.destroy })
    req.end.mockImplementation(() => queueMicrotask(() => {
      const stream = Object.assign(new PassThrough(), { statusCode: reply.status ?? 200, headers: reply.headers ?? {} })
      responses.push(stream)
      callback!(stream as unknown as http.IncomingMessage)
      for (const chunk of reply.chunks ?? []) stream.write(chunk)
      if (!reply.hang) stream.end()
    }))
    return req as unknown as http.ClientRequest
  }
  const lookup = vi.fn(async () => [ipv4, ipv6])
  const client = new SafeHttpClient({ httpRequest: send, httpsRequest: send, lookup, ...options })
  return { client, requests, responses, lookup }
}
afterEach(() => vi.useRealTimers())

describe('public address policy', () => {
  it.each(['127.1', '0.0.0.0', '10.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '169.254.1.1', '198.18.0.2',
    '192.0.2.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fe80::1',
    'fe80::1%en0', 'fec0::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.1.1.1', '64:ff9b::808:808', '2001:db8::1', '2002::1', '3fff::1', 'bad'])('rejects %s', ip => {
    expect(isPublicIpAddress(ip)).toBe(false)
  })
  it.each([ipv4.address, ipv6.address, '::ffff:8.8.8.8'])('accepts %s', ip => expect(isPublicIpAddress(ip)).toBe(true))
  it.each(['ftp://example.org/x', 'https://user@example.org/', 'http://example.org:443/', 'https://example.org:81/', 'http://127.1/', 'http://[::1]/'])('rejects URL %s', url => {
    expect(() => validateSafeUrl(url)).toThrow(expect.objectContaining({ code: 'SSRF_BLOCKED' }))
  })
  it.each([[ipv4, { address: '::1', family: 6 }], [{ address: '172.20.0.1', family: 4 }, ipv6], [{ address: ipv4.address, family: 6 }]])('rejects the entire DNS answer before dispatch', async (...entries) => {
    const { client, requests } = transport([], { lookup: vi.fn().mockResolvedValue(entries) })
    await expect(client.request('https://a.test/path')).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
    expect(requests).toHaveLength(0)
  })
  it('feeds the verified answer into a native socket and stops before TCP connect', async () => {
    const lookup = vi.fn().mockResolvedValueOnce([ipv4]).mockRejectedValue(new Error('unexpected second resolution'))
    const observed: unknown[][] = []
    const send: RequestFn = (url, options, callback) => {
      // Delay delivery until the ClientRequest has assigned its actual net.Socket.
      let deliver!: () => void
      const req = http.request(url, { ...options, lookup: (host, opts, done) => {
        deliver = () => options.lookup!(host, opts, done)
      } }, callback)
      req.once('socket', socket => {
        socket.once('lookup', (err, address, family, host) => {
          observed.push([err, address, family, host])
          socket.destroy(new Error('offline test boundary'))
        })
        deliver()
      })
      return req
    }
    const client = new SafeHttpClient({ lookup, httpRequest: send })
    await expect(client.request('http://pin.test/path')).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
    expect(observed).toEqual([[null, ipv4.address, ipv4.family, 'pin.test']])
    expect(lookup.mock.calls).toEqual([['pin.test', { all: true }]])
  })
})

describe('redirects and streaming', () => {
  it('resolves relative locations, preserves same-origin credentials, strips them permanently on origin change', async () => {
    const { client, requests, lookup } = transport([
      { status: 307, headers: { location: '../same' } }, { status: 302, headers: { location: 'https://b.test/other' } },
      { status: 308, headers: { location: 'https://a.test/end' } }, { chunks: ['done'] },
    ])
    const headers = { cOoKiE: 'session=test', Authorization: 'sample', 'Proxy-Authorization': 'sample', Cookie2: 'sample', 'Content-Length': '4', 'Content-Type': 'text/plain', Accept: 'text/plain' }
    expect(await client.text('https://a.test/start/path', { method: 'POST', headers, body: 'data' })).toBe('done')
    expect(requests.map(r => [r.url, r.options.method])).toEqual([
      ['https://a.test/start/path', 'POST'], ['https://a.test/same', 'POST'], ['https://b.test/other', 'GET'], ['https://a.test/end', 'GET'],
    ])
    expect(requests[1].options.headers).toMatchObject(headers)
    expect(requests[1].end.mock.calls[0][0].toString()).toBe('data')
    for (const r of requests.slice(2)) {
      expect(r.options.headers).toEqual({ Accept: 'text/plain', 'User-Agent': expect.any(String), 'Accept-Encoding': 'gzip, deflate, br, identity' })
      expect(r.end.mock.calls[0]).toEqual([])
    }
    expect(lookup).toHaveBeenCalledTimes(4)
  })
  it('rechecks DNS even on a relative redirect', async () => {
    const lookup = vi.fn().mockResolvedValueOnce([ipv4]).mockResolvedValueOnce([ipv4, { address: '::1', family: 6 }])
    const { client, requests } = transport([{ status: 302, headers: { location: '/next' } }], { lookup })
    await expect(client.request('https://a.test/', { allowedHosts: ['a.test'] })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
    expect(requests).toHaveLength(1)
  })
  it('rejects a redirect outside an exact allowlist before lookup', async () => {
    const { client, lookup } = transport([{ status: 302, headers: { location: 'https://a.test.other/' } }])
    await expect(client.request('https://a.test/', { allowedHosts: ['a.test'] })).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' })
    expect(lookup).toHaveBeenCalledTimes(1)
  })
  it('detects fragment-only loops and enforces hop limits', async () => {
    for (const [location, maxRedirects, code] of [['#top', 2, 'REDIRECT_LOOP'], ['/next', 0, 'TOO_MANY_REDIRECTS']] as const) {
      const { client, requests } = transport([{ status: 301, headers: { location } }], { maxRedirects })
      await expect(client.request('https://a.test/')).rejects.toMatchObject({ code })
      expect(requests).toHaveLength(1)
    }
  })
  it.each([{ headers: { 'content-length': '5' } }, { chunks: ['é', 'abc'] }])('stops oversized responses', async reply => {
    const { client, responses, requests } = transport([reply])
    await expect(client.request('https://a.test/', { maxBytes: 4 })).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE', bytes: 5 })
    expect(responses[0].destroyed).toBe(true)
    expect(requests[0].destroy).toHaveBeenCalled()
  })
  it('returns exactly the byte limit, decodes gzip/br/deflate, and rejects unsupported encodings or zip bombs', async () => {
    const gz = zlib.gzipSync(Buffer.from('hello gzip'))
    const br = zlib.brotliCompressSync(Buffer.from('hello br'))
    const def = zlib.deflateSync(Buffer.from('hello deflate'))
    const bomb = zlib.gzipSync(Buffer.from('0123456789'))
    const { client } = transport([
      { chunks: ['é', 'ab'] },
      { headers: { 'content-encoding': 'gzip' }, chunks: [gz] },
      { headers: { 'content-encoding': 'br' }, chunks: [br] },
      { headers: { 'content-encoding': 'deflate' }, chunks: [def] },
      { headers: { 'content-encoding': 'gzip' }, chunks: [bomb] },
      { headers: { 'content-encoding': 'zstd' } },
    ])
    expect(await client.text('https://a.test/', { maxBytes: 4 })).toBe('éab')
    expect(await client.text('https://a.test/')).toBe('hello gzip')
    expect(await client.text('https://a.test/')).toBe('hello br')
    expect(await client.text('https://a.test/')).toBe('hello deflate')
    await expect(client.text('https://a.test/', { maxBytes: 4 })).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' })
    await expect(client.text('https://a.test/')).rejects.toMatchObject({ code: 'UNSUPPORTED_ENCODING' })
  })
  it('closes unconsumed redirect streams and accepts HEAD metadata larger than maxBytes', async () => {
    const { client, responses, requests } = transport([{ status: 303, headers: { location: '/next' }, hang: true },
      { headers: { 'content-length': '999999', 'content-encoding': 'gzip' } }])
    expect((await client.request('https://a.test/', { method: 'HEAD', maxBytes: 1 })).body.length).toBe(0)
    expect(responses[0].destroyed).toBe(true)
    expect(requests[1].options.method).toBe('HEAD')
  })
})

describe('deadlines and cancellation', () => {
  it('bounds DNS lookup and releases the slot after timeout', async () => {
    vi.useFakeTimers()
    const lookup = vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue([ipv4])
    const { client } = transport([{ chunks: ['ok'] }], { dnsTimeoutMs: 25, lookup, maxConcurrency: 1 })
    const rejected = expect(client.request('https://a.test/')).rejects.toMatchObject({ code: 'DNS_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(25)
    await rejected
    expect(await client.text('https://a.test/')).toBe('ok')
  })
  it('aborts DNS, including a late answer, without dispatching', async () => {
    let finish!: (entries: typeof ipv4[]) => void
    const answers = new Promise<typeof ipv4[]>(resolve => { finish = resolve })
    const lookup = vi.fn(() => answers)
    const { client, requests } = transport([], { lookup })
    const controller = new AbortController()
    const result = client.request('https://a.test/', { signal: controller.signal })
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce())
    controller.abort()
    finish([ipv4])
    await expect(result).rejects.toMatchObject({ code: 'ABORTED' })
    expect(requests).toHaveLength(0)
  })
  it('cancels queued and streaming requests independently, then admits the next waiter', async () => {
    const { client, requests } = transport([{ hang: true }, { chunks: ['next'] }], { maxConcurrency: 1 })
    const active = new AbortController(), queued = new AbortController()
    const first = client.request('https://a.test/', { signal: active.signal })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    const second = client.request('https://b.test/', { signal: queued.signal })
    const third = client.text('https://c.test/')
    queued.abort()
    await expect(second).rejects.toMatchObject({ code: 'ABORTED' })
    expect(requests).toHaveLength(1)
    active.abort()
    await expect(first).rejects.toMatchObject({ code: 'ABORTED' })
    expect(await third).toBe('next')
    expect(requests.map(r => r.url)).toEqual(['https://a.test/', 'https://c.test/'])
  })
  it('includes queue time and incomplete response bodies in request deadlines', async () => {
    vi.useFakeTimers()
    const { client, requests } = transport([{ hang: true }], { maxConcurrency: 1 })
    const first = expect(client.request('https://a.test/', { timeoutMs: 50 })).rejects.toMatchObject({ code: 'TIMEOUT' })
    const second = expect(client.request('https://b.test/', { timeoutMs: 10 })).rejects.toMatchObject({ code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(10)
    await second
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(40)
    await first
    expect(requests[0].destroy).toHaveBeenCalledOnce()
  })
})
