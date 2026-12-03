import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BiliAuth } from '../../../src/core/bilibili/auth.js'
import { CredentialStore } from '../../../src/core/bilibili/credentials.js'
import { signWbi, WbiClient } from '../../../src/core/bilibili/wbi.js'
import type { HttpClient, HttpOptions } from '../../../src/types.js'

const img = '7cd084941338484aae1ad9425b84077c'
const sub = '4932caff0ff746eab6f01bf08b70ac45'
const empty = { cookie: null, refreshToken: null }
const old = { cookie: 'SESSDATA=old; bili_jct=oldCsrf; DedeUserID=42', refreshToken: 'oldToken' }
const fresh = ['SESSDATA=new%2Craw%25', 'bili_jct=newCsrf', 'DedeUserID=42']
let root: string
const storage = { dir: async () => root }
beforeEach(async () => {
  const output = resolve('test/output')
  await mkdir(output, { recursive: true })
  root = await mkdtemp(join(output, 'subx-auth-'))
})
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

function passport(data: unknown, fields: string[] = [], code = 0) {
  const headers = new Headers()
  for (const field of fields) headers.append('Set-Cookie', `${field}; Path=/; HttpOnly`)
  return { url: 'https://passport.bilibili.com', body: Buffer.from(JSON.stringify({ data, code })), headers, status: 200 }
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function transport(signal: AbortSignal) {
  const jsonResponse = vi.fn<HttpClient['json']>()
  return {
    request: vi.fn<HttpClient['request']>(async (url, options) => {
      expect(options?.allowedHosts).toEqual(['passport.bilibili.com'])
      expect(new URL(url).hostname).toBe('passport.bilibili.com')
      expect(options?.signal).toBe(signal)
      if (url.endsWith('/cookie/info?csrf=oldCsrf')) return passport({ refresh: true, timestamp: 1702204169000 })
      if (url.endsWith('/cookie/refresh')) {
        expect(options?.headers?.Cookie).toBe(old.cookie)
        expect(options?.method).toBe('POST')
        expect(Object.fromEntries(new URLSearchParams(options?.body))).toEqual({ csrf: 'oldCsrf', refresh_csrf: 'proof', source: 'main_web', refresh_token: 'oldToken' })
        return passport({ refresh_token: 'newToken' }, fresh)
      }
      throw new Error('Unexpected passport request')
    }),
    text: vi.fn(async (url: string, options?: HttpOptions) => {
      expect(url).toMatch(/^https:\/\/www\.bilibili\.com\/correspond\/1\/[a-f0-9]{256}$/)
      expect(options?.allowedHosts).toEqual(['www.bilibili.com'])
      expect(options?.signal).toBe(signal)
      return '<div id="1-name">proof</div>'
    }),
    jsonResponse,
    json: async <T>(url: string, options?: HttpOptions) => await jsonResponse(url, options) as T,
  }
}

describe('WBI', () => {
  it('matches a fixed signature and preserves RFC query encoding', () => {
    expect(signWbi({ foo: '114', bar: '514', baz: 1919810 }, img, sub, 1702204169))
      .toBe('bar=514&baz=1919810&foo=114&wts=1702204169&w_rid=6149fdadf571698ca7e6a567265cd0ee')
    expect(signWbi({ 'a!': "中 +/!'()*" }, img, sub, 1)).toMatch(/^a%21=%E4%B8%AD%20%2B%2F&wts=1&w_rid=/)
  })
  it('coalesces nav requests and expires keys after six hours', async () => {
    const { signal } = new AbortController()
    const http = transport(signal)
    http.jsonResponse.mockResolvedValue({ code: -101, data: { wbi_img: { img_url: `https://i0.hdslb.com/${img}.png`, sub_url: `https://i0.hdslb.com/${sub}.png` } } })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1702204169000)
    const wbi = new WbiClient(http, async () => '', signal)
    await Promise.all([wbi.sign({}), wbi.sign({})])
    clock.mockReturnValue(1702204169000 + 6 * 3600_000 - 1)
    await wbi.sign({})
    expect(http.jsonResponse).toHaveBeenCalledTimes(1)
    expect(http.jsonResponse).toHaveBeenCalledWith('https://api.bilibili.com/x/web-interface/nav', expect.objectContaining({ allowedHosts: ['api.bilibili.com'], signal }))
    clock.mockReturnValue(1702204169000 + 6 * 3600_000)
    await wbi.sign({})
    expect(http.jsonResponse).toHaveBeenCalledTimes(2)
  })
})

it('preserves login across reload, resets on explicit config changes and rejects stale revisions across stores', async () => {
  const store = new CredentialStore(storage, empty)
  const { revision } = await store.snapshot()
  await store.replace(old)
  const reload = new CredentialStore(storage, empty)
  expect(await reload.get()).toEqual(old)
  expect(await reload.save(revision, { refreshToken: 'stale' })).toBe(false)
  const configured = { ...old, refreshToken: 'explicitToken' }
  const override = new CredentialStore(storage, configured)
  expect(await override.get()).toEqual(configured)
  await override.replace(old)
  expect(await new CredentialStore(storage, configured).get()).toEqual(old)
  expect(await new CredentialStore(storage, empty).get()).toEqual(empty)
})

