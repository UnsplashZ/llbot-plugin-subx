import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExternalClient } from '../../../src/core/external.js'
import { NetworkError, validateSafeUrl } from '../../../src/core/http.js'
import type { HttpOptions, LinkDescriptor } from '../../../src/types.js'

vi.mock('node:timers/promises', { spy: true })

const dy = '7234567890123456789', id = '653abcde1234567890abcdef'
const detailUrl = `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${dy}&aid=6383`
const itemInfoUrl = `https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids=${dy}`
const dyLink: LinkDescriptor = { type: 'douyin_video', id: dy, url: `https://www.douyin.com/video/${dy}`, key: `douyin_video:${dy}`, meta: {} }
const xhsLink: LinkDescriptor = { type: 'xhs_note', id, url: `https://www.xiaohongshu.com/explore/${id}?xsec_source=pc_share&xsec_token={{SECRET_ty67l7v4}}`, key: `xhs_note:${id}`, meta: {} }
const cdn = 'https://media.test/'
function addr(file: string) { return { url_list: [cdn + file] } }
function setup(cookie: string | null = 'session=fixture') {
  const signal = new AbortController()
  const http = { request: vi.fn(), json: vi.fn(), text: vi.fn<(url: string, options?: HttpOptions) => Promise<string>>() }
  return { http, signal, client: new ExternalClient(http, { signal: signal.signal, xiaohongshuCookie: cookie }) }
}
const aweme = { aweme_id: dy, desc: '海边日落', create_time: 1710000000,
  author: { nickname: '游客', avatar_thumb: addr('avatar.jpg'), signature: '记录日常' },
  statistics: { digg_count: 0, share_count: 8, comment_count: 3, collect_count: 4, play_count: 175 },
  video: { width: 720, height: 1280, duration: 12345, cover: addr('poster.jpg'), play_addr: addr('movie.mp4') } }
const note = { noteId: id, type: 'video', title: '沿海散步', desc: '海浪与岩石', time: 1710000000000,
  user: { nickname: '笔记作者', avatar: '//media.test/face.jpg' },
  interactInfo: { likedCount: '1.2万', collectedCount: 0, commentCount: '23', shareCount: '7' },
  imageList: [{ urlDefault: 'http://media.test/cover.webp', width: 1080, height: 1440 }, { infoList: [{ url: cdn + 'second.webp' }] }],
  video: { media: { stream: { h264: [{ masterUrl: cdn + 'avc.mp4', duration: 12345 }], EF5: [{ backupUrls: [cdn + 'hevc.mp4'] }] } } } }
function stateHtml(state: unknown) { return `<script>window.__INITIAL_STATE__=${JSON.stringify(state)}; window.pageReady=true;</script>` }
afterEach(() => vi.mocked(delay).mockRestore())

