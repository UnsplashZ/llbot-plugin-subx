import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { BiliVideoDownloader, ExternalMediaDownloader, MediaDownloadError } from '../../../src/core/media/index.js'
import type { ImageLoaderOptions } from '../../../src/core/renderer/images.js'

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  render: vi.fn(),
  refresh: vi.fn(),
  qr: vi.fn(),
  getAccountInfo: vi.fn(),
  userFeed: vi.fn(),
  rendererOptions: vi.fn(),
  imageOptions: vi.fn(),
}))
vi.mock('../../../src/core/bilibili/client.js', () => ({ BiliClient: class {
  resolve = mocks.resolve
  getAccountInfo = mocks.getAccountInfo
  userFeed = mocks.userFeed
  bangumiFeed = vi.fn(async () => ({ events: [], cursors: {} }))
} }))
vi.mock('../../../src/core/bilibili/auth.js', () => ({ BiliAuth: class {
  refresh = mocks.refresh
  generateQr = mocks.qr
} }))
vi.mock('../../../src/core/renderer/index.js', () => ({
  CardRenderer: class { constructor(_http: unknown, options: unknown, _storage: unknown, imageOptions?: ImageLoaderOptions) {
    mocks.rendererOptions(options)
    mocks.imageOptions(imageOptions)
  } render = mocks.render },
  renderQr: vi.fn(async () => Buffer.from('qr')),
  formatText: (card: { title: string; url: string }) => `${card.title}\n${card.url}`,
}))

import * as plugin from '../../../src/index.js'

let app: TestApp | undefined
let dispose: (() => Promise<void>) | undefined
const previousTemp = process.env.TMPDIR

