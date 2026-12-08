import { describe, expect, it, vi } from 'vitest'
import type { HttpClient, HttpOptions, LinkDescriptor } from '../../../src/types.js'
import { BiliApiError, BiliClient } from '../../../src/core/bilibili/client.js'

const paths = {
  spi: '/x/frontend/finger/spi', card: '/x/web-interface/card', oldRoom: '/room/v1/Room/getRoomInfoOld',
  nav: '/x/web-interface/nav', view: '/x/web-interface/view', season: '/pgc/view/web/season', review: '/pgc/review/user',
  detail: '/x/polymer/web-dynamic/v1/detail', dynamics: '/x/polymer/web-dynamic/v1/feed/space', article: '/x/article/viewinfo',
  profile: '/x/space/wbi/acc/info', followers: '/x/relation/stat', videos: '/x/space/wbi/arc/search',
  room: '/room/v1/Room/get_info', anchor: '/live_user/v1/Master/info', favorites: '/x/v3/fav/resource/list',
  roomDetails: '/xlive/web-room/v1/index/getInfoByRoom', upstat: '/x/space/upstat',
  opus: '/x/polymer/web-dynamic/v1/opus/detail', vote: '/x/vote/vote_info',
  audio: '/audio/music-service-c/web/song/info', menu: '/audio/music-service-c/web/menu/info', songs: '/audio/music-service-c/web/song/of-menu',
  topic: '/x/topic/web/details/top', collection: '/x/polymer/web-space/seasons_archives_list', series: '/x/series/series',
  seriesArchives: '/x/series/archives', articles: '/x/article/list/web/articles', note: '/x/note/publish/info', course: '/pugv/view/web/season',
}
const cdn = 'https://i0.hdslb.com'
const face = `${cdn}/face.jpg`, cover = `${cdn}/cover.jpg`
const owner = { name: '作者', face, official_verify: { type: 1, desc: '认证说明' } }
const nav = { code: -101, data: { wbi_img: { img_url: `${cdn}/${'a'.repeat(32)}.png`, sub_url: `${cdn}/${'b'.repeat(32)}.png` } } }
const ok = (data: unknown) => ({ code: 0, data })
interface Reply { status?: number; body: string; url?: string }
type Route = (url: URL) => unknown
function fixture(routes: Record<string, Route>, cookie: string | null = 'SESSDATA=test-value') {
  const calls: { url: URL; options?: HttpOptions }[] = [], signal = new AbortController().signal
  const requests: typeof calls = []
  const http: HttpClient = {
    async request(address, options) {
      const url = new URL(address)
      requests.push({ url, options })
      if (url.pathname !== paths.spi || routes[paths.spi]) calls.push({ url, options })
      const reply = (routes[url.pathname] ?? (url.pathname === paths.nav ? () => nav : undefined))?.(url)
      if (reply === undefined) throw new Error(`Unconfigured mock: ${url.pathname}`)
      const raw = reply as Reply
      return { url: raw.url ?? address, headers: new Headers(), status: raw.status ?? 200, body: Buffer.from(raw.body ?? JSON.stringify(reply)) }
    },
    async json() { throw new Error('Unexpected JSON call') }, async text() { throw new Error('Unexpected text call') },
  }
  return { client: new BiliClient(http, { get: async () => ({ cookie, refreshToken: null }) }, signal), calls, requests, signal }
}
function link(type: LinkDescriptor['type'], id: string, meta: LinkDescriptor['meta'] = {}): LinkDescriptor {
  return { type, id, key: `${type}:${id}`, url: `https://www.bilibili.com/${type}/${id}`, meta }
}
function dynamic(id: string, ts = 100, pinned = false) {
  return { id_str: id, modules: { module_author: { ...owner, pub_ts: ts }, module_tag: pinned ? { text: '置顶' } : undefined,
    module_dynamic: { desc: { text: `post ${id}` } }, module_stat: { like: { count: 7 } } } }
}
const season = { season_id: 56, season_title: '番剧', evaluate: '简介', cover, stat: { views: 2 }, episodes: [{ id: 78, long_title: '第一话', pub_time: 100, duration: 60000 }] }

describe('Bilibili fingerprints', () => {
  it('deduplicates concurrent SPI requests, caches for six hours and passes the cookie to WBI', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const { client, calls } = fixture({
        [paths.spi]: () => ok({ b_3: 'finger-three', b_4: 'finger-four' }),
        [paths.profile]: () => ok({ ...owner }), [paths.followers]: () => ok({ follower: 1 }),
      }, null)
      await Promise.all([client.resolve(link('user', '7')), client.resolve(link('user', '8'))])
      expect(calls.filter(call => call.url.pathname === paths.spi)).toHaveLength(1)
      expect(calls.filter(call => call.url.pathname !== paths.spi).every(call => call.options?.headers?.Cookie === 'buvid3=finger-three; buvid4=finger-four')).toBe(true)
      expect(calls.find(call => call.url.pathname === paths.nav)?.options?.headers?.Cookie).toContain('buvid4=finger-four')
      clock.mockReturnValue(6 * 3600_000 + 1001)
      await client.resolve(link('user', '7'))
      expect(calls.filter(call => call.url.pathname === paths.spi)).toHaveLength(2)
    } finally { clock.mockRestore() }
  })
  it('keeps configured fingerprints without requesting SPI', async () => {
    const cookie = 'SESSDATA=session; buvid3=existing; buvid4=original'
    const { client, requests } = fixture({ [paths.view]: () => ok({ title: 'video' }) }, cookie)
    await client.resolve(link('video', 'av1'))
    expect(requests).toHaveLength(1)
    expect(requests[0].options?.headers?.Cookie).toBe(cookie)
  })
  it.each([
    undefined,
    () => ({ status: 503, body: '' }),
    () => ({ status: 201, body: JSON.stringify(ok({ b_3: 'three', b_4: 'four' })) }),
    () => ({ body: 'not JSON' }),
    () => ({ code: -352 }),
    () => ok({ b_3: 'only-three' }),
    () => ok({ b_3: 'unsafe;cookie', b_4: 'four' }),
  ])('silently retains the original cookie when SPI fails: %s', async reply => {
    const { client, requests } = fixture({ ...(reply ? { [paths.spi]: reply } : {}), [paths.view]: () => ok({ title: 'video' }) })
    await client.resolve(link('video', 'av1'))
    await client.resolve(link('video', 'av2'))
    expect(requests.filter(call => call.url.pathname === paths.spi)).toHaveLength(1)
    expect(requests.filter(call => call.url.pathname === paths.view).every(call => call.options?.headers?.Cookie === 'SESSDATA=test-value')).toBe(true)
  })
  it.each([true, false])('checks login using the current nav response: %s', async isLogin => {
    const { client } = fixture({ [paths.nav]: () => ({ code: isLogin ? 0 : -101, data: { isLogin } }) })
    expect(await client.isLoggedIn()).toBe(isLogin)
  })
  it('appends a generated fingerprint without changing login cookies', async () => {
    const { client, calls } = fixture({ [paths.spi]: () => ok({ b_3: 'three', b_4: 'four' }), [paths.view]: () => ok({ title: 'video' }) })
    await client.resolve(link('video', 'av1'))
    expect(calls.at(-1)?.options?.headers?.Cookie).toBe('SESSDATA=test-value; buvid3=three; buvid4=four')
  })
})

