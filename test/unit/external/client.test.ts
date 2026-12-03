import { describe, expect, it, vi } from 'vitest'
import { ExternalClient } from '../../../src/core/external.js'
import { NetworkError, validateSafeUrl } from '../../../src/core/http.js'
import type { HttpOptions, LinkDescriptor } from '../../../src/types.js'

const dy = '7234567890123456789', id = '653abcde1234567890abcdef'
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
  author: { nickname: '游客', avatar_thumb: addr('avatar.jpg') },
  statistics: { digg_count: 0, share_count: 8, comment_count: 3, collect_count: 4, play_count: 175 },
  video: { width: 720, height: 1280, duration: 12345, cover: addr('poster.jpg'), play_addr: addr('movie.mp4') } }
const note = { noteId: id, type: 'video', title: '沿海散步', desc: '海浪与岩石', time: 1710000000000,
  user: { nickname: '笔记作者', avatar: '//media.test/face.jpg' },
  interactInfo: { likedCount: '1.2万', collectedCount: 0, commentCount: '23', shareCount: '7' },
  imageList: [{ urlDefault: cdn + 'cover.webp', width: 1080, height: 1440 }, { infoList: [{ url: cdn + 'second.webp' }] }],
  video: { media: { stream: { h264: [{ masterUrl: cdn + 'avc.mp4', duration: 9876 }], EF5: [{ backupUrls: [cdn + 'hevc.mp4'] }] } } } }
function stateHtml(state: unknown) { return `<script>window.__INITIAL_STATE__=${JSON.stringify(state)}; window.pageReady=true;</script>` }

