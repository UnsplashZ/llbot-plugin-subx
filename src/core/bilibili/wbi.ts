import { createHash } from 'node:crypto'
import type { HttpClient } from '../../types.js'

const permutation = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]
type Params = Readonly<Record<string, string | number | boolean>>
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

export function signWbi(params: Params, imgKey: string, subKey: string, timestamp: number): string {
  const keys = imgKey + subKey
  const mixin = permutation.slice(0, 32).map(index => keys[index]).join('')
  const values: Params = { ...params, wts: timestamp }
  const query = Object.keys(values).filter(key => key !== 'w_rid').sort()
    .map(key => `${encode(key)}=${encode(String(values[key]).replace(/[!'()*]/g, ''))}`).join('&')
  const digest = createHash('md5').update(query + mixin).digest('hex')
  return `${query}&w_rid=${digest}`
}

function imageKey(url: string): string {
  const key = new URL(url).pathname.match(/\/([a-f\d]{32})\.[^/]+$/i)?.[1]
  if (!key) throw new Error('Invalid WBI image key')
  return key
}

export class WbiClient {
  private cached?: { img: string; sub: string; expires: number }
  private pending?: Promise<{ img: string; sub: string }>

  constructor(private readonly http: HttpClient, private readonly cookie: () => Promise<string>, private readonly signal?: AbortSignal) {}

  private async load() {
    const cookie = await this.cookie()
    const response = await this.http.json<{ data?: { wbi_img?: { img_url: string; sub_url: string } } }>('https://api.bilibili.com/x/web-interface/nav', {
      headers: cookie ? { Cookie: cookie } : {}, allowedHosts: ['api.bilibili.com'], signal: this.signal,
    })
    // Anonymous nav responses can carry usable keys even with code -101.
    const images = response.data?.wbi_img
    if (!images) throw new Error('Missing WBI image keys')
    return this.cached = { img: imageKey(images.img_url), sub: imageKey(images.sub_url), expires: Date.now() + 6 * 3600_000 }
  }

  async sign(params: Params): Promise<string> {
    this.signal?.throwIfAborted()
    const keys = this.cached && this.cached.expires > Date.now() ? this.cached
      : await (this.pending ??= this.load().finally(() => { this.pending = undefined }))
    this.signal?.throwIfAborted()
    return signWbi(params, keys.img, keys.sub, Math.floor(Date.now() / 1000))
  }
}