describe('content API', () => {
  it('keeps plain dynamic and repost titles empty instead of duplicating the first line', async () => {
    const post = dynamic('123'), original = dynamic('122')
    const { client } = fixture({ [paths.detail]: () => ok({ item: { ...post, orig: original,
      modules: { ...post.modules, module_dynamic: { desc: { text: '#原神# #妮露#\n#生日快乐#' } } },
    } }) })
    expect(await client.resolve(link('dynamic', '123'))).toMatchObject({ title: '', description: '#原神# #妮露#\n#生日快乐#', original: { title: '', description: 'post 122' } })
  })
  it.each(['opus', 'archive', 'article', 'common'])('preserves the independent %s title on the dynamic and its original', async major => {
    const post = dynamic('123'), original = dynamic('122')
    const modules = { ...post.modules, module_dynamic: { desc: { text: '正文' }, major: { [major]: { title: '独立标题' } } } }
    const { client } = fixture({ [paths.detail]: () => ok({ item: { ...post, modules, orig: { ...original, modules } } }) })
    expect(await client.resolve(link('dynamic', '123'))).toMatchObject({ title: '独立标题', original: { title: '独立标题' } })
  })
  it.each([0, 1, -1])('maps verification type %i, level, pendant, decoration and VIP without changing legacy fields', async type => {
    const post = dynamic('123')
    const richOwner = { ...owner, official_verify: { type, desc: '说明' }, level_info: { current_level: 6 },
      pendant: { image: '//i0.hdslb.com/frame.png' }, decorate: { card_url: '//i0.hdslb.com/decoration.png', fan: { num_str: '00123', color: '#123456' } },
      vip: { status: 1, label: { text: '年度大会员' } } }
    const { client } = fixture({ [paths.detail]: () => ok({ item: { ...post, modules: { ...post.modules, module_author: richOwner } } }) })
    expect((await client.resolve(link('dynamic', '123'))).author).toMatchObject({ name: '作者', verified: type >= 0,
      verifyType: type >= 0 ? type : undefined, level: 6, pendant: 'https://i0.hdslb.com/frame.png',
      decorationCard: 'https://i0.hdslb.com/decoration.png', fanNumber: '00123', fanColor: '#123456', vipLabel: '年度大会员', label: '说明' })
  })
  it.each([
    { fan: { num_desc: '000061', num_str: '0061', color: '#79c444' }, expected: '000061' },
    { fan: { num_str: '0061', color: '#79c444' }, expected: '0061' },
    { fan: { color: '#79c444' }, expected: '61' },
  ])('preserves decoration serial formatting and color from the API: $expected', async ({ fan, expected }) => {
    const post = dynamic('123')
    const { client } = fixture({ [paths.detail]: () => ok({ item: { ...post, modules: { ...post.modules,
      module_author: { ...owner, decoration_card: { card_url: cover, card_number: 61, fan } },
    } } }) })
    expect((await client.resolve(link('dynamic', '123'))).author).toMatchObject({
      decorationCard: cover, fanNumber: expected, fanColor: '#79c444',
    })
  })
  it.each([['av15', 'aid', '15'], ['BV1ab411c7de', 'bvid', 'BV1ab411c7de']])('maps video %s and credential scope', async (id, param, expected) => {
    const { client, calls, signal } = fixture({ [paths.view]: () => ok({ title: '视频', desc: '简介', pic: cover, dimension: { width: 1920, height: 1080 }, owner, duration: 83, pubdate: 500, stat: { view: 75, like: 3 } }) })
    const card = await client.resolve(link('video', id))
    expect(card).toMatchObject({ id, type: 'video', title: '视频', description: '简介', cover: { url: cover, width: 1920, height: 1080 }, author: { name: '作者', avatar: face, verified: true }, duration: 83, publishedAt: 500, stats: [{ label: '播放', value: 75 }, { label: '点赞', value: 3 }] })
    expect(calls[0].url.searchParams.get(param)).toBe(expected)
    expect(calls[0].options).toMatchObject({ signal, allowedHosts: ['api.bilibili.com'], followRedirects: false, headers: { Cookie: 'SESSDATA=test-value', Referer: 'https://www.bilibili.com/', 'User-Agent': expect.stringContaining('Mozilla') } })
  })
  it.each([['bangumi', '56', 'season_id'], ['ep', '78', 'ep_id'], ['media', '90', 'season_id']] as const)('maps %s to a canonical season', async (type, id, param) => {
    const { client, calls } = fixture({ [paths.season]: () => ({ code: 0, result: season }), [paths.review]: () => ({ code: 0, result: { media: { season_id: 56 } } }) })
    const card = await client.resolve(link(type, id))
    expect(card).toMatchObject({ type, id, seasonId: '56', title: type === 'ep' ? '番剧 · 第一话' : '番剧', cover: { url: cover } })
    if (type === 'ep') expect(card.duration).toBe(60)
    if (type === 'media') expect(calls[0].url.searchParams.get('media_id')).toBe('90')
    expect(calls.at(-1)?.url.searchParams.get(param)).toBe(type === 'ep' ? '78' : '56')
  })
  it.each(['opus', 'dynamic'] as const)('maps %s pictures and nested reposts', async type => {
    const orig = dynamic('123'), post = dynamic('125')
    const data = { ...post, modules: { ...post.modules, module_dynamic: { major: { opus: { title: '图文', summary: { rich_text_nodes: [{ text: '文' }, { text: '字' }] }, pics: [{ url: '//i0.hdslb.com/cover.jpg', width: 300, height: 400 }] } } } }, orig: { ...dynamic('124'), orig } }
    const { client, calls } = fixture({ [paths.detail]: () => ok({ item: data }) })
    expect(await client.resolve(link(type, '125'))).toMatchObject({ type, title: '图文', description: '文字', images: [{ url: cover, width: 300, height: 400 }], media: [{ type: 'image', url: cover }], author: { avatar: face, verified: true }, stats: [{ label: '点赞', value: 7 }], original: { id: '124', original: { id: '123', description: 'post 123' } } })
    expect(calls[0].url.searchParams.get('id')).toBe('125')
  })
  it('preserves Live Photo posters and dimensions on a dynamic', async () => {
    const post = dynamic('81'), motion = `${cdn}/motion.mp4`
    const { client } = fixture({ [paths.detail]: () => ok({ item: { ...post, modules: { ...post.modules,
      module_dynamic: { major: { draw: { items: [{ src: cover, width: 1920, height: 1080, live_url: motion }] } } },
    } } }) })
    expect(await client.resolve(link('dynamic', '81'))).toMatchObject({ images: [{ url: cover, width: 1920, height: 1080 }], media: [{ type: 'live_photo', url: motion, poster: cover }] })
  })
  it('uses canonical article HTML only when viewinfo lacks body text', async () => {
    const { client, calls } = fixture({ [paths.article]: () => ok({ title: '专栏', author_name: '作者', author_face: face, image_urls: [cover], stats: { view: 20 } }), '/read/cv77': () => ({ body: '<div id="read-article-holder"><p>正文 &amp; 实例</p><script>tracking()</script></div><p>导航</p>' }) })
    expect(await client.resolve({ ...link('article', '77'), url: 'https://example.com/untrusted' })).toMatchObject({ title: '专栏', description: '正文 & 实例', cover: { url: cover }, author: { avatar: face } })
    expect(calls[1].url.hostname).toBe('www.bilibili.com')
    expect(calls[1].options?.allowedHosts).toEqual(['www.bilibili.com'])
  })
  it('maps a live room and its anchor', async () => {
    const { client, calls } = fixture({ [paths.roomDetails]: () => ({ code: -404 }),
      [paths.room]: () => ok({ room_id: 99, title: '开播', uid: 81, live_status: 1, user_cover: cover, online: 75 }), [paths.anchor]: () => ok({ info: { uname: '主播', face } }),
      [paths.card]: () => ok({ card: { ...owner, level: 5 } }),
    })
    expect(await client.resolve(link('live', '13'))).toMatchObject({ title: '开播', roomId: '99', liveStatus: 1,
      author: { uid: '81', name: '主播', avatar: face, level: 5 }, stats: [{ label: '人气', value: 75 }] })
    expect(calls.map(call => call.url.pathname)).toEqual([paths.roomDetails, paths.room, paths.anchor, paths.card])
    expect(calls.slice(0, 3).map(call => call.url.search)).toEqual(['?room_id=13', '?room_id=13', '?uid=81'])
    expect(calls.slice(0, 3).every(call => call.options?.allowedHosts?.join() === 'api.live.bilibili.com')).toBe(true)
  })
  it('uses WBI for profiles and relation/stat for follower counts', async () => {
    const { client, calls } = fixture({ [paths.profile]: () => ok({ ...owner, sign: '个签', top_photo: cover }), [paths.followers]: () => ok({ follower: 98, following: 7 }) }, null)
    expect(await client.resolve(link('user', '9223372036854775807'))).toMatchObject({ author: { name: '作者', verified: true }, title: '作者', description: '个签', stats: [{ label: '粉丝', value: 98 }, { label: '关注', value: 7 }] })
    expect(calls[1].url.searchParams.get('mid')).toBe('9223372036854775807')
    expect(calls[1].url.searchParams.get('w_rid')).toMatch(/^[a-f\d]{32}$/)
    expect(calls[2].url.searchParams.get('vmid')).toBe('9223372036854775807')
    expect(calls.every(call => call.options?.headers?.Cookie === undefined)).toBe(true)
  })
  it.each([-352, -412, -403])('falls back from profile risk %i to the anonymous card endpoint', async code => {
    const { client, calls } = fixture({
      [paths.profile]: () => ({ code }),
      [paths.card]: () => ok({ card: { ...owner, sign: '个签', attention: 7, level_info: { current_level: 6 },
        vip: { status: 1 }, pendant: { image: cover }, space: { l_img: cover } }, follower: 98, like_num: 101 }),
    }, null)
    expect(await client.resolve(link('user', '7'))).toMatchObject({ title: '作者', description: '个签', cover: { url: cover },
      author: { name: '作者', avatar: face, level: 6, verified: true, vipLabel: '大会员', pendant: cover },
      stats: [{ label: '粉丝', value: 98 }, { label: '关注', value: 7 }, { label: '获赞', value: 101 }] })
    expect(Object.fromEntries(calls.find(call => call.url.pathname === paths.card)!.url.searchParams)).toEqual({ mid: '7', photo: 'true' })
    expect(calls.some(call => call.url.pathname === paths.followers)).toBe(false)
  })
  it('does not fall back for missing users', async () => {
    const { client, calls } = fixture({ [paths.profile]: () => ({ code: -404 }) }, null)
    await expect(client.resolve(link('user', '7'))).rejects.toMatchObject({ code: -404 })
    expect(calls.some(call => call.url.pathname === paths.card)).toBe(false)
  })
})

