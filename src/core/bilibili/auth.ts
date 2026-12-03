import { constants, publicEncrypt } from 'node:crypto'
import type { HttpClient, HttpOptions } from '../../types.js'
import type { CredentialSnapshot, CredentialStore } from './credentials.js'

const passport = 'passport.bilibili.com'
const base = `https://${passport}/x/passport-login/web`
const hour = 3600_000
const refreshKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDLgd2OAkcGVtoE3ThUREbio0Eg
Uc/prcajMKXvkCKFCWhJYJcLkcM2DKKcSeFpD/j6Boy538YXnR6VhcuUJOhH2x71
nzPjfdTcqMz7djHum0qSZA0AyCBDABUqCrfNgCiJ00Ra7GmRj+YCK1NJEuewlb40
JNrRuoEUXpabUzGB8QIDAQAB
-----END PUBLIC KEY-----`
const queryCookies = new Set(['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'])
type QrStatus = 'waiting' | 'scanned' | 'expired' | 'success'

function cookies(fields: string[]): Map<string, string> {
  const result = new Map<string, string>()
  for (const field of fields) {
    const match = /^([\w.-]+)=([\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*)$/.exec(field.trim())
    if (match) result.set(match[1], match[2])
  }
  return result
}

function requireSession(values: Map<string, string>) {
  if (!values.get('SESSDATA') || !values.get('bili_jct')) throw new Error('Missing Bilibili session cookies')
  return values.get('bili_jct')!
}

function issuedCookie(headers: Headers, redirect?: string): string {
  // URLSearchParams would decode percent escapes and convert literal plus signs.
  const values = redirect ? cookies(new URL(redirect).search.slice(1).split('&')) : new Map<string, string>()
  for (const name of values.keys()) if (!queryCookies.has(name)) values.delete(name)
  for (const [name, value] of cookies(headers.getSetCookie().map(line => line.split(';', 1)[0]))) values.set(name, value)
  requireSession(values)
  return Array.from(values, ([key, value]) => `${key}=${value}`).join('; ')
}

export class BiliAuth {
  private refreshing?: Promise<void>
  constructor(private readonly http: HttpClient, private readonly credentials: CredentialStore, private readonly signal?: AbortSignal) {}

  private async call<T>(path: string, cookie?: string, form?: Record<string, string>) {
    const options: HttpOptions = {
      allowedHosts: [passport], signal: this.signal, headers: cookie ? { Cookie: cookie } : {}, followRedirects: false,
    }
    if (form) {
      options.method = 'POST'
      options.headers!['Content-Type'] = 'application/x-www-form-urlencoded'
      options.body = new URLSearchParams(form).toString()
    }
    this.signal?.throwIfAborted()
    const response = await this.http.request(base + path, options)
    this.signal?.throwIfAborted()
    if (response.status !== 200) throw new Error('Bilibili passport HTTP error')
    let payload: { code: number; data: T }
    try { payload = JSON.parse(response.body.toString('utf8')) }
    catch { throw new Error('Invalid Bilibili passport response') }
    if (payload?.code !== 0) throw new Error('Bilibili passport request rejected')
    return { data: payload.data, headers: response.headers }
  }

  async generateQr(): Promise<{ url: string; key: string }> {
    const { data } = await this.call<{ url: string; qrcode_key: string }>('/qrcode/generate')
    if (!data?.url || !data.qrcode_key) throw new Error('Invalid Bilibili QR code')
    return { url: data.url, key: data.qrcode_key }
  }

  async pollQr(key: string): Promise<QrStatus> {
    const { data, headers } = await this.call<{ code: number; url?: string; refresh_token?: string }>(`/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`)
    switch (data?.code) {
      case 86101: return 'waiting'
      case 86090: return 'scanned'
      case 86038: return 'expired'
      case 0:
        await this.credentials.replace({ cookie: issuedCookie(headers, data.url), refreshToken: data.refresh_token || null })
        return 'success'
      default: throw new Error('Unknown Bilibili QR login status')
    }
  }

  refresh(): Promise<void> {
    return this.refreshing ??= this.check().finally(() => { this.refreshing = undefined })
  }

  private async uid(cookie: string): Promise<string> {
    const uid = cookies(cookie.split(';')).get('DedeUserID')
    if (uid && /^\d+$/.test(uid)) return uid
    const nav = await this.http.json<{ code: number; data?: { mid: number } }>('https://api.bilibili.com/x/web-interface/nav', {
      allowedHosts: ['api.bilibili.com'], signal: this.signal, headers: { Cookie: cookie }, followRedirects: false,
    })
    if (nav.code !== 0 || !nav.data || !Number.isSafeInteger(nav.data.mid) || nav.data.mid <= 0) throw new Error('Unable to verify Bilibili account')
    return String(nav.data.mid)
  }

  private async check() {
    let state = await this.credentials.snapshot()
    if (!state.cookie || !state.refreshToken || state.nextCheckAt > Date.now()) return
    const cookie = state.cookie
    const oldToken = state.refreshToken
    try {
      this.signal?.throwIfAborted()
      if (!state.pendingConfirmToken) {
        const csrf = requireSession(cookies(cookie.split(';')))
        const { data } = await this.call<{ refresh: boolean; timestamp: number }>(`/cookie/info?csrf=${encodeURIComponent(csrf)}`, cookie)
        if (typeof data?.refresh !== 'boolean') throw new Error('Invalid Bilibili refresh status')
        if (!data.refresh) {
          await this.credentials.save(state.revision, { nextCheckAt: Date.now() + 24 * hour })
          return
        }
        if (!Number.isSafeInteger(data.timestamp) || data.timestamp <= 0) throw new Error('Invalid Bilibili refresh timestamp')
        const hex = publicEncrypt({ key: refreshKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(`refresh_${data.timestamp}`)).toString('hex')
        const html = await this.http.text(`https://www.bilibili.com/correspond/1/${hex}`, {
          allowedHosts: ['www.bilibili.com'], headers: { Cookie: cookie }, signal: this.signal, followRedirects: false,
        })
        const refreshCsrf = html.match(/<div\b[^>]*\sid=["']1-name["'][^>]*>\s*([^<\s]+)\s*<\/div>/i)?.[1]
        if (!refreshCsrf) throw new Error('Missing Bilibili refresh CSRF')
        const oldUid = await this.uid(cookie)
        if ((await this.credentials.snapshot()).revision !== state.revision) return
        const issued = await this.call<{ refresh_token: string; url?: string }>('/cookie/refresh', cookie, {
          csrf, refresh_csrf: refreshCsrf, source: 'main_web', refresh_token: oldToken,
        })
        const newCookie = issuedCookie(issued.headers, issued.data?.url)
        if (!issued.data?.refresh_token || await this.uid(newCookie) !== oldUid) throw new Error('Invalid Bilibili refresh credentials')
        this.signal?.throwIfAborted()
        const patch = { cookie: newCookie, refreshToken: issued.data.refresh_token, pendingConfirmToken: oldToken, nextCheckAt: 0 }
        if (!await this.credentials.save(state.revision, patch)) return
        state = { ...state, ...patch, revision: state.revision + 1 }
      }
      await this.confirm(state)
    } catch (error) {
      if (!this.signal?.aborted) await this.credentials.save(state.revision, { nextCheckAt: Date.now() + hour })
      throw error
    }
  }

  private async confirm(state: CredentialSnapshot) {
    if ((await this.credentials.snapshot()).revision !== state.revision) return
    const csrf = requireSession(cookies(state.cookie!.split(';')))
    await this.call('/confirm/refresh', state.cookie!, { csrf, refresh_token: state.pendingConfirmToken! })
    await this.credentials.save(state.revision, { pendingConfirmToken: null, nextCheckAt: Date.now() + 24 * hour })
  }
}
