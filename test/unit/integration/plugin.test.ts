import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  render: vi.fn(),
  refresh: vi.fn(),
  qr: vi.fn(),
}))
vi.mock('../../../src/core/bilibili/client.js', () => ({ BiliClient: class {
  resolve = mocks.resolve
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
    expect(app!.ctx.commands.list()).toHaveLength(7)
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
})