describe('resolved author enrichment', () => {
  const enrichedOwner = { mid: '7', name: 'Profile name', face: `${cdn}/profile.jpg`, level_info: { current_level: 6 },
    official_verify: { type: 1, desc: 'Official account' }, pendant: { image: `${cdn}/frame.png` },
    vip: { status: 1, label: { text: '年度大会员' } } }
  it.each(['video', 'dynamic', 'opus', 'article'] as const)('fills missing %s author fields from the card endpoint', async type => {
    const primaryOwner = { mid: '7', name: 'Primary name', face }
    const post = dynamic('123')
    const { client, calls } = fixture({
      [paths.view]: () => ok({ title: 'Video', owner: primaryOwner }),
      [paths.detail]: () => ok({ item: { ...post, modules: { ...post.modules, module_author: primaryOwner } } }),
      [paths.article]: () => ok({ title: 'Article', summary: 'Text', author: primaryOwner }),
      [paths.card]: () => ok({ card: enrichedOwner }),
    })
    const card = await client.resolve(link(type, '123'))
    expect(card.author).toMatchObject({ uid: '7', name: 'Primary name', avatar: face, level: 6, verifyType: 1,
      verified: true, label: 'Official account', pendant: `${cdn}/frame.png`, vipLabel: '年度大会员' })
    const request = calls.find(call => call.url.pathname === paths.card)!
    expect(Object.fromEntries(request.url.searchParams)).toEqual({ mid: '7', photo: 'false' })
  })
  it('preserves primary metadata, including level zero and false verification', async () => {
    const primaryOwner = { ...owner, mid: 7, level: 0, official_verify: { type: -1, desc: 'Primary label' },
      pendant: `${cdn}/primary-frame.png`, vip: { label: { text: 'Primary VIP' } } }
    const { client } = fixture({ [paths.view]: () => ok({ title: 'Video', owner: primaryOwner }), [paths.card]: () => ok({ card: enrichedOwner }) })
    expect((await client.resolve(link('video', 'av1'))).author).toMatchObject({ name: '作者', avatar: face, level: 0, verified: false,
      verifyType: 1, label: 'Primary label', pendant: `${cdn}/primary-frame.png`, vipLabel: 'Primary VIP' })
  })
  it('shares cached profiles across content types and refreshes them after ten minutes', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const post = dynamic('123')
      const { client, calls } = fixture({
        [paths.view]: () => ok({ title: 'Video', owner: { ...owner, mid: '7' } }),
        [paths.detail]: () => ok({ item: { ...post, modules: { ...post.modules, module_author: { ...owner, mid: '7' } } } }),
        [paths.card]: () => ok({ card: enrichedOwner }),
      })
      await client.resolve(link('video', 'av1'))
      await client.resolve(link('dynamic', '123'))
      expect(calls.filter(call => call.url.pathname === paths.card)).toHaveLength(1)
      clock.mockReturnValue(1000 + 10 * 60 * 1000)
      await client.resolve(link('video', 'av2'))
      expect(calls.filter(call => call.url.pathname === paths.card)).toHaveLength(2)
    } finally { clock.mockRestore() }
  })
  it.each([undefined, () => ({ code: -412 }), () => ({ body: 'invalid JSON' }), () => ok({ card: null })])('keeps the primary author when enrichment fails: %s', async reply => {
    const { client, calls } = fixture({ [paths.view]: () => ok({ title: 'Video', owner: { ...owner, mid: '7' } }),
      ...(reply ? { [paths.card]: reply } : {}) })
    expect((await client.resolve(link('video', 'av1'))).author).toMatchObject({ uid: '7', name: '作者', avatar: face, verifyType: 1 })
    expect((await client.resolve(link('video', 'av2'))).author?.level).toBeUndefined()
    expect(calls.filter(call => call.url.pathname === paths.card)).toHaveLength(2)
  })
  it.each([{ ...owner }, { ...enrichedOwner }])('skips lookup without a UID or with complete metadata', async primaryOwner => {
    const { client, calls } = fixture({ [paths.view]: () => ok({ title: 'Video', owner: primaryOwner }) })
    await client.resolve(link('video', 'av1'))
    expect(calls.some(call => call.url.pathname === paths.card)).toBe(false)
  })
  it('uses the article UID when the article API returns a scalar author', async () => {
    const { client } = fixture({ [paths.article]: () => ok({ title: 'Article', summary: 'Text', mid: 7, author: 'Primary author', author_face: face }),
      [paths.card]: () => ok({ card: enrichedOwner }) })
    expect((await client.resolve(link('article', '123'))).author).toMatchObject({ uid: '7', name: 'Primary author', avatar: face, level: 6 })
  })
  it('shares one author lookup across new video and dynamic subscription events', async () => {
    const post = dynamic('8')
    const { client, calls } = feedFixture({
      [paths.dynamics]: () => ok({ items: [{ ...post, modules: { ...post.modules, module_author: { ...owner, mid: '7' } } }], has_more: false }),
      [paths.videos]: () => ok({ list: { vlist: [{ bvid: 'BVnew', title: 'Video', created: 110, owner: { name: '作者', mid: '7' } }] } }),
      [paths.card]: () => ok({ card: enrichedOwner }),
    })
    const feed = await client.userFeed('7', { dynamic: '7', video: 'BVold', videoTime: '90', live: '0' })
    expect(feed.events).toHaveLength(2)
    for (const event of feed.events) expect(event.card.author).toMatchObject({ uid: '7', level: 6 })
    expect(calls.filter(call => call.url.pathname === paths.card)).toHaveLength(1)
  })
})