beforeEach(async () => {
  const temporary = resolve('test/output/sdk-test')
  await mkdir(temporary, { recursive: true })
  process.env.TMPDIR = temporary
  mocks.resolve.mockReset().mockImplementation(async (link: { id: string; url: string }) => ({ type: 'video', id: link.id, title: '测试视频', url: link.url }))
  mocks.render.mockReset().mockResolvedValue(Buffer.from('png'))
  mocks.refresh.mockReset().mockResolvedValue(undefined)
  mocks.qr.mockReset().mockRejectedValue(new Error('offline'))
  mocks.getAccountInfo.mockReset().mockResolvedValue({ loggedIn: false })
  mocks.userFeed.mockReset().mockResolvedValue({ events: [], cursors: {} })
  mocks.rendererOptions.mockClear()
  mocks.imageOptions.mockClear()
  app = await createTestApp()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await dispose?.()
  dispose = undefined
  await app?.dispose()
  app = undefined
  vi.useRealTimers()
  if (previousTemp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previousTemp
})

async function load(config: Record<string, unknown> = {}) {
  const withGroups = 'enabledGroups' in config ? config : { enabledGroups: ['g1', 'g2', 'g3'], ...config }
  const fiber = await app!.ctx.plugin(plugin, plugin.Config(withGroups))
  dispose = () => fiber.dispose()
}

describe('real SDK host integration', () => {
  it('loads, registers commands, obeys host owner/admin checks and unloads', async () => {
    await load()
    const bot = app!.bot()
    expect(app!.ctx.commands.list()).toHaveLength(12)
    expect((await bot.receive('/subx帮助')).join('')).toContain('data:image/png')
    expect(mocks.render).toHaveBeenCalledWith(expect.objectContaining({ type: 'help', sections: expect.any(Array) }))
    mocks.render.mockRejectedValueOnce(new Error('render failed'))
    expect((await bot.receive('/subx帮助')).join('')).toContain('/下载 P2')
    await bot.receive('/登录B站')
    expect(mocks.qr).not.toHaveBeenCalled()
    app!.commands.owners.push('owner')
    await bot.receive('/登录B站', { userId: 'owner', guildId: 'g1' })
    expect(mocks.qr).not.toHaveBeenCalled()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5001)
    await bot.receive('/登录B站', { userId: 'owner' })
    expect(mocks.qr).toHaveBeenCalledOnce()
    await dispose!()
    dispose = undefined
    expect(app!.ctx.commands.list()).toHaveLength(0)
  })

  it('deduplicates by bot and conversation and excludes disabled groups', async () => {
    await load({ disabledGroups: ['blocked'] })
    const bot = app!.bot()
    const other = app!.bot({ selfId: 'another' })
    const url = 'https://www.bilibili.com/video/BV1xx411c7mD'
    const first = await bot.receive(url, { guildId: 'g1' })
    expect(first.join('')).toContain('data:image/png')
    expect(await bot.receive(url, { guildId: 'g1' })).toEqual([])
    expect(await bot.receive(url, { guildId: 'blocked' })).toEqual([])
    expect((await bot.receive(url, { guildId: 'g2' })).length).toBe(1)
    expect((await other.receive(url, { guildId: 'g1' })).length).toBe(1)
    expect(mocks.render).toHaveBeenCalledTimes(3)
  })

  it('sends the original link on API failure and honors cooldown before retrying', async () => {
    await load()
    const bot = app!.bot()
    const url = 'https://www.bilibili.com/video/BV1xx411c7mD'
    mocks.resolve.mockRejectedValueOnce(new Error('upstream failed'))
    expect(await bot.receive(url, { guildId: 'g1' })).toEqual([`获取信息失败，已降级为文本链接：\n${url}`])
    expect(await bot.receive(url, { guildId: 'g1' })).toEqual([])
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 180_001)
    mocks.render.mockRejectedValue(new Error('render failed'))
    const retried = await bot.receive(url, { guildId: 'g1' })
    expect(retried.join('')).toContain('测试视频')
    expect(retried.join('')).toContain(url)
    expect(mocks.resolve).toHaveBeenCalledTimes(2)
  })

  it('skips link previews in cancellation and status commands and supports the status alias', async () => {
    await load()
    const bot = app!.bot()
    const url = 'https://www.bilibili.com/bangumi/play/ss5998'
    for (const command of ['取消订阅番剧', '取消订阅', 'subx状态', 'subx_status']) {
      await bot.receive(`/${command} ${url}`, { guildId: 'g1' })
    }
    expect(mocks.resolve).not.toHaveBeenCalled()
    expect(mocks.render).not.toHaveBeenCalled()
    expect((await bot.receive('/subx_status', { guildId: 'g1' })).join('')).toContain('B站账号：匿名')
    expect((await bot.receive('/subx状态')).join('')).toContain('私聊不适用')
  })

  it('persists per-group settings and ignores blacklisted links and commands', async () => {
    await load()
    const bot = app!.bot()
    const admin = { guildId: 'g1', userId: '12345', event: { member: { roles: [{ id: 'admin', name: 'admin' }] } } }
    const other = { guildId: 'g1', userId: '67890' }
    expect((await bot.receive('/subx设置 冷却 0', other)).join('')).toContain('没有权限')
    for (const settings of ['深色模式 定时 20:30-06:30', '冷却 0', '显示UID 关', '标签 关', '标签 video 开',
      '下载 清晰度 720p', '下载 时长 300', '下载 抖音 开', '下载 小红书 开', '下载 订阅视频 开', '功能 抖音 开', '功能 小红书 开']) {
      expect((await bot.receive(`/subx设置 ${settings}`, admin)).join('')).toContain('已更新本群设置')
    }
    expect((await bot.receive('/subx设置 深色模式 定时 24:00-07:00', admin)).join('')).toContain('参数无效')
    expect((await bot.receive('/subx设置 黑名单 添加 67890', admin)).join('')).toContain('加入本群黑名单')
    expect((await bot.receive('/subx设置 黑名单 列表', admin)).join('')).toContain('67890')
    const url = 'https://www.bilibili.com/video/BV1xx411c7mD'
    expect(await bot.receive(url, other)).toEqual([])
    expect(await bot.receive('/subx帮助', other)).toEqual([])
    expect(await bot.receive('/subx状态', other)).toEqual([])
    expect(await bot.receive('/subx设置 冷却 500', other)).toEqual([])
    expect(mocks.resolve).not.toHaveBeenCalled()
    const status = (await bot.receive('/subx状态', admin)).join('')
    expect(status).toContain('B站、抖音、小红书')
    expect(status).toContain('720p · 300 秒')
    const otherStatus = (await bot.receive('/subx状态', { guildId: 'g2' })).join('')
    expect(otherStatus).toContain('冷却 180 秒')
    expect(otherStatus).toContain('1080p · 600 秒')
    expect((await bot.receive(url, admin)).length).toBe(1)
    expect((await bot.receive(url, admin)).length).toBe(1)
    expect(mocks.rendererOptions).toHaveBeenCalledWith(expect.objectContaining({ nightMode: 'timed', nightStart: '20:30', nightEnd: '06:30',
      labelConfig: { video: true }, showTypeBadge: false, showId: false }))
    await dispose!()
    await load()
    expect((await bot.receive('/subx设置 黑名单 列表', admin)).join('')).toContain('67890')
    expect((await bot.receive('/subx设置 黑名单 移除 67890', admin)).join('')).toContain('移除 67890')
    expect((await bot.receive('/subx状态', other)).join('')).toContain('冷却 0 秒')
  })

  it('sends the preview before media, supports page commands, and refuses cleanup during upload work', async () => {
    const filePath = '/tmp/subx media.mp4', scheduleDelete = vi.fn()
    const video = { filePath, scheduleDelete, sizeBytes: 28, durationSeconds: 5, bvid: 'BV1xx411c7mD', pageIndex: 0, resolution: '720p' as const }
    const first = Promise.withResolvers<typeof video>()
    const download = vi.spyOn(BiliVideoDownloader.prototype, 'downloadRecent').mockReturnValueOnce(first.promise).mockResolvedValue(video)
    mocks.resolve.mockImplementation(async (link: { id: string; url: string }) => ({ type: 'video', id: link.id, title: '测试视频', url: link.url,
      pages: [{ page: 1, cid: 11, part: 'A' }, { page: 2, cid: 12, part: 'B' }] }))
    await load({ download: { enabled: true, resolution: '720p' } })
    const bot = app!.bot({ features: ['video'] }), options = { guildId: 'g1' }
    const admin = { ...options, event: { member: { roles: [{ id: 'admin', name: 'admin' }] } } }
    expect((await bot.receive('https://www.bilibili.com/video/BV1xx411c7mD', options)).join('')).toContain('data:image/png')
    expect(download).toHaveBeenCalledWith(expect.any(String), 1, expect.objectContaining({ resolution: '720p' }))
    expect((await bot.receive('/清理下载', admin)).join('')).toContain('任务正在运行')
    expect((await bot.receive('/下载 P3', options)).join('')).toContain('该视频没有 P3')
    expect((await bot.receive('/下载 P2', { guildId: 'g2' })).join('')).toContain('本会话暂无')
    first.resolve(video)
    await vi.waitFor(() => expect(scheduleDelete).toHaveBeenCalledOnce())
    expect(bot.sent.some(message => message.content.includes('file:///tmp/subx%20media.mp4') && message.content.includes('/下载 P2'))).toBe(true)
    for (const part of ['P2', 'p2', '2']) expect((await bot.receive(`/下载 ${part}`, options)).join('')).toContain('file:///tmp/subx%20media.mp4')
    expect(scheduleDelete).toHaveBeenCalledTimes(4)
    expect((await bot.receive('/下载状态', admin)).join('')).toContain('0 个文件')
    expect((await bot.receive('/清理下载', admin)).join('')).toContain('已清理')
  })

  it('uploads external videos, galleries and Live Photos and schedules cleanup after sending', async () => {
    const scheduleDelete = vi.fn()
    vi.spyOn(ExternalMediaDownloader.prototype, 'download')
      .mockResolvedValueOnce({ kind: 'images', filePaths: ['/tmp/gallery.jpg'], failures: [], scheduleDelete })
      .mockResolvedValueOnce({ kind: 'livePhotos', groups: [{ coverPath: '/tmp/cover.jpg', videoPath: '/tmp/motion.mp4' }], failures: [], scheduleDelete })
      .mockResolvedValueOnce({ kind: 'video', filePath: '/tmp/douyin.mp4', scheduleDelete })
      .mockResolvedValueOnce({ kind: 'video', filePath: '/tmp/xhs.mp4', scheduleDelete })
    const resolve = vi.spyOn((await import('../../../src/core/external.js')).ExternalClient.prototype, 'resolve')
    for (const [index, type] of (['douyin_note', 'douyin_live_photo', 'douyin_video', 'xhs_video'] as const).entries()) {
      resolve.mockResolvedValueOnce({ type, id: String(index), title: '媒体', url: '' })
    }
    await load({ platforms: { douyin: true, xiaohongshu: true }, download: { douyinEnabled: true, xiaohongshuEnabled: true } })
    const bot = app!.bot({ features: ['video', 'image'] })
    for (const [index, url] of ['https://www.douyin.com/note/123456789012345', 'https://www.douyin.com/note/123456789012346',
      'https://www.douyin.com/video/123456789012347', 'https://www.xiaohongshu.com/explore/64a2bf910000000012345678'].entries()) {
      expect((await bot.receive(url, { guildId: 'g1' })).join(''), url).toContain('data:image/png')
      await vi.waitFor(() => expect(scheduleDelete).toHaveBeenCalledTimes(index + 1))
    }
    expect(bot.sent.map(message => message.content).join('')).toContain('file:///tmp/gallery.jpg')
    expect(bot.sent.some(message => message.content.includes('file:///tmp/cover.jpg') && message.content.includes('file:///tmp/motion.mp4'))).toBe(true)
    expect(bot.sent.map(message => message.content).join('')).toContain('file:///tmp/douyin.mp4')
    expect(bot.sent.map(message => message.content).join('')).toContain('file:///tmp/xhs.mp4')
  })

  it('polls a shared subscription once and downloads one successful rendition for the enabled groups', async () => {
    vi.useFakeTimers()
    const bvid = 'BV1xx411c7mD', scheduleDelete = vi.fn()
    const card = { type: 'video', title: '新投稿', id: bvid, url: `https://www.bilibili.com/video/${bvid}` }
    const download = vi.spyOn(BiliVideoDownloader.prototype, 'downloadForGroups')
      .mockRejectedValueOnce(new MediaDownloadError('FILE_SIZE_LIMIT', 'too large'))
      .mockImplementationOnce(async (_bvid, _page, targets) => ({
        filePath: '/tmp/subx-fanout.mp4', sizeBytes: 28, durationSeconds: 5, bvid, pageIndex: 0, resolution: '720p', targets, scheduleDelete,
      }))
    await load({ subscription: { checkIntervalSeconds: 30 } })
    const bot = app!.bot({ features: ['video'] })
    mocks.resolve.mockResolvedValue({ type: 'user', id: '7', title: 'UP 主', url: '' })
    mocks.userFeed.mockResolvedValue({ events: [], cursors: { video: '0' } })
    for (const guildId of ['g1', 'g2', 'g3']) {
      const admin = { guildId, event: { member: { roles: [{ id: 'admin', name: 'admin' }] } } }
      expect((await bot.receive('/订阅用户 7', admin)).join('')).toContain('已订阅')
      if (guildId !== 'g3') await bot.receive('/subx设置 下载 订阅视频 开', admin)
    }
    mocks.userFeed.mockClear().mockResolvedValue({ events: [{ kind: 'video', key: `video:${bvid}`, cursor: bvid, videoBvid: bvid, card }], cursors: { video: bvid } })
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => expect(scheduleDelete).toHaveBeenCalledOnce())
    expect(mocks.userFeed).toHaveBeenCalledExactlyOnceWith('7', { video: '0' })
    expect(download.mock.calls.map(([, , targets]) => targets.map(({ resolution }) => resolution))).toEqual([['1080p', '1080p'], ['720p', '720p']])
    const cards = bot.sent.filter(message => message.content.includes('data:image/png'))
    const videos = bot.sent.filter(message => message.content.includes('file:///tmp/subx-fanout.mp4'))
    expect(cards.map(message => message.channelId)).toEqual(['g1', 'g2', 'g3'])
    expect(videos.map(message => message.channelId)).toEqual(['g1', 'g2'])
    expect(bot.sent.indexOf(cards[2])).toBeLessThan(bot.sent.indexOf(videos[0]))
  })

  it('logs actionable errors while redacting configured credentials and URL tokens', async () => {
    const log = app!.ctx.logger('subx')
    const messages: { type: string; args: unknown[] }[] = []
    const logging = log as unknown as { service: { exporters: Map<string, { export: (message: typeof messages[number]) => void }> } }
    logging.service.exporters.set('subx-test', { export: message => messages.push(message) })
    await load({ bilibili: { cookie: 'SESSDATA=private-session', refreshToken: 'private-refresh' }, platforms: { xiaohongshuCookie: 'web_session=private-xhs' } })
    expect(messages.filter(message => message.type === 'info').flatMap(message => message.args).join(' ')).toContain('SubX loaded')
    mocks.resolve.mockRejectedValueOnce(Object.assign(new Error('HTTP failed SESSDATA=private-session private-refresh private-xhs https://example.test/card?xsec_token=private-url'), { code: -352 }))
    await app!.bot().receive('https://www.bilibili.com/video/BV1xx411c7mD', { guildId: 'g1' })
    const warnings = messages.filter(message => message.type === 'warn').flatMap(message => message.args).join(' ')
    expect(warnings).toContain('Link preview failed')
    expect(warnings).toContain('code=-352')
    expect(warnings).toContain('HTTP failed')
    expect(warnings).not.toMatch(/private-session|private-refresh|private-xhs|private-url/)
  })
  it('connects final image failures to the plugin warning logger', async () => {
    const log = app!.ctx.logger('subx')
    const messages: { type: string; args: unknown[] }[] = []
    const logging = log as unknown as { service: { exporters: Map<string, { export: (message: typeof messages[number]) => void }> } }
    logging.service.exporters.set('subx-image-test', { export: message => messages.push(message) })
    await load()
    await app!.bot().receive('/subx帮助')
    const imageOptions = mocks.imageOptions.mock.calls[0][0] as ImageLoaderOptions
    expect(imageOptions.onFailure).toBeTypeOf('function')
    imageOptions.onFailure!({ url: 'https://i1.hdslb.com/bfs/new_dyn/long.jpg', reason: 'max_dimension', width: 1920, height: 15388, maxDimension: 4096 })
    const warnings = messages.filter(message => message.type === 'warn').flatMap(message => message.args).join(' ')
    expect(warnings).toContain('SubX image load failed')
    expect(warnings).toContain('"reason":"max_dimension"')
    expect(warnings).toContain('"height":15388')
  })
})