describe('Douyin API and fallback', () => {
  it('selects the requested API item and preserves artwork, playable media, author, and exact counts', async () => {
    const { http, client, signal } = setup()
    http.json.mockResolvedValue({ item_list: [{ ...aweme, aweme_id: 'other' }, aweme] })
    const card = await client.resolve(dyLink)
    expect(http.json.mock.calls).toEqual([[`https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids=${dy}`, {
      allowedHosts: ['www.iesdouyin.com'], signal: signal.signal,
    }]])
    expect(http.text).not.toHaveBeenCalled()
    expect(card).toMatchObject({ type: 'douyin_video', id: dy, title: aweme.desc, description: aweme.desc,
      author: { name: '游客', avatar: cdn + 'avatar.jpg' }, cover: { url: cdn + 'poster.jpg', width: 720, height: 1280 },
      duration: 12, publishedAt: aweme.create_time,
      media: [{ type: 'video', url: cdn + 'movie.mp4', poster: cdn + 'poster.jpg' }] })
    expect(Object.fromEntries(card.stats!.map(s => [s.label, s.value]))).toEqual({ 点赞: 0, 分享: 8, 评论: 3, 收藏: 4, 播放: 175 })
  })
  it('extracts URI-encoded RENDER_DATA on API failure, including stills and live photos in album order', async () => {
    const { http, client } = setup()
    http.json.mockRejectedValue(new NetworkError('HTTP_ERROR', 'HTTP 503'))
    const album = { ...aweme, images: [
      { ...addr('first.jpg'), width: 1080, height: 1440 },
      { clip_type: 1, video: { cover: addr('motion.jpg'), play_addr: { uri: 'clip/1' } } },
      { ...addr('last.jpg') },
    ] }
    http.text.mockResolvedValue(`<script type="application/json" id="RENDER_DATA">${encodeURIComponent(JSON.stringify({ '42': { aweme: { detail: album } } }))}</script>`)
    const card = await client.resolve({ ...dyLink, type: 'douyin_note' })
    expect(http.text).toHaveBeenCalledWith(`https://www.douyin.com/note/${dy}`, expect.objectContaining({ headers: { 'User-Agent': expect.stringContaining('Windows') }, allowedHosts: ['www.douyin.com'] }))
    expect(card.type).toBe('douyin_note')
    expect(card.images?.map(img => img.url)).toEqual(['first.jpg', 'motion.jpg', 'last.jpg'].map(path => cdn + path))
    expect(card.media).toEqual([{ type: 'image', url: cdn + 'first.jpg' }, { type: 'live_photo', poster: cdn + 'motion.jpg',
      url: 'https://aweme.snssdk.com/aweme/v1/play/?video_id=clip%2F1&ratio=1080p&line=0' }, { type: 'image', url: cdn + 'last.jpg' }])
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
  it('rejects unrelated recommendations when no item matches', async () => {
    const { http, client } = setup()
    http.json.mockResolvedValue({ item_list: [] })
    http.text.mockResolvedValue(`<script>_ROUTER_DATA = ${JSON.stringify({ item: { ...aweme, aweme_id: 'another' } })}</script>`)
    await expect(client.resolve(dyLink)).rejects.toThrow('Requested Douyin item missing')
  })
})

describe('Xiaohongshu desktop and mobile page state', () => {
  it('extracts noteDetailMap[id].note, all images and video stream variants', async () => {
    const { http, client, signal } = setup()
    http.text.mockResolvedValue(stateHtml({ note: { noteDetailMap: { unrelated: { note: { title: 'wrong' } }, [id]: { note } } } }))
    const card = await client.resolve(xhsLink)
    expect(card).toMatchObject({ type: 'xhs_note', id, title: note.title, description: note.desc,
      publishedAt: 1710000000, duration: 9, author: { name: '笔记作者', avatar: cdn + 'face.jpg' },
      cover: { url: cdn + 'cover.webp', width: 1080, height: 1440 }, images: [{ url: cdn + 'cover.webp' }, { url: cdn + 'second.webp' }],
      media: [{ type: 'video', url: cdn + 'avc.mp4', poster: cdn + 'cover.webp' }, { type: 'video', url: cdn + 'hevc.mp4' }] })
    expect(Object.fromEntries(card.stats!.map(s => [s.label, s.value]))).toEqual({ 点赞: '1.2万', 收藏: 0, 评论: '23', 分享: '7' })
    expect(http.text).toHaveBeenCalledTimes(1)
    const [url, opts] = http.text.mock.calls[0]
    expect(new URL(url).searchParams.get('xsec_token')).toBe(new URL(xhsLink.url).searchParams.get('xsec_token'))
    expect(opts).toMatchObject({ allowedHosts: ['www.xiaohongshu.com'], signal: signal.signal, headers: { Cookie: 'session=fixture', 'User-Agent': expect.stringContaining('Windows') } })
  })
  it('uses mobile discovery with the same signed query and preserves quoted non-JSON literals exactly', async () => {
    const { http, client } = setup(null)
    const desc = 'undefined NaN Infinity -Infinity "quoted }" \\ { still text'
    const mobileNote = { ...note, type: 'normal', video: undefined, desc }
    const html = stateHtml({ noteData: { data: { noteData: mobileNote } }, optional: ['MISSING', 'NAN', 'POSITIVE', 'NEGATIVE'] })
      .replace('["MISSING","NAN","POSITIVE","NEGATIVE"]', '[undefined, NaN, Infinity, -Infinity]')
    http.text.mockResolvedValueOnce('<html>desktop unavailable</html>').mockResolvedValueOnce(html)
    const card = await client.resolve(xhsLink)
    expect(card.description).toBe(desc)
    expect(card.media).toEqual([{ type: 'image', url: cdn + 'cover.webp' }, { type: 'image', url: cdn + 'second.webp' }])
    const [[first], [second, opts]] = http.text.mock.calls
    expect(new URL(second).pathname).toBe(`/discovery/item/${id}`)
    expect(new URL(second).search).toBe(new URL(first).search)
    expect(opts?.headers).toEqual({ 'User-Agent': expect.stringContaining('iPhone') })
    expect(opts?.allowedHosts).toEqual(['www.xiaohongshu.com'])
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
      validateSafeUrl('https://other.test/next', options?.allowedHosts)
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