describe('long-tail dispatch', () => {
  const media = [{ id: 88, title: '作品', cover, pic: cover }]
  const cases: { type: LinkDescriptor['type']; meta?: Record<string, string>; host?: string; routes: [string, Record<string, string>, unknown][]; card: object }[] = [
    { type: 'favorite_list', routes: [[paths.favorites, { media_id: '9' }, { info: { title: '收藏', intro: '介绍', upper: owner, media_count: 98 }, medias: media }]], card: { title: '收藏', cover: { url: cover }, author: { avatar: face }, items: [{ id: '88', title: '作品' }], stats: [{ label: '内容', value: 98 }] } },
    { type: 'audio', host: 'www.bilibili.com', routes: [[paths.audio, { sid: '9' }, { title: '歌曲', author: '歌手', intro: '简介', cover, statistic: { play: 4, collect: 3 }, duration: 90 }]], card: { title: '歌曲', duration: 90, author: { name: '歌手' }, stats: [{ label: '播放', value: 4 }, { label: '收藏', value: 3 }] } },
    { type: 'audio_list', host: 'www.bilibili.com', routes: [[paths.menu, { sid: '9' }, { title: '歌单', uname: '作者', cover }], [paths.songs, { sid: '9', pn: '1' }, { totalSize: 45, data: media }]], card: { title: '歌单', items: [{ id: '88', title: '作品' }], stats: [{ label: '曲目', value: 45 }] } },
    { type: 'topic', host: 'app.bilibili.com', routes: [[paths.topic, { topic_id: '9' }, { topic_item: { name: '话题', description: '讨论', icon: cover, view: 9, discuss: 1 } }]], card: { title: '话题', description: '讨论', cover: { url: cover }, stats: [{ label: '浏览', value: 9 }, { label: '讨论', value: 1 }] } },
    { type: 'channel_series', meta: { uid: '7', seriesId: '9', seriesType: 'season' }, routes: [[paths.collection, { mid: '7', season_id: '9' }, { meta: { name: '合集', total: 12 }, archives: media }]], card: { title: '合集', cover: { url: cover }, stats: [{ label: '视频', value: 12 }] } },
    { type: 'channel_series', meta: { uid: '7', seriesId: '9', seriesType: 'series' }, routes: [[paths.series, { series_id: '9' }, { meta: { name: '系列', mid: 7 } }], [paths.seriesArchives, { mid: '7', series_id: '9' }, { page: { total: 15 }, archives: media }]], card: { title: '系列', items: [{ id: '88', title: '作品' }], stats: [{ label: '视频', value: 15 }] } },
    { type: 'article_list', routes: [[paths.articles, { id: '9' }, { list: { name: '文集', summary: '文集介绍', image_url: cover }, articles: media, author: owner }]], card: { title: '文集', description: '文集介绍', items: [{ id: '88', title: '作品' }], author: { name: '作者' } } },
    { type: 'note', routes: [[paths.note, { cvid: '9' }, { title: '笔记', author_name: '作者', content: JSON.stringify([{ insert: '笔记文本' }, { insert: { imageUpload: { url: cover, width: 40, height: 60 } } }]) }]], card: { title: '笔记', description: '笔记文本', images: [{ url: cover, width: 40, height: 60 }], media: [{ type: 'image', url: cover }] } },
    { type: 'cheese_video', meta: { epId: '9' }, routes: [[paths.course, { ep_id: '9' }, { season_id: 11, title: '课程', episodes: [{ id: 9, title: '课时', cover }], up_info: owner }]], card: { title: '课时', seasonId: '11', cover: { url: cover } } },
    { type: 'cheese_video', meta: { seasonId: '9' }, routes: [[paths.course, { season_id: '9' }, { season_id: 9, title: '课程', cover, ep_count: 12 }]], card: { title: '课程', stats: [{ label: '课时', value: 12 }] } },
  ]
  it.each(cases)('maps $type ($card.title)', async test => {
    const { client, calls } = fixture(Object.fromEntries(test.routes.map(([path, , data]) => [path, () => ok(data)])))
    expect(await client.resolve(link(test.type, '9', test.meta))).toMatchObject({ type: test.type, ...test.card })
    expect(calls.map(call => call.url.pathname)).toEqual(test.routes.map(([path]) => path))
    for (const [i, call] of calls.entries()) {
      const host = test.host ?? 'api.bilibili.com'
      expect(call.url.hostname).toBe(host)
      expect(call.options?.allowedHosts).toEqual([host])
      expect(Object.fromEntries(call.url.searchParams)).toMatchObject(test.routes[i][1])
    }
  })
})

