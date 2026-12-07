import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinkResolver, type LinkResolverOptions } from '../../../src/core/links.js'
import type { HttpOptions, HttpResult } from '../../../src/types.js'

const bv = 'BV1xx411c7mD', dy = '7234567890123456789', note = '653abcde1234567890abcdef'
const video = `https://www.bilibili.com/video/${bv}`
const xhs = `https://www.xiaohongshu.com/explore/${note}`
function resolver(options: Partial<LinkResolverOptions> = {}) {
  const request = vi.fn<(url: string, options?: HttpOptions) => Promise<HttpResult>>()
  const links = new LinkResolver({ request, json: vi.fn(), text: vi.fn() }, {
    probeUnknownUrls: true, probeMode: 'smart', timeoutMs: 1000, ignoredDomains: [], ...options,
  })
  return { links, request }
}
function response(location?: string, status = location ? 302 : 200): HttpResult {
  return { url: '', status, headers: new Headers(location ? { location } : {}), body: Buffer.alloc(0) }
}
afterEach(() => vi.useRealTimers())

describe('canonical platform descriptors', () => {
  const cases = [
    ['video', bv, `m.bilibili.com/video/${bv}?tracking=1`, video],
    ['bangumi', '1', 'bilibili.com/bangumi/play/ss1', 'https://www.bilibili.com/bangumi/play/ss1'],
    ['dynamic', '2', 'm.bilibili.com/dynamic/2', 'https://t.bilibili.com/2'],
    ['article', '3', 'cv3', 'https://www.bilibili.com/read/cv3'],
    ['live', '4', 'live.bilibili.com/blanc/4', 'https://live.bilibili.com/4'],
    ['opus', '5', 'bilibili.com/opus/5', 'https://www.bilibili.com/opus/5'],
    ['ep', '6', 'bilibili.com/bangumi/play/ep6', 'https://www.bilibili.com/bangumi/play/ep6'],
    ['media', '7', 'bilibili.com/bangumi/media/md7', 'https://www.bilibili.com/bangumi/media/md7'],
    ['user', '8', 'bilibili.com/space/8', 'https://space.bilibili.com/8'],
    ['favorite_list', '9', 'ml9', 'https://www.bilibili.com/medialist/detail/ml9'],
    ['audio', '10', 'au10', 'https://www.bilibili.com/audio/au10'],
    ['audio_list', '11', 'am11', 'https://www.bilibili.com/audio/am11'],
    ['topic', '12', 'm.bilibili.com/topic-detail?topic_id=12', 'https://m.bilibili.com/topic-detail?topic_id=12'],
    ['channel_series', '13', 'space.bilibili.com/8/channel/seriesdetail?sid=13', 'https://space.bilibili.com/8/channel/seriesdetail?sid=13'],
    ['article_list', '14', 'rl14', 'https://www.bilibili.com/read/readlist/rl14'],
    ['note', '15', 'bilibili.com/h5/note-app/view?cvid=15', 'https://bilibili.com/h5/note-app/view?cvid=15'],
    ['cheese_video', '16', 'bilibili.com/cheese/play/ss16', 'https://www.bilibili.com/cheese/play/ss16'],
    ['douyin_video', dy, `www.iesdouyin.com/share/video/${dy}/`, `https://www.douyin.com/video/${dy}`],
    ['douyin_note', dy, `www.douyin.com/note/${dy}`, `https://www.douyin.com/note/${dy}`],
    ['douyin_short', 'Code12', 'v.douyin.com/Code12/', 'https://v.douyin.com/Code12'],
    ['xhs_note', note, `www.xiaohongshu.com/discovery/item/${note}?tracking=1`, xhs],
    ['xhs_short', 'a/Code12', 'xhslink.com/a/Code12', 'https://xhslink.com/a/Code12'],
    ['short', 'abc12', 'bili2233.cn/abc12', 'https://bili2233.cn/abc12'],
  ]
  it.each(cases)('extracts %s with canonical URL', (type, id, input, url) => {
    expect(resolver().links.extract(input)).toEqual([expect.objectContaining({ type, id, url })])
  })
  it('separates season and series identities while deduplicating alternate season URLs', async () => {
    const { links, request } = resolver()
    const result = await links.resolveText('space.bilibili.com/8/favlist?fid=13&ctype=21 space.bilibili.com/8/channel/collectiondetail?sid=13 bilibili.com/list/8?sid=13')
    expect(result.map(r => r.key)).toEqual(['channel_series:season:8:13', 'channel_series:series:8:13'])
    expect(result[0].meta).toEqual({ uid: '8', seriesId: '13', seriesType: 'season' })
    expect(request).not.toHaveBeenCalled()
  })
  it('reads escaped QQ JSON, CQ entities, and Markdown without losing signed query values', () => {
    const { links } = resolver()
    const query = '?tracking=1&xsec_token=A%2BB%3D&xsec_source=pc_share'
    const json = JSON.stringify({ meta: { detail_1: { qqdocurl: xhs + query }, news: { jumpUrl: video } } }).replaceAll('/', '\\/').replaceAll('&', '\\u0026')
    const cq = `[CQ:json,data=${json.replaceAll(',', '&#44;')}]`
    for (const message of [json, cq, `${cq} [video](${video})`]) {
      const result = links.extract(message)
      expect(result.map(l => l.key)).toEqual([`xhs_note:${note}`, `video:${bv}`])
      expect(result[0]).toMatchObject({ url: xhs + '?xsec_token=A%2BB%3D&xsec_source=pc_share', meta: {
        queryString: query, xsec_source: 'pc_share', xsec_token: 'A+B=',
      } })
    }
  })
  it('recovers a signed nested Xiaohongshu redirectPath', () => {
    const { links } = resolver()
    const nested = `/explore/${note}?xsec_token=xy%2Bz&xsec_source=share`
    expect(links.extract(`https://www.xiaohongshu.com/login?redirectPath=${encodeURIComponent(nested)}`)[0].url).toBe(`${xhs}?xsec_token=xy%2Bz&xsec_source=share`)
  })
  it('keeps the first signed Xiaohongshu descriptor across direct duplicates', async () => {
    const { links, request } = resolver()
    const signed = `${xhs}?xsec_token=first&xsec_source=pc_share`
    const message = `${xhs} ${video} ${signed} ${xhs}?xsec_token=second ${xhs}`
    const extracted = links.extract(message)
    expect(extracted).toEqual([
      expect.objectContaining({ key: `xhs_note:${note}`, url: signed, meta: expect.objectContaining({ xsec_token: 'first' }) }),
      expect.objectContaining({ key: `video:${bv}` }),
    ])
    expect(await links.resolveText(message)).toEqual(extracted)
    expect(request).not.toHaveBeenCalled()
  })
  it('extracts independent JSON cards with nested braces, escaped quotes and escaped URLs', () => {
    const { links } = resolver()
    const cards = [
      JSON.stringify({ meta: { detail_1: { title: 'Literal } { and "}', preview: video } } }),
      '{"meta": invalid}',
      JSON.stringify({ meta: { news: { jumpUrl: `${xhs}?xsec_token=from-ark` } } }),
    ].map(card => card.replaceAll('https', '\\u0068ttps'))
    expect(links.extract(cards.join('\n'))).toEqual([
      expect.objectContaining({ type: 'video', id: bv }),
      expect.objectContaining({ type: 'xhs_note', id: note, meta: expect.objectContaining({ xsec_token: 'from-ark' }) }),
    ])
  })
  it('reads bare JSON and CQ JSON cards in the same message alongside plain text', () => {
    const { links } = resolver()
    const card = JSON.stringify({ url: xhs }).replaceAll('https', '\\u0068ttps')
    const cq = JSON.stringify({ meta: { detail: { url: video, array: [1, 2] } } })
      .replaceAll('https', '\\u0068ttps').replaceAll(',', '&#44;').replaceAll('[', '&#91;').replaceAll(']', '&#93;')
    expect(links.extract(`${card}\n[CQ:json,data=${cq}]\ncv123`).map(link => link.key))
      .toEqual([`xhs_note:${note}`, `video:${bv}`, 'article:123'])
  })
  it.each([`https://evil-bilibili.com/video/${bv}`, `https://bilibili.com.attacker.test/?id=${bv}`,
    `https://evil-douyin.com/video/${dy}`, `https://xiaohongshu.com.evil.test/explore/${note}`,
    `https://user@www.bilibili.com/video/${bv}`, `https://www.bilibili.com:444/video/${bv}`])('rejects spoofed or unsafe URL %s', async input => {
    const { links, request } = resolver({ probeMode: 'all' })
    expect(await links.resolveText(input)).toEqual([])
    expect(request).not.toHaveBeenCalled()
  })
})

