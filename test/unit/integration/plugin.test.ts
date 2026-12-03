import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  render: vi.fn(),
  refresh: vi.fn(),
  qr: vi.fn(),
  isLoggedIn: vi.fn(),
}))
vi.mock('../../../src/core/bilibili/client.js', () => ({ BiliClient: class {
  resolve = mocks.resolve
  isLoggedIn = mocks.isLoggedIn
  userFeed = vi.fn(async () => ({ events: [], cursors: {} }))
  bangumiFeed = vi.fn(async () => ({ events: [], cursors: {} }))
} }))
vi.mock('../../../src/core/bilibili/auth.js', () => ({ BiliAuth: class {
  refresh = mocks.refresh
  generateQr = mocks.qr
} }))
vi.mock('../../../src/core/renderer/index.js', () => ({
  CardRenderer: class { render = mocks.render },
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
  mocks.isLoggedIn.mockReset().mockResolvedValue(false)
  app = await createTestApp()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await dispose?.()
  dispose = undefined
  await app?.dispose()
  app = undefined
  if (previousTemp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previousTemp
})

async function load(config = {}) {
  const fiber = await app!.ctx.plugin(plugin, plugin.Config(config))
  dispose = () => fiber.dispose()
}

describe('real SDK host integration', () => {
  it('loads, registers commands, obeys host owner/admin checks and unloads', async () => {
    await load()
    const bot = app!.bot()
    expect(app!.ctx.commands.list()).toHaveLength(8)
    expect((await bot.receive('/subx帮助')).join('')).toContain('SubX')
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

  it('falls back to text and permits retry after a failed API response', async () => {
    await load()
    const bot = app!.bot()
    const url = 'https://www.bilibili.com/video/BV1xx411c7mD'
    mocks.resolve.mockRejectedValueOnce(new Error('upstream failed'))
    expect(await bot.receive(url, { guildId: 'g1' })).toEqual([])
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
})