describe('Wave 1A dynamic parsing', () => {
  const voice = `${cdn}/emoji.png`
  const word = (words: string) => ({ type: 'TEXT_NODE_TYPE_WORD', word: { words } })
  const detail = (paragraphs: unknown[], basic?: object) => ({ item: { basic, modules: [
    { module_type: 'MODULE_TYPE_TITLE', module_title: { text: '长图文' } },
    { module_type: 'MODULE_TYPE_CONTENT', module_content: { paragraphs } },
  ] } })

  it('loads Opus paragraphs and retains structured text, topics, and actual pictures', async () => {
    const post = dynamic('125')
    const names = ['TEXT', 'EMOJI', 'AT', 'LINK', 'WEB', 'URL', 'BV', 'VOTE', 'LOTTERY', 'GOODS']
    const rich = names.map(type => ({ type: 'TEXT_NODE_TYPE_RICH', rich: {
      type: `RICH_TEXT_NODE_TYPE_${type}`, text: type, jump_url: '/video/BV123', emoji: { icon_url: voice },
    } }))
    const { client, calls } = fixture({
      [paths.detail]: () => ok({ item: { ...post, modules: { ...post.modules, module_dynamic: {
        desc: { text: '截断[图片][图片]…' }, topic: { name: '话题名称', jump_url: '//www.bilibili.com/topic/8' },
      } } } }),
      [paths.opus]: () => ok(detail([
        { para_type: 1, text: { nodes: [word('完整正文 [图片]'), ...rich] } },
        { para_type: 1, text: { nodes: [word('第二段')] } },
        { para_type: 2, pic: { pics: [{ url: cover, width: 360, height: 240 }] } },
      ])),
    })
    const card = await client.resolve(link('dynamic', '125'))
    expect(card).toMatchObject({ title: '长图文', description: `完整正文\n${names.join('')}\n第二段`,
      cover: { url: cover, width: 360, height: 240 }, images: [{ url: cover }], media: [{ type: 'image', url: cover }] })
    expect(card.richText?.map(node => node.type)).toEqual(['topic', 'text', 'text', 'text', 'emoji', 'at', 'link', 'link', 'link', 'bv', 'vote', 'lottery', 'goods', 'text', 'text'])
    expect(card.richText?.[0]).toEqual({ type: 'topic', text: '#话题名称#', url: 'https://www.bilibili.com/topic/8' })
    expect(card.richText?.find(node => node.type === 'emoji')?.emojiUrl).toBe(voice)
    expect(card.richText?.every(node => !node.text.includes('[图片]'))).toBe(true)
    expect(calls.find(call => call.url.pathname === paths.opus)?.url.search).toBe('?id=125')
  })

  it('loads paragraph links when resolving a native Opus after the dynamic endpoint fails', async () => {
    const { client } = fixture({ [paths.detail]: () => ({ code: -404 }), [paths.opus]: () => ok(detail([
      { para_type: 1, text: { nodes: [word('正文')] } },
      { para_type: 6, link_card: { card_type: 'LINK_CARD_TYPE_UGC', card: { ugc: { title: '相关视频', bvid: 'BV123' } } } },
      { para_type: 6, link_card: { card_type: 'LINK_CARD_TYPE_EVA3_VOTE', card: { eva3_vote: { title: '附加投票', vote_id: 4 } } } },
    ])), [paths.vote]: () => ok({ info: { options: [{ desc: '赞成', cnt: 9 }] } }) })
    expect(await client.resolve(link('opus', '125'))).toMatchObject({ type: 'opus', description: '正文',
      embeddedCards: [{ kind: 'link_card', title: '相关视频', url: 'https://www.bilibili.com/video/BV123' }],
      vote: { voteId: '4', title: '附加投票', options: [{ desc: '赞成', count: 9 }] } })
  })

  it.each([
    { basic: { comment_type: 12, comment_id_str: '77' } },
    { basic: { article_type: 1, rid_str: '77' } },
    { basic: { jump_url: '//www.bilibili.com/read/cv77?from=opus' } },
  ])('resolves article Opus markers %o to a cv and preserves the canonical URL', async fields => {
    const { client, calls } = fixture({ [paths.detail]: () => ok({ item: { ...dynamic('125'), ...fields } }),
      [paths.article]: () => ok({ title: '专栏标题', summary: '专栏摘要', ptime: 321, image_urls: [cover] }),
    })
    expect(await client.resolve(link('opus', '125'))).toMatchObject({ type: 'article', id: '77',
      canonicalUrl: 'https://www.bilibili.com/opus/125', title: '专栏标题', description: '专栏摘要', cover: { url: cover }, publishedAt: 321 })
    expect(calls.find(call => call.url.pathname === paths.article)?.url.search).toBe('?id=77')
  })

  it('parses wrapped article originals, deduplicates topics and embedded cards, and degrades unavailable votes', async () => {
    const post = dynamic('125'), orig = dynamic('124')
    const common = { title: '推荐', cover, jump_url: '/video/BV123?spm_id_from=1' }
    const module_dynamic = {
      desc: { text: '图文[图片][图片]…' },
      major: { opus: { jump_url: '/read/cv77' }, common,
        live_rcmd: { content: JSON.stringify({ live_play_info: { title: '直播', room_id: 19, watched_show: { num: 0 } } }) },
        pgc: { title: '番剧' }, archive: { title: '视频' }, article: { title: '专栏' }, ugc_season: { title: '合集' },
        courses: { title: '课程' }, medialist: { title: '收藏' },
      },
      additional: { common, opus_link_cards: [{ title: common.title, subtitle: '详情', jump_url: '/video/BV123' }],
        vote: { vote_id: 6, title: '投票', items: [{ desc: '甲', cnt: 0, image: cover }] } },
    }
    const { client } = fixture({
      [paths.detail]: () => ok({ item: { ...post,
        modules: { ...post.modules, module_dynamic: { topic: { name: '已有' }, desc: { rich_text_nodes: [{ type: 'TOPIC', text: '#已有#' }] } } },
        orig: { item: { ...orig, modules: { ...orig.modules, module_dynamic } } },
      } }),
      [paths.opus]: () => ({ code: -404 }),
      [paths.article]: () => ok({ title: '专栏', summary: '完整摘要 [图片]', image_urls: [cover] }),
      [paths.vote]: () => ({ code: -404 }),
    })
    const card = await client.resolve(link('dynamic', '125'))
    expect(card).toMatchObject({ isArticleOrig: true, richText: [{ type: 'topic', text: '#已有#' }], original: {
      id: '124', description: '完整摘要', images: [{ url: cover }], vote: { voteId: '6', title: '投票', options: [{ desc: '甲', count: 0, image: cover }] },
    } })
    expect(card.original?.embeddedCards?.map(item => item.title)).toEqual(['视频', '合集', '番剧', '直播', '专栏', '推荐', '课程', '收藏'])
    expect(card.original?.embeddedCards?.find(item => item.kind === 'live')).toMatchObject({ url: 'https://live.bilibili.com/19', stats: [{ label: '人气', value: 0 }] })
    expect(card.original?.embeddedCards?.find(item => item.kind === 'common')?.subtitle).toBe('详情')
  })

  it('hydrates both vote response layouts and keeps zero counts', async () => {
    for (const data of [
      { info: { title: '详情标题', desc: '说明', cnt: 0, choice_cnt: 2, options: [{ desc: '甲', cnt: 0, image: cover }] } },
      { data: { title: '详情标题', desc: '说明', join_num: 0, choice_cnt: 2, choices: [{ desc: '甲', count: 0, image: cover }] } },
    ]) {
      const post = dynamic('125')
      const { client, calls } = fixture({ [paths.detail]: () => ok({ item: { ...post, modules: { ...post.modules, module_dynamic: {
        ...post.modules.module_dynamic, additional: { vote: { vote_id: '6', title: '预览' } },
      } } } }), [paths.vote]: () => ok(data) })
      expect((await client.resolve(link('dynamic', '125'))).vote).toEqual({ voteId: '6', title: '详情标题', desc: '说明', joinNum: 0,
        choiceCnt: 2, options: [{ desc: '甲', count: 0, image: cover }] })
      expect(calls.find(call => call.url.pathname === paths.vote)?.url.search).toBe('?vote_id=6')
    }
  })
})

