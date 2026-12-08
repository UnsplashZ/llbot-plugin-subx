import { describe, expect, it, vi } from 'vitest'
import { BiliClient } from '../../../src/core/bilibili/client.js'
import type { HttpClient } from '../../../src/types.js'

const paths = {
  article: '/x/space/article', dynamic: '/x/polymer/web-dynamic/v1/feed/space',
  video: '/x/space/wbi/arc/search', profile: '/x/space/wbi/acc/info', nav: '/x/web-interface/nav',
  view: '/x/web-interface/view', card: '/x/web-interface/card', articleDetail: '/x/article/viewinfo',
  dynamicDetail: '/x/polymer/web-dynamic/v1/detail', roomDetail: '/xlive/web-room/v1/index/getInfoByRoom',
  room: '/room/v1/Room/get_info',
}
const ok = (data: unknown) => ({ code: 0, data })
const bvid = 'BV1xx411c7mD'

const avatar = 'https://i0.hdslb.com/avatar.jpg', pendant = 'https://i0.hdslb.com/frame.png'
const profileCard = { mid: 7, name: 'UP 主', face: avatar, level_info: { current_level: 6 },
  official_verify: { type: 1 }, pendant: { image: pendant } }
const enrichedAuthor = { uid: '7', avatar, level: 6, verifyType: 1, pendant }

function fixture(details: Record<string, unknown> = {}) {
  const items: unknown[] = [], articles: unknown[] = [], videos: unknown[] = []
  const state = { status: 0, start: 100, failed: new Map<string, number>() }
  const ico = (letter: string) => `https://i0.hdslb.com/${letter.repeat(32)}.png`
  const request = vi.fn<HttpClient['request']>(async address => {
    const { pathname } = new URL(address)
    const results: Record<string, unknown> = {
      [paths.article]: { articles }, [paths.dynamic]: { items, has_more: false }, [paths.video]: { list: { vlist: videos } },
      [paths.profile]: { name: 'UP 主', live_room: { liveStatus: state.status, roomid: 10, live_time: state.start } },
      [paths.nav]: { isLogin: true, mid: 7, wbi_img: { img_url: ico('a'), sub_url: ico('b') } },
      '/x/frontend/finger/spi': { b_3: 'mock-three', b_4: 'mock-four' },
      [paths.card]: { card: profileCard }, ...details,
    }
    const status = state.failed.get(pathname) ?? 200
    if (!Object.hasOwn(results, pathname)) throw new Error(`Unexpected route ${pathname}`)
    return { url: address, status, headers: new Headers(), body: Buffer.from(JSON.stringify(ok(results[pathname]))) }
  })
  const http: HttpClient = { request, json: vi.fn(), text: vi.fn() }
  const client = new BiliClient(http, { get: async () => ({ cookie: 'SESSDATA=test-session', refreshToken: null }) })
  const queries = (path: string) => request.mock.calls.map(([address]) => new URL(address))
    .filter(url => url.pathname === path).map(url => Object.fromEntries(url.searchParams))
  return { client, request, queries, state, items, articles, videos }
}

const article = (id: number, publish_time: number) => ({ id, title: `专栏 ${id}`, summary: '摘要', publish_time })
const dynamic = (id: string, type: string, major: unknown, text?: string) => ({ id_str: id, type, modules: {
  module_author: { name: 'UP 主', mid: 7, pub_ts: 110 }, module_dynamic: { major, desc: text ? { text } : undefined },
} })