it('decodes QR status and keeps raw escaped callback and header cookie values', async () => {
  const { signal } = new AbortController()
  const http = transport(signal)
  const store = new CredentialStore(storage, empty)
  const auth = new BiliAuth(http, store, signal)
  http.request.mockResolvedValueOnce(passport({ url: 'https://example.org/qr', qrcode_key: 'a+b' }))
  expect(await auth.generateQr()).toEqual({ url: 'https://example.org/qr', key: 'a+b' })
  for (const [code, status] of [[86101, 'waiting'], [86090, 'scanned'], [86038, 'expired']]) {
    http.request.mockResolvedValueOnce(passport({ code }))
    expect(await auth.pollQr('a+b')).toBe(status)
  }
  expect(await store.get()).toEqual(empty)
  expect(http.request.mock.calls.at(-1)?.[0]).toBe('https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=a%2Bb')
  http.request.mockResolvedValueOnce(passport({ code: 0, url: 'https://passport.bilibili.com/?SESSDATA=a%2Cb%252F+c&bili_jct=jct&gourl=else', refresh_token: 'qrToken' }))
  expect(await auth.pollQr('key')).toBe('success')
  expect(await store.get()).toEqual({ cookie: 'SESSDATA=a%2Cb%252F+c; bili_jct=jct', refreshToken: 'qrToken' })
  http.request.mockResolvedValueOnce(passport({ code: 0 }, ['bili_jct=partial']))
  await expect(auth.pollQr('key')).rejects.toThrow('session cookies')
  expect((await store.get()).refreshToken).toBe('qrToken')
  http.request.mockResolvedValueOnce(passport({ code: 0, refresh_token: 'headerToken' }, fresh))
  expect(await auth.pollQr('key')).toBe('success')
  expect((await store.get()).cookie).toBe(fresh.join('; '))
})

it('persists rotation before confirm and resumes only the pending confirm after restart', async () => {
  const { signal } = new AbortController()
  const http = transport(signal)
  const now = 1702204169000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const store = new CredentialStore(storage, old)
  const route = http.request.getMockImplementation()!
  http.request.mockImplementation(async (url, options) => {
    if (!url.endsWith('/confirm/refresh')) return route(url, options)
    expect(await new CredentialStore(storage, old).snapshot()).toMatchObject({ cookie: fresh.join('; '), refreshToken: 'newToken', pendingConfirmToken: 'oldToken' })
    expect(options?.headers?.Cookie).toBe(fresh.join('; '))
    expect(options?.body).toBe('csrf=newCsrf&refresh_token=oldToken')
    return passport(null, [], -1)
  })
  await expect(new BiliAuth(http, store, signal).refresh()).rejects.toThrow('rejected')
  expect((await store.snapshot()).nextCheckAt).toBe(now + 3600_000)
  const restart = new BiliAuth(http, new CredentialStore(storage, old), signal)
  http.request.mockClear().mockResolvedValue(passport(null))
  await restart.refresh()
  expect(http.request).not.toHaveBeenCalled()
  clock.mockReturnValue(now + 3600_000)
  await restart.refresh()
  expect(http.request).toHaveBeenCalledTimes(1)
  expect(http.request.mock.calls[0][0]).toMatch(/\/confirm\/refresh$/)
  expect(await store.snapshot()).toMatchObject({ pendingConfirmToken: null, nextCheckAt: now + 25 * 3600_000 })
})

it('discards an in-flight refresh response after another account logs in', async () => {
  const { signal } = new AbortController()
  const http = transport(signal)
  const route = http.request.getMockImplementation()!
  const entered = gate()
  const release = gate()
  http.request.mockImplementation(async (url, options) => {
    if (url.endsWith('/cookie/refresh')) { entered.resolve(); await release.promise }
    if (url.includes('/qrcode/poll?')) return passport({ code: 0, refresh_token: 'otherToken' }, ['SESSDATA=other', 'bili_jct=other', 'DedeUserID=123'])
    return route(url, options)
  })
  const store = new CredentialStore(storage, old)
  const auth = new BiliAuth(http, store, signal)
  const refresh = auth.refresh()
  await entered.promise
  expect(await auth.pollQr('other')).toBe('success')
  const login = await store.snapshot()
  release.resolve()
  await refresh
  expect(await store.snapshot()).toEqual(login)
  expect(http.request.mock.calls.some(([url]) => url.endsWith('/confirm/refresh'))).toBe(false)
})

it('rejects a refresh for another UID without replacing the saved credentials', async () => {
  const { signal } = new AbortController()
  const http = transport(signal)
  http.request.mockResolvedValueOnce(passport({ refresh: true, timestamp: 1702204169000 }))
    .mockResolvedValueOnce(passport({ refresh_token: 'wrongToken' }, ['SESSDATA=new', 'bili_jct=new', 'DedeUserID=999']))
  const store = new CredentialStore(storage, old)
  await expect(new BiliAuth(http, store, signal).refresh()).rejects.toThrow('Invalid Bilibili refresh credentials')
  expect(await store.get()).toEqual(old)
  expect(http.request).toHaveBeenCalledTimes(2)
})

it('settles a replacement started before storage is ready', async () => {
  const opened = gate()
  const store = new CredentialStore({ dir: async () => { await opened.promise; return root } }, empty)
  let completed = false
  const replacement = store.replace(old).then(() => { completed = true })
  const settled = store.settled()
  opened.resolve()
  await settled
  expect(completed).toBe(true)
  await replacement
})

it('retains pending confirmation on abort and does not apply failure backoff', async () => {
  const controller = new AbortController()
  const http = transport(controller.signal)
  const store = new CredentialStore(storage, old)
  const entered = gate()
  const release = gate()
  const route = http.request.getMockImplementation()!
  http.request.mockImplementation(async (url, options) => {
    if (!url.endsWith('/confirm/refresh')) return route(url, options)
    entered.resolve()
    await release.promise
    return passport(null)
  })
  const refresh = new BiliAuth(http, store, controller.signal).refresh()
  await entered.promise
  controller.abort()
  release.resolve()
  await expect(refresh).rejects.toMatchObject({ name: 'AbortError' })
  expect(await store.snapshot()).toMatchObject({ refreshToken: 'newToken', pendingConfirmToken: 'oldToken', nextCheckAt: 0 })
})