describe('Wave 1A content metadata', () => {
  it('merges redirected article content and cover without rereading cv metadata', async () => {
    const post = dynamic('125')
    const { client, calls } = fixture({
      [paths.article]: () => ok({ title: '专栏', summary: '摘要', publish_time: 0, ctime: 501, ptime: 502 }),
      '/read/cv77': () => ({ url: 'https://www.bilibili.com/opus/125?from=read', body: '' }),
      [paths.detail]: () => ok({ item: { ...post, modules: { ...post.modules, module_dynamic: {
        desc: { text: '完整正文', rich_text_nodes: [{ text: '完整正文' }] }, major: { draw: { items: [{ url: cover }] } },
      } } } }),
    })
    expect(await client.resolve(link('article', '77'))).toMatchObject({ type: 'article', id: '77', canonicalUrl: 'https://www.bilibili.com/opus/125',
      title: '专栏', description: '完整正文', richText: [{ type: 'text', text: '完整正文' }], cover: { url: cover }, publishedAt: 501 })
    expect(calls.filter(call => call.url.pathname === paths.article)).toHaveLength(1)
  })

  it.each([{ text_large: '2.5万人看过', num: 25000 }, { num: 0 }])('uses canonical live room and watched_show %o', async watched_show => {
    const { client, calls } = fixture({
      [paths.roomDetails]: () => ok({ room_info: { title: '直播', room_id: 1234, uid: 7, online: 999 },
        anchor_info: { base_info: { uname: '主播', face } }, watched_show }),
      [paths.card]: () => ok({ card: { ...owner, level: 4 } }),
    })
    expect(await client.resolve(link('live', '12'))).toMatchObject({ roomId: '1234', author: { name: '主播', uid: '7', level: 4 },
      stats: [{ label: '人气', value: watched_show.text_large ?? watched_show.num }] })
    expect(calls.map(call => call.url.pathname)).toEqual([paths.roomDetails, paths.card])
  })

  it('hydrates the latest of the first five dynamics and records upstat and fan medals', async () => {
    const { client, calls } = fixture({
      [paths.profile]: () => ok({ ...owner, follower: 5, fans_medal: { medal: { medal_name: '勋章', level: 7 } } }),
      [paths.upstat]: () => ok({ archive: { view: 600 }, likes: 0 }),
      [paths.dynamics]: () => ok({ items: [dynamic('1', 99, true), dynamic('2', 200), dynamic('3', 199), dynamic('4', 50), dynamic('5', 201), dynamic('6', 300)] }),
    })
    expect(await client.resolve(link('user', '7'))).toMatchObject({ author: { medalName: '勋章', medalLevel: 7 },
      stats: [{ label: '粉丝', value: 5 }, { label: '播放', value: 600 }, { label: '获赞', value: 0 }],
      latestDynamic: { id: '5', title: '', description: 'post 5', publishedAt: 201 } })
    expect(Object.fromEntries(calls.find(call => call.url.pathname === paths.dynamics)!.url.searchParams))
      .toMatchObject({ host_mid: '7', offset: '', features: 'itemOpusStyle', timezone_offset: '-480' })
  })

  it('deduplicates in-flight author requests and merges decoration, numbers and nameplate', async () => {
    const { client, calls } = fixture({ [paths.view]: () => ok({ title: '视频', owner: { ...owner, mid: 7 } }),
      [paths.card]: () => ok({ card: { ...owner, mid: 7, decoration_card: { card_url: cover, fan: { num_desc: '0007', color: '#f00' }, card_number: 9 },
        nameplate: { name: '铭牌' } } }),
    })
    const result = await Promise.all([client.resolve(link('video', 'av1')), client.resolve(link('video', 'av2'))])
    for (const card of result) expect(card.author).toMatchObject({ decorationCard: cover, fanNumber: '0007', fanColor: '#f00', nameplate: '铭牌' })
    expect(calls.filter(call => call.url.pathname === paths.card)).toHaveLength(1)
  })

  it('retains the full page list and recognizes interactive and charging videos', async () => {
    const { client } = fixture({ [paths.view]: () => ok({ title: '视频', rights: { is_stein_gate: 1, is_charging_arc: 1 },
      pages: [{ page: 1, cid: 101, part: '开场', duration: 30 }, { page: 2, cid: 102, part: '第二部分', duration: 42 }],
    }) })
    expect(await client.resolve(link('video', 'av1'))).toMatchObject({ type: 'interactive_video', isInteractive: true, isCharging: true,
      pages: [{ page: 1, cid: 101, part: '开场', duration: 30 }, { page: 2, cid: 102, part: '第二部分', duration: 42 }] })
  })

  it.each([{ publish: { pub_time_show: '12月7日开播', weekday: 1 }, status: '12月7日开播 · 连载中 · 每周一更新' },
    { publish: { pub_time_show: '12月7日', status_text: '已上线' }, season_type: 3, status: '12月7日 · 已上线' },
  ])('adds season region, style and schedule or film status', async ({ status, ...fields }) => {
    const { client } = fixture({ [paths.season]: () => ok({ ...season, ...fields, areas: [{ name: '日本' }], styles: ['悬疑', { name: '剧情' }] }) })
    expect(await client.resolve(link('bangumi', '56'))).toMatchObject({ subtitle: '日本 · 悬疑/剧情', statusText: status })
  })

  it('uses the first favorite entry when list metadata is absent', async () => {
    const { client } = fixture({ [paths.favorites]: () => ok({ medias: [{ id: 88, title: '第一项', pic: cover }] }) })
    expect(await client.resolve(link('favorite_list', '9'))).toMatchObject({ subtitle: '视频收藏夹', cover: { url: cover },
      items: [{ id: '88', title: '第一项' }], stats: [{ label: '内容', value: 1 }] })
  })

  it.each([['article', '专栏收藏夹'], ['cheese', '课程收藏夹']])('degrades unavailable %s favorites to a typed card', async (type, subtitle) => {
    const { client } = fixture({}, null)
    expect(await client.resolve(link('favorite_list', '9', { favoriteType: type }))).toMatchObject({ title: subtitle, subtitle, items: [] })
  })
})

describe('Wave 1A credential fallback', () => {
  it('fills only buvid4 when buvid3 already exists', async () => {
    const { client, calls } = fixture({ [paths.spi]: () => ok({ b_3: 'generated', b_4: 'four' }), [paths.view]: () => ok({ title: '视频' }) }, 'buvid3=configured')
    await client.resolve(link('video', 'av1'))
    expect(calls.find(call => call.url.pathname === paths.view)?.options?.headers?.Cookie).toBe('buvid3=configured; buvid4=four')
  })

  it.each([0, -101])('retries a public -101 just once with only fingerprint cookies', async secondCode => {
    const cookie = 'SESSDATA=invalid; buvid3=three; buvid4=four; other=value'
    let attempts = 0
    const { client, calls } = fixture({ [paths.view]: () => ++attempts === 1 || secondCode ? { code: -101 } : ok({ title: '视频' }) }, cookie)
    const result = client.resolve(link('video', 'av1'))
    if (secondCode) await expect(result).rejects.toMatchObject({ code: -101 })
    else await expect(result).resolves.toMatchObject({ title: '视频' })
    expect(calls.map(call => call.options?.headers?.Cookie)).toEqual([cookie, 'buvid3=three; buvid4=four'])
  })

  it('exposes the account identity and does not report a stale identity as logged in', async () => {
    const payload = { isLogin: true, mid: '9223372036854775807', uname: '已登录账号' }
    let code = 0
    const { client, calls } = fixture({ [paths.nav]: () => ({ code, data: payload }) })
    expect(await client.getAccountInfo()).toEqual({ loggedIn: true, uid: payload.mid, name: payload.uname })
    code = -101
    expect(await client.getAccountInfo()).toEqual({ loggedIn: false })
    expect(calls.filter(call => call.url.pathname === paths.nav)).toHaveLength(2)
  })
})