describe('Douyin API and fallback', () => {
  it('prefers Web detail and preserves artwork, playable media, author signature, and exact counts', async () => {
    const { http, client, signal } = setup()
    http.json.mockResolvedValue({ status_code: 0, aweme_detail: aweme })
    const card = await client.resolve(dyLink)
    expect(http.json.mock.calls).toEqual([[detailUrl, expect.objectContaining({
      allowedHosts: ['www.douyin.com'], signal: signal.signal,
      headers: expect.objectContaining({ 'User-Agent': expect.stringContaining('Windows'), Referer: 'https://open.douyin.com/' }),
    })]])
    expect(http.text).not.toHaveBeenCalled()
    expect(card).toMatchObject({ type: 'douyin_video', id: dy, title: aweme.desc, description: aweme.desc,
      author: { name: '游客', avatar: cdn + 'avatar.jpg', label: '记录日常' }, cover: { url: cdn + 'poster.jpg', width: 720, height: 1280 },
      duration: 12, publishedAt: aweme.create_time,
      media: [{ type: 'video', url: cdn + 'movie.mp4', poster: cdn + 'poster.jpg' }] })
    expect(Object.fromEntries(card.stats!.map(s => [s.label, s.value]))).toEqual({ 点赞: 0, 分享: 8, 评论: 3, 收藏: 4, 播放: 175 })
  })
  it('retries business status 5, HTTP 429 and a transient socket error with exponential waits', async () => {
    vi.mocked(delay).mockResolvedValue(undefined)
    const { http, client, signal } = setup()
    http.json.mockResolvedValueOnce({ status_code: 5 })
      .mockRejectedValueOnce(new NetworkError('HTTP_ERROR', 'HTTP 429', { status: 429 }))
      .mockRejectedValueOnce(new NetworkError('NETWORK_ERROR', 'Socket reset', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) }))
      .mockResolvedValueOnce({ status_code: 0, aweme_detail: aweme })
    expect((await client.resolve(dyLink)).id).toBe(dy)
    expect(vi.mocked(delay).mock.calls).toEqual([150, 300, 600].map(ms => [ms, undefined, { signal: signal.signal }]))
    expect(http.json.mock.calls.map(([url]) => url)).toEqual(Array(4).fill(detailUrl))
    expect(http.text).not.toHaveBeenCalled()
  })
  it('limits HTTP 5xx retries, then selects the requested item from iteminfo', async () => {
    vi.mocked(delay).mockResolvedValue(undefined)
    const { http, client } = setup()
    for (let attempt = 0; attempt < 4; attempt++) {
      http.json.mockRejectedValueOnce(new NetworkError('HTTP_ERROR', 'HTTP 503', { status: 503 }))
    }
    http.json.mockResolvedValueOnce({ item_list: [{ ...aweme, aweme_id: 'other' }, aweme] })
    expect((await client.resolve(dyLink)).title).toBe(aweme.desc)
    expect(delay).toHaveBeenCalledTimes(3)
    expect(http.json.mock.calls.map(([url]) => url)).toEqual([...Array(4).fill(detailUrl), itemInfoUrl])
    expect(http.text).not.toHaveBeenCalled()
  })
  it('cancels during backoff without retrying or falling back', async () => {
    const { http, client, signal } = setup()
    http.json.mockResolvedValueOnce({ status_code: 5 })
    const rejected = expect(client.resolve(dyLink)).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.resolve()
    expect(delay).toHaveBeenCalledTimes(1)
    signal.abort()
    await rejected
    expect(http.json).toHaveBeenCalledTimes(1)
    expect(http.text).not.toHaveBeenCalled()
  })
  it('classifies a still album and emits rich text without changing the description', async () => {
    const { http, client } = setup()
    const url = 'https://share.test/page?item=1#intro'
    const desc = `出发 #开式 #闭 式# @同行 ${url}。`
    const still = { ...addr('still.jpg'), clip_type: 2, video: { play_addr: addr('unused.mp4') } }
    http.json.mockResolvedValueOnce({ status_code: 0, aweme_detail: { ...aweme, desc, images: [still] } })
    const card = await client.resolve(dyLink)
    expect(card).toMatchObject({ type: 'douyin_note', description: desc, media: [{ type: 'image', url: cdn + 'still.jpg' }] })
    expect(card.livePhotoCount).toBeUndefined()
    expect(card.richText?.filter(node => node.type !== 'text')).toEqual([
      { type: 'topic', text: '#开式' }, { type: 'topic', text: '#闭 式#' }, { type: 'at', text: '@同行' },
      { type: 'link', text: url, url },
    ])
    expect(card.richText?.map(node => node.text).join('')).toBe(desc)
  })
  it('extracts URI-encoded RENDER_DATA on API failure, including stills and live photos in album order', async () => {
    const { http, client } = setup()
    http.json.mockRejectedValueOnce(new NetworkError('HTTP_ERROR', 'HTTP 403', { status: 403 }))
      .mockRejectedValueOnce(new NetworkError('HTTP_ERROR', 'HTTP 503', { status: 503 }))
    const album = { ...aweme, images: [
      { ...addr('first.jpg'), width: 1080, height: 1440 },
      { clip_type: 1, video: { cover: addr('motion.jpg'), play_addr: { uri: 'clip/1' } } },
      { ...addr('last.jpg') },
      { video: { play_addr: addr('second-motion.mp4') } },
    ] }
    http.text.mockResolvedValue(`<script type="application/json" id="RENDER_DATA">${encodeURIComponent(JSON.stringify({ '42': { aweme: { detail: album } } }))}</script>`)
    const card = await client.resolve({ ...dyLink, type: 'douyin_note' })
    expect(http.text).toHaveBeenCalledWith(`https://www.douyin.com/note/${dy}`, expect.objectContaining({ headers: { 'User-Agent': expect.stringContaining('Windows') }, allowedHosts: ['www.douyin.com'] }))
    expect(http.json.mock.calls.map(([url]) => url)).toEqual([detailUrl, itemInfoUrl])
    expect(card).toMatchObject({ type: 'douyin_live_photo', livePhotoCount: 2 })
    expect(card.images?.map(img => img.url)).toEqual(['first.jpg', 'motion.jpg', 'last.jpg'].map(path => cdn + path))
    expect(card.media).toEqual([{ type: 'image', url: cdn + 'first.jpg' }, { type: 'live_photo', poster: cdn + 'motion.jpg',
      url: 'https://aweme.snssdk.com/aweme/v1/play/?video_id=clip%2F1&ratio=1080p&line=0' }, { type: 'image', url: cdn + 'last.jpg' },
      { type: 'live_photo', url: cdn + 'second-motion.mp4' }])
    expect(card.cover).toMatchObject({ url: cdn + 'first.jpg', width: 1080, height: 1440 })
  })
  it('reads _ROUTER_DATA from the desktop page when the API returned only another ID', async () => {
    const { http, client } = setup()
    http.json.mockResolvedValue({ item_list: [{ ...aweme, aweme_id: 'another' }] })
    const state = { loaderData: { 'video_(id)/page': { videoInfoRes: { item_list: [aweme] } } } }
    http.text.mockResolvedValue(`<script id="RENDER_DATA">%broken</script><script>window._ROUTER_DATA = ${JSON.stringify(state)}; run();</script>`)
    expect(await client.resolve(dyLink)).toMatchObject({ id: dy, title: '海边日落' })
    expect(http.text).toHaveBeenCalledTimes(1)
  })
  it('reads a JSON router script with desktop media address arrays', async () => {
    const { http, client } = setup()
    http.json.mockResolvedValue({ item_list: [] })
    const item = { awemeId: dy, desc: 'desktop video', video: { cover: cdn + 'poster.jpg', playAddr: [{ src: cdn + 'movie.mp4' }] } }
    http.text.mockResolvedValue(`<script type="application/json" id="_ROUTER_DATA">${JSON.stringify({ aweme: item })}</script>`)
    expect((await client.resolve(dyLink)).media).toEqual([{ type: 'video', url: cdn + 'movie.mp4', poster: cdn + 'poster.jpg' }])
  })
  it('reads plain RENDER_DATA with literal percent signs after an incomplete router script', async () => {
    const { http, client } = setup()
    const desc = '电量 50%'
    http.text.mockResolvedValue(`<script>window._ROUTER_DATA={</script><script id="RENDER_DATA">${JSON.stringify({ item: { ...aweme, desc } })}</script>`)
    expect(await client.resolve(dyLink)).toMatchObject({ id: dy, description: desc })
  })
  it('rejects unrelated recommendations when no item matches', async () => {
    const { http, client } = setup()
    http.json.mockResolvedValue({ item_list: [] })
    http.text.mockResolvedValue(`<script>_ROUTER_DATA = ${JSON.stringify({ item: { ...aweme, aweme_id: 'another' } })}</script>`)
    await expect(client.resolve(dyLink)).rejects.toThrow('Requested Douyin item missing')
  })
})