describe('UP 主订阅 feed', () => {
  it.each([
    { duration: 75, expectedDuration: 75, charging: { is_charging_arc: true } },
    { duration: undefined, expectedDuration: 42, charging: { is_upower_exclusive: '1' } },
  ])('hydrates only new videos and keeps duration $expectedDuration and list exclusivity', async ({ duration, expectedDuration, charging }) => {
    const pages = [{ page: 1, cid: 101, part: '开场', duration: 30 }, { page: 2, cid: 102, part: '正文', duration: 45 }]
    const { client, queries, videos } = fixture({ [paths.view]: {
      title: '详情标题', owner: { mid: 7, name: '详情作者' }, duration, pages, rights: { is_stein_gate: 1 },
      stat: { view: 120, like: 8, favorite: 5, reply: 2 },
    } })
    videos.push({ bvid: 'BVold', created: 90, title: '旧投稿', mid: 7, author: 'UP 主' })
    const baseline = await client.userFeed('7', {})
    expect(baseline.events).toEqual([])
    expect(queries(paths.view)).toEqual([])
    expect(queries(paths.card)).toEqual([])

    videos.unshift({ bvid, created: 100, title: '列表标题', length: '00:42', ...charging })
    const update = await client.userFeed('7', baseline.cursors)
    expect(update.events).toMatchObject([{ kind: 'video', key: `video:${bvid}`, cursor: bvid, videoBvid: bvid, videoDuration: expectedDuration,
      card: { type: 'interactive_video', id: bvid, title: '详情标题', isCharging: true, duration: expectedDuration, pages,
        author: { ...enrichedAuthor, name: '详情作者' }, stats: [{ label: '播放', value: 120 }, { label: '点赞', value: 8 },
          { label: '收藏', value: 5 }, { label: '评论', value: 2 }] } }])
    expect((await client.userFeed('7', update.cursors)).events).toEqual([])
    expect(queries(paths.view)).toEqual([{ bvid }])
    expect(queries(paths.card)).toEqual([{ mid: '7', photo: 'false' }])
  })

  it('enriches the list author when a video detail request fails', async () => {
    const { client, state, queries, videos } = fixture({ [paths.view]: {} })
    state.failed.set(paths.view, 503)
    videos.push({ aid: 42, title: '列表标题', mid: 7, author: '列表作者', created: 100, length: '01:23', play: 12, comment: 0 })
    const update = await client.userFeed('7', { video: '0' })
    expect(queries(paths.view)).toEqual([{ aid: '42' }])
    expect(queries(paths.card)).toEqual([{ mid: '7', photo: 'false' }])
    expect(update.events).toMatchObject([{ key: 'video:av42', videoDuration: 83, card: { title: '列表标题',
      author: { ...enrichedAuthor, name: '列表作者' }, stats: [{ label: '播放', value: 12 }, { label: '评论', value: 0 }] } }])
  })

  it.each([true, false])('enriches new articles with detail available=%s', async available => {
    const { client, queries, articles, state } = fixture({ [paths.articleDetail]: {
      title: '专栏详情', summary: '完整摘要', mid: 7, author_name: '专栏作者', stats: { like: 3 },
    } })
    if (!available) state.failed.set(paths.articleDetail, 503)
    articles.push({ ...article(10, 110), author_name: '专栏作者', stats: { like: 2 } })
    const update = await client.userFeed('7', { article: '9' })
    expect(update.events).toMatchObject([{ kind: 'article', key: 'article:cv10', cursor: '10', card: { type: 'article', id: '10',
      title: available ? '专栏详情' : '专栏 10', description: available ? '完整摘要' : '摘要', author: enrichedAuthor,
      stats: [{ label: '点赞', value: available ? 3 : 2 }] } }])
    expect(queries(paths.articleDetail)).toEqual([{ id: '10' }])
    expect(queries(paths.card)).toEqual([{ mid: '7', photo: 'false' }])
  })

  it.each([true, false])('preserves the article deduplication key on dynamic detail available=%s', async available => {
    const { client, queries, items, state } = fixture({ [paths.dynamicDetail]: {
      item: dynamic('11', 'DYNAMIC_TYPE_WORD', {}, '动态详情'),
    } })
    state.failed.set(paths.article, 503)
    if (!available) state.failed.set(paths.dynamicDetail, 503)
    items.push(dynamic('11', 'DYNAMIC_TYPE_ARTICLE', { article: { id: 10, title: '专栏' } }, '列表正文'))
    const update = await client.userFeed('7', { dynamic: '9' })
    expect(update.events).toMatchObject([{ kind: 'dynamic', key: 'article:cv10', cursor: '11', card: { type: 'dynamic', id: '11',
      author: enrichedAuthor, description: available ? '动态详情' : '列表正文' } }])
    expect(queries(paths.dynamicDetail)).toMatchObject([{ id: '11' }])
    expect(queries(paths.card)).toEqual([{ mid: '7', photo: 'false' }])
  })

  it.each([true, false])('enriches a live start with room detail available=%s', async available => {
    const cover = 'https://i0.hdslb.com/room.jpg'
    const { client, queries, state } = fixture({ [paths.roomDetail]: {
      room_info: { room_id: 10, uid: 7, title: '直播详情', live_time: 95, parent_area_name: '音乐', area_name: '演奏', user_cover: cover },
      anchor_info: { base_info: { uname: '主播' } }, watched_show: { text_large: '2万人看过' },
    }, [paths.room]: {} })
    if (!available) {
      state.failed.set(paths.roomDetail, 503)
      state.failed.set(paths.room, 503)
    }
    state.status = 1
    const update = await client.userFeed('7', { live: '0' })
    expect(update.events).toMatchObject([{ kind: 'live', key: 'live:7:10:100:1', cursor: '1', card: { type: 'live', roomId: '10',
      author: { ...enrichedAuthor, name: available ? '主播' : 'UP 主' }, liveStatus: 1, publishedAt: 100,
      ...(available ? { title: '直播详情', cover: { url: cover }, stats: [{ label: '人气', value: '2万人看过' },
        { label: '分区', value: '音乐 · 演奏' }] } : { title: '直播间' }) } }])
    expect((await client.userFeed('7', update.cursors)).events).toEqual([])
    expect(queries(paths.roomDetail)).toEqual([{ room_id: '10' }])
    expect(queries(paths.card)).toEqual([{ mid: '7', photo: 'false' }])
  })

  it('baselines signed articles, excludes automatic posts, and preserves independent video dynamics', async () => {
    const { client, request, articles, items, videos } = fixture()
    articles.push(article(9, 90))
    const baseline = await client.userFeed('7', {})
    expect(baseline).toMatchObject({ events: [], cursors: { article: '9', articleTime: '90' } })
    const address = new URL(request.mock.calls.find(([url]) => new URL(url).pathname === paths.article)![0])
    expect(Object.fromEntries(address.searchParams)).toMatchObject({ mid: '7', pn: '1', ps: '12', sort: 'publish_time', w_rid: expect.any(String), wts: expect.any(String) })

    articles.unshift(article(10, 110))
    videos.push({ bvid, title: '新投稿', created: 110, length: '00:42' })
    const archive = { type: 'MAJOR_TYPE_ARCHIVE', archive: { bvid, title: '新投稿' } }
    items.push(
      dynamic('14', 'DYNAMIC_TYPE_AV', archive, '视频背后的故事'),
      dynamic('13', 'DYNAMIC_TYPE_AV', archive, '投稿了视频'),
      dynamic('12', 'DYNAMIC_TYPE_ARTICLE', { article: { id: 10, title: '新专栏' } }),
      dynamic('11', 'DYNAMIC_TYPE_LIVE_RCMD', {}),
    )
    const update = await client.userFeed('7', baseline.cursors)
    expect(update.events).toEqual([
      expect.objectContaining({ kind: 'article', key: 'article:cv10', card: expect.objectContaining({ type: 'article', title: '专栏 10' }) }),
      expect.objectContaining({ kind: 'dynamic', key: 'dynamic:14' }),
      expect.objectContaining({ kind: 'video', key: `video:${bvid}`, videoBvid: bvid, videoDuration: 42 }),
    ])
    expect((await client.userFeed('7', update.cursors)).events).toEqual([])
  })

  it('isolates logged-in failures, retains previous cursors and falls back to dynamic articles', async () => {
    const { client, state, articles, items } = fixture()
    articles.push(article(9, 90))
    const baseline = await client.userFeed('7', {})
    state.failed.set(paths.video, 429)
    state.failed.set(paths.article, 500)
    items.push(dynamic('11', 'DYNAMIC_TYPE_ARTICLE', { article: { id: 10, title: '新专栏' } }))
    const update = await client.userFeed('7', baseline.cursors)
    expect(update).toMatchObject({ riskCode: -429, cursors: { video: '0', article: '9', dynamic: '11' } })
    expect(update.events.map(event => event.key)).toEqual(['article:cv10'])
    state.failed.set(paths.dynamic, 500)
    state.failed.set(paths.profile, 500)
    await expect(client.userFeed('7', update.cursors)).rejects.toMatchObject({ code: -429 })
  })

  it('keeps the same live session across carousel and unknown states', async () => {
    const { client, state } = fixture()
    const baseline = await client.userFeed('7', {})
    state.status = 1
    const live = await client.userFeed('7', baseline.cursors)
    expect(live.events).toEqual([expect.objectContaining({ kind: 'live' })])
    for (const status of [2, 77, 1]) {
      state.status = status
      const next = await client.userFeed('7', live.cursors)
      expect(next.events).toEqual([])
      expect(next.cursors).toEqual(live.cursors)
    }
    state.start++
    expect((await client.userFeed('7', live.cursors)).events[0].key).not.toBe(live.events[0].key)
  })
})