function feedFixture(overrides: Record<string, Route> = {}, cookie: string | null = 'SESSDATA=test-value') {
  return fixture({
    [paths.dynamics]: () => ok({ items: [], has_more: false }),
    [paths.videos]: () => ok({ list: { vlist: [] }, page: { count: 0 } }),
    [paths.profile]: () => ok({ name: '作者', live_room: null }),
    ...overrides,
  }, cookie)
}
const video = (bvid: string, created: number) => ({ bvid, created, title: bvid, pic: cover, author: '作者', length: '03:25' })

describe('subscriptions', () => {
  it('gets live status after anonymous profile fallback and detects starts exactly once', async () => {
    let online = false
    const { client, calls } = feedFixture({
      [paths.profile]: () => ({ code: -352 }),
      [paths.card]: () => ok({ card: owner, follower: 1 }),
      [paths.oldRoom]: () => ok({ liveStatus: online ? 1 : 0, roomid: 77 }),
      [paths.room]: () => ok({ title: '开播', live_status: 1, live_time: 90, user_cover: cover }),
    }, null)
    const baseline = await client.userFeed('7', {})
    expect(baseline.cursors.live).toBe('0')
    online = true
    const feed = await client.userFeed('7', baseline.cursors)
    expect(feed.events).toHaveLength(1)
    expect(feed.events[0].card).toMatchObject({ type: 'live', id: '77', title: '开播', publishedAt: 90, author: { name: '作者' } })
    expect((await client.userFeed('7', feed.cursors)).events).toEqual([])
    expect(calls.find(call => call.url.pathname === paths.oldRoom)?.url.searchParams.get('mid')).toBe('7')
  })
  it.each([-352, -412])('keeps dynamic video announcements when anonymous archives fail with %i', async code => {
    let unavailable = true
    const post = { ...dynamic('8', 110), type: 'DYNAMIC_TYPE_AV', modules: { ...dynamic('8').modules,
      module_dynamic: { major: { archive: { bvid: 'BVnew', title: '投稿', cover } } } } }
    const { client } = feedFixture({
      [paths.videos]: () => unavailable ? { code } : ok({ list: { vlist: [video('BVnew', 110), video('BVold', 90)] } }),
      [paths.dynamics]: () => ok({ items: [post], has_more: false }),
    }, null)
    const previous = Object.freeze({ dynamic: '7', video: 'BVold', videoTime: '90', videoIds: 'BVold', live: '0' })
    const feed = await client.userFeed('7', previous)
    expect(feed.cursors).toMatchObject({ dynamic: '8', video: 'BVold', videoTime: '90', videoIds: 'BVold', live: '0' })
    expect(feed.events.map(event => event.key)).toEqual(['video:BVnew'])
    expect((await client.userFeed('7', feed.cursors)).events).toEqual([])
    unavailable = false
    const recovered = await client.userFeed('7', feed.cursors)
    expect(recovered.events.map(event => event.key)).toEqual(['video:BVnew'])
    expect(recovered.cursors.video).toBe('BVnew')
  })
  it.each([paths.dynamics, paths.profile])('retains failed anonymous %s cursors while other streams advance', async path => {
    const { client } = feedFixture({ [path]: () => ({ code: -352 }),
      [paths.videos]: () => ok({ list: { vlist: [video('BVnew', 110)] } }),
    }, null)
    const feed = await client.userFeed('7', { dynamic: '7', video: 'BVold', videoTime: '90', live: '0', liveSession: '77:90', liveGeneration: '2' })
    expect(feed.cursors.video).toBe('BVnew')
    expect(feed.events.map(event => event.key)).toEqual(['video:BVnew'])
    if (path === paths.dynamics) expect(feed.cursors.dynamic).toBe('7')
    else expect(feed.cursors).toMatchObject({ live: '0', liveSession: '77:90', liveGeneration: '2' })
  })
  it('discards incomplete pages from a failed sub-feed before advancing others', async () => {
    const { client } = feedFixture({
      [paths.videos]: address => address.searchParams.get('pn') === '1'
        ? ok({ list: { vlist: [video('BVpartial', 120)] }, page: { count: 31 } }) : { code: -412 },
      [paths.dynamics]: () => ok({ items: [dynamic('8')], has_more: false }),
    }, null)
    const feed = await client.userFeed('7', { dynamic: '7', video: 'BVold', videoTime: '90', live: '0' })
    expect(feed.cursors).toMatchObject({ dynamic: '8', video: 'BVold', videoTime: '90' })
    expect(feed.events.map(event => event.key)).toEqual(['dynamic:8'])
  })
  it('rethrows Bilibili risk when all anonymous streams fail', async () => {
    const { client } = feedFixture({ [paths.dynamics]: () => ({ code: -352 }), [paths.videos]: () => ({ code: -412 }),
      [paths.profile]: () => ({ code: -352 }), [paths.card]: () => ({ code: -412 }) }, null)
    await expect(client.userFeed('7', {})).rejects.toMatchObject({ name: 'BiliApiError', code: -412 })
  })
  it('baselines first pages and online state without historical events', async () => {
    const { client, calls } = feedFixture({ [paths.dynamics]: () => ok({ items: [dynamic('1', 50, true), dynamic('9223372036854775890')], has_more: true, offset: 'next' }),
      [paths.videos]: () => ok({ list: { vlist: [video('BVfirst', 99)] }, page: { count: 1000 } }),
      [paths.profile]: () => ok({ name: '作者', live_room: { liveStatus: 1, roomid: 77 } }),
      [paths.room]: () => ok({ title: '直播', live_status: 1, live_time: 90 }),
    })
    const feed = await client.userFeed('7', {})
    expect(feed).toMatchObject({ events: [], cursors: { dynamic: '9223372036854775890', video: 'BVfirst', live: '1', liveSession: '77:90' } })
    expect(calls.filter(call => [paths.dynamics, paths.videos].includes(call.url.pathname))).toHaveLength(2)
  })
  it('uses lossless numeric IDs, ignores old pins as stop markers, deduplicates overlapping pages and emits time order', async () => {
    const old = '9223372036854775810', second = '9223372036854775811', first = '9223372036854775812'
    const { client, calls } = feedFixture({
      [paths.dynamics]: url => {
        const data = url.searchParams.get('offset') ? { items: [dynamic(first, 200), dynamic(second, 120), dynamic(old)], has_more: true, offset: 'unneeded' }
          : { items: [dynamic('20', 1, true), dynamic(first, 200)], has_more: true, offset: 'page2' }
        // Simulate an upstream endpoint serializing the 64-bit ID as a JSON integer.
        return { body: JSON.stringify(ok(data)).replace(/"id_str":"(\d+)"/g, '"id":$1') }
      },
      [paths.videos]: url => url.searchParams.get('pn') === '1'
        ? ok({ page: { count: 31 }, list: { vlist: [video('BVnew', 150)] } })
        : ok({ page: { count: 31 }, list: { vlist: [video('BVold', 100)] } }),
    })
    const feed = await client.userFeed('7', { dynamic: old, video: 'BVold', live: '0' })
    expect(feed.events.map(event => event.key)).toEqual([`dynamic:${second}`, 'video:BVnew', `dynamic:${first}`])
    expect(feed.events[1].card.duration).toBe(205)
    expect(feed.cursors).toMatchObject({ dynamic: first, video: 'BVnew' })
    expect(calls.filter(call => call.url.pathname === paths.dynamics).map(call => call.url.searchParams.get('offset'))).toEqual(['', 'page2'])
    expect(calls.filter(call => call.url.pathname === paths.videos).map(call => call.url.searchParams.get('pn'))).toEqual(['1', '2'])
  })
  it('migrates an ID-only archive cursor without pushing older uploads on the next poll', async () => {
    const { client } = feedFixture({ [paths.videos]: () => ok({ list: { vlist: [video('BVcurrent', 100), video('BVold', 90), video('BVeryOld', 80)] } }) })
    const feed = await client.userFeed('7', { video: 'BVcurrent' })
    expect(feed).toMatchObject({ events: [], cursors: { video: 'BVcurrent', videoTime: '100' } })
    expect((await client.userFeed('7', feed.cursors)).events).toEqual([])
  })
  it('handles replaced video watermarks, same-second uploads and archive announcements', async () => {
    let archives = [video('BVz', 100), video('BVy', 100), video('BVx', 99)]
    let post = { ...dynamic('7'), type: 'DYNAMIC_TYPE_AV' }
    const { client } = feedFixture({ [paths.videos]: () => ok({ list: { vlist: archives } }), [paths.dynamics]: () => ok({ items: [post], has_more: false }) })
    const baseline = await client.userFeed('7', {})
    archives = [video('BVw', 105), video('BVy', 100), video('BVv', 100), video('BVx', 99)]
    post = { ...dynamic('8'), type: 'DYNAMIC_TYPE_AV' }
    const update = await client.userFeed('7', baseline.cursors)
    expect(update.events.map(event => event.key)).toEqual(['video:BVv', 'video:BVw'])
    expect(update.cursors.dynamic).toBe('8')
    expect((await client.userFeed('7', update.cursors)).events).toEqual([])
  })
  it.each(['dynamic', 'video'])('retains the old cursor at the %s page cap', async stream => {
    let page = 0
    const { client } = feedFixture(stream === 'dynamic' ? {
      [paths.dynamics]: () => ok({ items: [dynamic('900')], offset: `page${++page}`, has_more: true }),
    } : { [paths.videos]: () => ok({ list: { vlist: [video(`BV${++page}`, 100)] }, page: { count: 10000 } }) })
    const cursors = Object.freeze({ dynamic: '700', video: 'BVold', videoTime: '50', live: '0' })
    await expect(client.userFeed('7', cursors)).rejects.toThrow('page limit')
    expect(page).toBe(20)
    expect(cursors).toEqual({ dynamic: '700', video: 'BVold', videoTime: '50', live: '0' })
  })
  it('rejects repeated dynamic offsets and malformed feed envelopes', async () => {
    const cursors = { dynamic: '40', live: '0' }
    for (const result of [ok({ items: [dynamic('41')], has_more: true, offset: 'same' }), ok({ has_more: false }), { data: {} }]) {
      const { client } = feedFixture({ [paths.dynamics]: () => result })
      await expect(client.userFeed('7', cursors)).rejects.toBeInstanceOf(BiliApiError)
    }
  })
  it('detects repeat polls, restarts between polls, and offline to online even without a start timestamp', async () => {
    let online = false, start: number | undefined
    const { client } = feedFixture({ [paths.profile]: () => ok({ ...owner, live_room: { roomid: 77, liveStatus: online ? 1 : 0 } }),
      [paths.room]: () => ok({ title: '开播', live_status: 1, live_time: start, user_cover: cover }),
    })
    const base = await client.userFeed('7', {})
    online = true
    const first = await client.userFeed('7', base.cursors)
    expect(first.events).toHaveLength(1)
    expect(first.events[0].card).toMatchObject({ type: 'live', title: '开播', cover: { url: cover }, liveStatus: 1, author: { name: '作者' } })
    expect((await client.userFeed('7', first.cursors)).events).toEqual([])
    online = false
    const offline = await client.userFeed('7', first.cursors)
    expect(offline.events).toEqual([])
    online = true
    const restart = await client.userFeed('7', offline.cursors)
    expect(restart.events[0].key).not.toEqual(first.events[0].key)
    online = false
    const stop = await client.userFeed('7', restart.cursors)
    online = true
    start = 120
    const session = await client.userFeed('7', stop.cursors)
    start = 180
    const next = await client.userFeed('7', session.cursors)
    expect(next.events[0].key).not.toBe(session.events[0].key)
    expect(next.events[0].card.publishedAt).toBe(180)
  })
  it.each([paths.nav, paths.dynamics, paths.videos, paths.profile, paths.room])('propagates risk from %s without exposing upstream text', async path => {
    const { client } = feedFixture({ [paths.profile]: () => ok({ live_room: { liveStatus: 1, roomid: 12 } }), [path]: () => ({ code: -352, message: 'SESSDATA=test-value' }) })
    const cursors = { dynamic: '12', video: 'BVold', live: '0' }
    const error = await client.userFeed('7', cursors).catch(e => e)
    expect(error).toBeInstanceOf(BiliApiError)
    expect(error.code).toBe(-352)
    expect(error.message).not.toContain('SESSDATA=test-value')
    expect(cursors).toEqual({ dynamic: '12', video: 'BVold', live: '0' })
  })
  it('retains HTTP risk status and failures of dependent requests', async () => {
    const { client } = fixture({ [paths.menu]: () => ok({ title: '歌单' }), [paths.songs]: () => ({ status: 412, body: 'SESSDATA=test-value' }) })
    await expect(client.resolve(link('audio_list', '9'))).rejects.toMatchObject({ code: -412, message: `Bilibili HTTP 412 (${paths.songs})` })
  })
  it('baselines only published episodes and announces a delayed earlier ID exactly once', async () => {
    const upcoming = Math.floor(Date.now() / 1000) + 3600
    let episodes: { id: string; title: string; status?: number; pub_time?: number; is_published?: number }[] = [{ id: '20', title: '第二话', status: 2, pub_time: 100 }, { id: '19', title: '第一话', status: 1, pub_time: 90 }, { id: '21', title: '预告', status: 2, pub_time: upcoming }, { id: '22', title: '待定', is_published: 0, pub_time: 80 }, { id: '23', title: '无状态' }]
    const { client } = fixture({ [paths.season]: () => ({ code: 0, result: { ...season, episodes } }) })
    const base = await client.bangumiFeed('56', {})
    expect(base).toEqual({ cursors: { episodes: '20' }, events: [] })
    episodes = [...episodes.map(ep => ep.id === '19' ? { ...ep, status: 13, pub_time: 105 } : ep), { id: '24', title: '新话', status: 6, pub_time: 115 }].reverse()
    const feed = await client.bangumiFeed('56', base.cursors)
    expect(feed.events.map(event => event.key)).toEqual(['ep:19', 'ep:24'])
    expect(feed.events[0].card).toMatchObject({ type: 'ep', seasonId: '56', url: 'https://www.bilibili.com/bangumi/play/ep19', title: '番剧 · 第一话' })
    expect((await client.bangumiFeed('56', feed.cursors)).events).toEqual([])
  })
})