describe('Xiaohongshu desktop and mobile page state', () => {
  const xhsHeaders = {
    Accept: expect.stringContaining('text/html'), Origin: 'https://www.xiaohongshu.com', Referer: 'https://www.xiaohongshu.com/',
    'X-Requested-With': 'XMLHttpRequest', 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty',
  }
  it('extracts noteDetailMap[id].note, upgrades image URLs and preserves ordered video variants', async () => {
    const { http, client, signal } = setup()
    http.text.mockResolvedValue(stateHtml({ note: { noteDetailMap: { unrelated: { note: { title: 'wrong' } }, [id]: { note } } } }))
    const card = await client.resolve(xhsLink)
    expect(card).toMatchObject({ type: 'xhs_video', id, title: note.title, description: note.desc,
      publishedAt: 1710000000, duration: 12, author: { name: '笔记作者', avatar: cdn + 'face.jpg' },
      cover: { url: cdn + 'cover.webp', width: 1080, height: 1440 }, images: [{ url: cdn + 'cover.webp' }, { url: cdn + 'second.webp' }],
      media: [{ type: 'video', url: cdn + 'avc.mp4', poster: cdn + 'cover.webp' }, { type: 'video', url: cdn + 'hevc.mp4' }] })
    expect(Object.fromEntries(card.stats!.map(s => [s.label, s.value]))).toEqual({ 点赞: '1.2万', 收藏: 0, 评论: '23', 分享: '7' })
    expect(http.text).toHaveBeenCalledTimes(1)
    const [url, opts] = http.text.mock.calls[0]
    expect(new URL(url).searchParams.get('xsec_token')).toBe(new URL(xhsLink.url).searchParams.get('xsec_token'))
    expect(opts).toMatchObject({ allowedHosts: ['.xiaohongshu.com'], signal: signal.signal,
      headers: { ...xhsHeaders, Cookie: 'session=fixture', 'User-Agent': expect.stringContaining('Windows') } })
  })
  it('uses mobile discovery with the same signed query and preserves quoted non-JSON literals exactly', async () => {
    const { http, client } = setup(null)
    const desc = 'undefined NaN Infinity -Infinity "quoted }" \\ { still text'
    const mobileNote = { ...note, type: 'normal', video: undefined, desc }
    const html = stateHtml({ noteData: { data: { noteData: mobileNote } }, optional: ['MISSING', 'NAN', 'POSITIVE', 'NEGATIVE', 'MAP'] })
      .replace('["MISSING","NAN","POSITIVE","NEGATIVE","MAP"]', '[undefined, NaN, Infinity, -Infinity, new Map([])]')
    http.text.mockResolvedValueOnce('<html>desktop unavailable</html>').mockResolvedValueOnce(html)
    const card = await client.resolve(xhsLink)
    expect(card.type).toBe('xhs_note')
    expect(card.description).toBe(desc)
    expect(card.media).toEqual([{ type: 'image', url: cdn + 'cover.webp' }, { type: 'image', url: cdn + 'second.webp' }])
    const [[first], [second, opts]] = http.text.mock.calls
    expect(new URL(second).pathname).toBe(`/discovery/item/${id}`)
    expect(new URL(second).search).toBe(new URL(first).search)
    expect(opts?.headers).toEqual({ ...xhsHeaders, 'User-Agent': expect.stringContaining('iPhone') })
    expect(opts?.allowedHosts).toEqual(['.xiaohongshu.com'])
  })
  it.each([
    ['direct noteDetailMap entry', { note: { noteDetailMap: { [id]: note } } }],
    ['noteData.data.note', { noteData: { data: { noteData: {}, note } } }],
    ['noteData.data', { noteData: { data: note } }],
    ['noteData.noteData', { noteData: { noteData: note } }],
  ])('recognizes %s', async (_name, state) => {
    const { http, client } = setup()
    http.text.mockResolvedValueOnce(stateHtml(state))
    expect(await client.resolve(xhsLink)).toMatchObject({ id, title: note.title, type: 'xhs_video' })
    expect(http.text).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['video.stream', { stream: { h264: [{ masterUrl: cdn + 'movie.mp4', duration: 42 }] } }, 42],
    ['object mediaV2', { mediaV2: { stream: { EF5: [{ url: cdn + 'movie.mp4', duration: 12345 }] } } }, 12],
    ['JSON mediaV2 and nested video', { mediaV2: JSON.stringify({ video: { playUrl: cdn + 'movie.mp4', durationMs: 9876 } }) }, 9],
    ['videoPlayInfo', { videoPlayInfo: { stream: { h265: [{ backupUrls: [{ url: cdn + 'movie.mp4' }] }] } }, videoDuration: '30' }, 30],
    ['nested media.video', { media: { video: { video_url: cdn + 'movie.mp4', duration: 9876 } } }, 9876],
    ['direct field with malformed mediaV2', { mediaV2: '{broken', master_url: '/', play_url: cdn + 'movie.mp4', duration: 1 }, 1],
  ])('selects a stream from %s', async (_name, video, duration) => {
    const { http, client } = setup()
    http.text.mockResolvedValueOnce(stateHtml({ noteData: { noteData: { ...note, type: 'normal', video } } }))
    expect(await client.resolve(xhsLink)).toMatchObject({ type: 'xhs_video', duration,
      media: [{ type: 'video', url: cdn + 'movie.mp4', poster: cdn + 'cover.webp' }] })
  })
  it('orders valid streams by codec and resolution across sources and removes duplicates', async () => {
    const { http, client } = setup()
    const video = {
      media: { stream: { h264: [{ url: cdn + 'h264.mp4', width: 1920, height: 1080 }],
        h265: [{ masterUrl: 'https://', backupUrls: [cdn + 'low.mp4'], width: 640, height: 360 }] } },
      mediaV2: { stream: { h265: [{ url: cdn + 'high.mp4', width: 1920, height: 1080, duration: 30 },
        { url: cdn + 'low.mp4', width: 640, height: 360 }], EF4: [{ url: cdn + 'ef4.mp4' }], EF5: [{ url: cdn + 'ef5.mp4' }] } },
    }
    http.text.mockResolvedValueOnce(stateHtml({ noteData: { data: { ...note, video } } }))
    const card = await client.resolve(xhsLink)
    expect(card.duration).toBe(30)
    expect(card.media?.map(entry => entry.url)).toEqual(['high.mp4', 'low.mp4', 'h264.mp4', 'ef5.mp4', 'ef4.mp4'].map(path => cdn + path))
  })
  it('highlights title and body independently and emits an image card when no stream is usable', async () => {
    const { http, client } = setup()
    const titleUrl = 'http://post.test/topics', bodyUrl = 'https://post.test/article'
    const title = `#打卡# @阿蓝 ${titleUrl}`, desc = `散步 #海边 @小林 ${bodyUrl}，再见`
    const video = { stream: { h265: [{ masterUrl: 'invalid' }] } }
    http.text.mockResolvedValueOnce(stateHtml({ noteData: { noteData: { ...note, title, desc, video } } }))
    const card = await client.resolve(xhsLink)
    expect(card).toMatchObject({ type: 'xhs_note', title, description: desc, media: [{ type: 'image' }, { type: 'image' }] })
    expect(card.titleRichText?.filter(node => node.type !== 'text')).toEqual([
      { type: 'topic', text: '#打卡#' }, { type: 'at', text: '@阿蓝' }, { type: 'link', text: titleUrl, url: titleUrl },
    ])
    expect(card.richText?.filter(node => node.type !== 'text')).toEqual([
      { type: 'topic', text: '#海边' }, { type: 'at', text: '@小林' }, { type: 'link', text: bodyUrl, url: bodyUrl },
    ])
    expect(card.titleRichText?.map(node => node.text).join('')).toBe(title)
    expect(card.richText?.map(node => node.text).join('')).toBe(desc)
  })
  it('rejects executable expressions in embedded state', async () => {
    const { http, client } = setup()
    const marker = '__externalParserFixture'
    http.text.mockResolvedValue(`<script>window.__INITIAL_STATE__={"noteData":{"data":{"noteData":{"title":(globalThis.${marker}="ran")}}}}</script>`)
    await expect(client.resolve(xhsLink)).rejects.toThrow(SyntaxError)
    expect(Reflect.has(globalThis, marker)).toBe(false)
  })
  it('derives destinations from the validated ID and allows no off-domain cookie redirect', async () => {
    const { http, client } = setup()
    http.text.mockImplementation(async (url, options) => {
      expect(new URL(url).hostname).toBe('www.xiaohongshu.com')
      expect(options?.headers?.Cookie).toBe('session=fixture')
      expect(validateSafeUrl('https://sub.xiaohongshu.com/next', options?.allowedHosts).hostname).toBe('sub.xiaohongshu.com')
      validateSafeUrl('https://xiaohongshu.com.other.test/next', options?.allowedHosts)
      throw new Error('unexpected allowed redirect')
    })
    await expect(client.resolve({ ...xhsLink, url: 'https://other.test/path' })).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' })
    expect(http.text).toHaveBeenCalledTimes(1)
  })
  it('rejects a mismatched mobile note and never substitutes another ID', async () => {
    const { http, client } = setup()
    http.text.mockResolvedValueOnce(stateHtml({ note: { noteDetailMap: { other: { note } } } }))
      .mockResolvedValueOnce(stateHtml({ noteData: { data: { noteData: { ...note, noteId: 'other' } } } }))
    await expect(client.resolve(xhsLink)).rejects.toThrow('Requested Xiaohongshu note missing')
  })
  it.each([dyLink, xhsLink])('stops fallback when the platform request is cancelled', async link => {
    const { client, http, signal } = setup()
    const primary = link.type === 'xhs_note' ? http.text : http.json
    primary.mockImplementationOnce(async () => { signal.abort(); throw new Error('cancelled') })
    await expect(client.resolve(link)).rejects.toMatchObject({ name: 'AbortError' })
    expect(http.json.mock.calls.length + http.text.mock.calls.length).toBe(1)
  })
})