describe('probe policy and cache', () => {
  it('upgrades a direct Xiaohongshu note with the signed short-link target and reuses the cached target', async () => {
    const { links, request } = resolver({ probeUnknownUrls: false })
    const signed = `${xhs}?xsec_token=from-short&xsec_source=app_share`
    const message = `${xhs} ${video} https://xhslink.com/a/Abc123`
    request.mockResolvedValueOnce(response(signed))
    const result = await links.resolveText(message)
    expect(result).toEqual([
      expect.objectContaining({ key: `xhs_note:${note}`, url: signed, meta: expect.objectContaining({ xsec_token: 'from-short' }) }),
      expect.objectContaining({ key: `video:${bv}` }),
    ])
    expect(await links.resolveText(message)).toEqual(result)
    expect(request).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['smart', 'https://redirect.test/a', true], ['smart', 'https://redirect.test/deep/path/long', false],
    ['smart', 'https://redirect.test/a.png', false], ['smart', 'https://redirect.test/', false],
    ['whitelist', 'https://bit.ly/abc', true], ['whitelist', 'https://redirect.test/a', false],
    ['all', 'https://redirect.test/', true], ['all', 'https://redirect.test/deep/path/a.png', true],
  ] as const)('%s probe policy for %s', (probeMode, input, expected) => {
    expect(resolver({ probeMode }).links.shouldProbeUrl(input)).toBe(expected)
  })
  it('honors ignored subdomains on input and at redirect hops', async () => {
    const { links, request } = resolver({ probeMode: 'all', ignoredDomains: ['.ignored.test.', 'b23.tv'] })
    request.mockResolvedValue(response('https://child.ignored.test/go'))
    expect(await links.resolveText('b23.tv/code https://sub.ignored.test/go https://hop.test/go')).toEqual([])
    expect(request.mock.calls.map(([url]) => url)).toEqual(['https://hop.test/go'])
  })
  it.each([['b23.tv', video], ['bili2233.cn', video], ['v.douyin.com', `https://www.iesdouyin.com/share/video/${dy}`],
    ['xhslink.cn', xhs + '?xsec_token=token']])('resolves %s through relative redirects even with unknown probing off', async (host, target) => {
    const { links, request } = resolver({ probeUnknownUrls: false })
    request.mockResolvedValueOnce(response('/intermediate')).mockResolvedValueOnce(response(target))
    const result = await links.resolveText(`https://ignored.test/a https://${host}/Abc123`)
    expect(result).toHaveLength(1)
    expect(request.mock.calls.map(([url, opts]) => [url, opts?.method, opts?.followRedirects])).toEqual([
      [`https://${host}/Abc123`, 'HEAD', false], [`https://${host}/intermediate`, 'HEAD', false],
    ])
    if (host === 'xhslink.cn') expect(result[0].meta.xsec_token).toBe('token')
  })
  it('retries HEAD with GET for external short links and prevents cross-platform or private redirects', async () => {
    const { links, request } = resolver()
    request.mockResolvedValueOnce(response()).mockResolvedValueOnce(response(xhs))
    expect(await links.resolveText('v.douyin.com/abc123')).toEqual([])
    expect(request.mock.calls.map(([, opts]) => opts?.method)).toEqual(['HEAD', 'GET'])
    request.mockResolvedValueOnce(response('http://127.0.0.1/'))
    expect(await links.resolveText('https://go.test/a')).toEqual([])
    expect(request).toHaveBeenCalledTimes(3)
  })
  it('stops loops and caps traversal depth', async () => {
    const { links, request } = resolver({ maxHops: 2 })
    request.mockResolvedValueOnce(response('/b')).mockResolvedValueOnce(response('/a#top'))
    expect(await links.resolveText('https://go.test/a')).toEqual([])
    request.mockResolvedValueOnce(response('/d')).mockResolvedValueOnce(response('/e'))
    expect(await links.resolveText('https://go.test/c')).toEqual([])
    expect(request).toHaveBeenCalledTimes(4)
  })
  it('shares a pending probe and expires positive and negative results independently', async () => {
    vi.useFakeTimers()
    const { links, request } = resolver()
    request.mockResolvedValueOnce(response(video)).mockResolvedValueOnce(response())
    const a = 'https://go.test/a', b = 'https://go.test/b'
    const [left, right] = await Promise.all([links.resolveText(a), links.resolveText(a)])
    expect(left).toEqual(right)
    expect(left[0].id).toBe(bv)
    expect(await links.resolveText(b)).toEqual([])
    vi.advanceTimersByTime(15 * 60_000)
    expect(await links.resolveText(a)).toEqual(left)
    request.mockResolvedValueOnce(response(video))
    expect(await links.resolveText(b)).toEqual(left)
    expect(request).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(15 * 60_000)
    request.mockResolvedValueOnce(response())
    expect(await links.resolveText(a)).toEqual([])
  })
  it('suppresses repeated smart domain misses but keeps earlier positive URLs usable', async () => {
    const { links, request } = resolver()
    const url = 'https://go.test/hit'
    request.mockResolvedValueOnce(response(video)).mockResolvedValue(response())
    expect(await links.resolveText(url)).toHaveLength(1)
    for (const path of ['1', '2', '3', '4']) await links.resolveText(`https://go.test/${path}`)
    expect(await links.resolveText(url)).toHaveLength(1)
    expect(request).toHaveBeenCalledTimes(4)
    links.clearCaches()
    await links.resolveText(url)
    expect(request).toHaveBeenCalledTimes(5)
  })
  it('bounds per-message probes and active workers', async () => {
    const { links, request } = resolver({ maxUrlsPerMessage: 3, maxConcurrency: 2 })
    const finish: Array<(response: HttpResult) => void> = []
    const gates = Array.from({ length: 3 }, () => new Promise<HttpResult>(resolve => finish.push(resolve)))
    let n = 0
    request.mockImplementation(() => gates[n++])
    const pending = links.resolveText('https://go.test/1 https://go.test/2 https://go.test/3 https://go.test/4')
    expect(n).toBe(2)
    finish[1](response(video))
    await vi.waitFor(() => expect(n).toBe(3))
    finish[2](response(video))
    finish[0](response(video))
    expect(await pending).toHaveLength(1)
    expect(n).toBe(3)
  })
  it('isolates cancellation between callers and does not cache interrupted probes', async () => {
    const { links, request } = resolver()
    const controller = new AbortController(), url = 'https://go.test/a'
    request.mockImplementationOnce((_url, opts) => new Promise((_resolve, reject) => opts?.signal?.addEventListener('abort', () => reject(new Error('cancelled')))))
    request.mockResolvedValueOnce(response(video))
    const pending = links.resolveText(url, controller.signal)
    const independent = links.resolveText(url, new AbortController().signal)
    controller.abort()
    expect(await pending).toEqual([])
    expect(await independent).toHaveLength(1)
    expect(await links.resolveText(url)).toHaveLength(1)
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('strips Bilibili locale prefixes after short-link redirect', async () => {
    const { links, request } = resolver()
    request.mockResolvedValueOnce(response('https://www.bilibili.com/zh-Hans/video/BV1Da1uz3Eh9?p=1'))
    expect(await links.resolveText('看这个 https://bili2233.cn/pj4kOE4')).toEqual([
      expect.objectContaining({ type: 'video', id: 'BV1Da1uz3Eh9', key: 'video:BV1Da1uz3Eh9' }),
    ])
    expect(await links.resolveText('https://www.bilibili.com/en/video/BV1Da1uz3Eh9')).toEqual([
      expect.objectContaining({ type: 'video', id: 'BV1Da1uz3Eh9' }),
    ])
  })
})
