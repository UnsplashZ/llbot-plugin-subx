import { describe, expect, it, vi } from 'vitest'
import { BiliClient } from '../../../src/core/bilibili/client.js'
import type { HttpClient } from '../../../src/types.js'

const paths = {
  article: '/x/space/article', dynamic: '/x/polymer/web-dynamic/v1/feed/space',
  video: '/x/space/wbi/arc/search', profile: '/x/space/wbi/acc/info', nav: '/x/web-interface/nav',
}
const ok = (data: unknown) => ({ code: 0, data })
const bvid = 'BV1xx411c7mD'

function fixture() {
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
    }
    const status = state.failed.get(pathname) ?? 200
    if (!Object.hasOwn(results, pathname)) throw new Error(`Unexpected route ${pathname}`)
    return { url: address, status, headers: new Headers(), body: Buffer.from(JSON.stringify(ok(results[pathname]))) }
  })
  const http: HttpClient = { request, json: vi.fn(), text: vi.fn() }
  const client = new BiliClient(http, { get: async () => ({ cookie: 'SESSDATA=test-session', refreshToken: null }) })
  return { client, request, state, items, articles, videos }
}

const article = (id: number, publish_time: number) => ({ id, title: `专栏 ${id}`, summary: '摘要', publish_time })
const dynamic = (id: string, type: string, major: unknown, text?: string) => ({ id_str: id, type, modules: {
  module_author: { name: 'UP 主', mid: 7, pub_ts: 110 }, module_dynamic: { major, desc: text ? { text } : undefined },
} })

describe('UP 主订阅 feed', () => {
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
