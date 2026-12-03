import { describe, expect, it, vi } from 'vitest'
import { h, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { Config, groupEnabled } from '../../../src/config.js'
import { commandTarget, parseSubscription, registerCommands } from '../../../src/commands/index.js'
import { messageInput } from '../../../src/message.js'
import type { SubscriptionStore } from '../../../src/core/subscription/store.js'
import { LinkResolver } from '../../../src/core/links.js'
import { offlineHttp } from '../../fixtures/renderer.js'

const defaults = () => Config({})
const session = (overrides: Record<string, unknown> = {}) => ({ isDirect: false, channelId: 'g1', userId: 'u1', bot: { sid: 'qq:bot' }, send: vi.fn(), ...overrides }) as unknown as Session

function commandFixture(config = defaults()) {
  const commands = new Map<string, { authority: string; action?: (argv: { session: Session }, value?: string) => unknown }>()
  const context = { command: (name: string, _description: string, options: { authority?: string } = {}) => {
    const item = { authority: options.authority ?? 'everyone', action: undefined as ((argv: { session: Session }, value?: string) => unknown) | undefined }
    commands.set(name, item)
    const command = { action: (callback: typeof item.action) => { item.action = callback; return command }, alias: (name: string) => { commands.set(name, item); return command } }
    return command
  } } as unknown as Context
  const resolver = new LinkResolver(offlineHttp, config.linkResolver)
  const deps = { store: { remove: vi.fn().mockResolvedValue(true), list: vi.fn().mockResolvedValue([{}, {}]) } as unknown as SubscriptionStore,
    resolve: vi.fn((text: string) => resolver.resolveText(text)), card: vi.fn(), feed: vi.fn(), sendCard: vi.fn(), login: vi.fn(),
    isLoggedIn: vi.fn().mockResolvedValue(false), signal: new AbortController().signal }
  registerCommands(context, config, deps)
  return { commands, deps }
}

describe('configuration and message boundaries', () => {
  it('validates defaults and gives denylist precedence', () => {
    const config = defaults()
    expect(config.cacheDuration).toBe(180)
    expect(config.bilibili.cookie).toBe('')
    expect(config.rendering.nightMode).toBe('off')
    expect(config.platforms.douyin).toBe(false)
    config.enabledGroups = ['g1']
    config.disabledGroups = ['g1']
    expect(groupEnabled(config, 'g1')).toBe(false)
    expect(groupEnabled(config, 'g2')).toBe(false)
    expect(() => Config({ rendering: { nightStart: '25:00' } })).toThrow()
  })

  it('ignores quotes and media attributes but includes QQ cards', () => {
    const input = messageInput({ elements: [h('quote', {}, [h.text('https://bad.example')]), h.image('https://ignored.example/a.png'), h.text('BV1xx411c7mD'), h('json', { data: { meta: { detail_1: { qqdocurl: 'https://b23.tv/abc' } } } })] })
    expect(input).toContain('BV1xx411c7mD')
    expect(input).toContain('https://b23.tv/abc')
    expect(input).not.toContain('bad.example')
    expect(input).not.toContain('ignored.example')
  })
})

describe('subscription commands', () => {
  it('enforces group scope and explicit admin list', () => {
    const config = defaults()
    expect(() => commandTarget(session({ isDirect: true }), config)).toThrow('群聊')
    config.subscription.adminUsers = ['admin']
    expect(() => commandTarget(session(), config)).toThrow('管理员名单')
    expect(commandTarget(session({ userId: 'admin' }), config)).toEqual({ botId: 'qq:bot', channelId: 'g1' })
  })

  it('normalizes ss/md/ep and short links through resolved season identity', async () => {
    const resolve = vi.fn(async () => [{ type: 'ep' as const, id: '10', key: 'ep:10', url: 'https://www.bilibili.com/bangumi/play/ep10', meta: {} }])
    const card = vi.fn(async () => ({ type: 'bangumi' as const, id: '10', seasonId: '42', title: '番剧', url: '' }))
    expect(await parseSubscription('ep10', 'bangumi', { resolve, card })).toEqual({ id: '42', label: '番剧' })
    expect(resolve).toHaveBeenCalledWith('https://www.bilibili.com/bangumi/play/ep10')
    await parseSubscription('https://b23.tv/a', 'bangumi', { resolve, card })
    expect(resolve).toHaveBeenLastCalledWith('https://b23.tv/a')
  })

  it('registers all commands with owner-only private login', async () => {
    const commands = new Map<string, { authority: string; action?: (argv: { session: Session }) => Promise<unknown> }>()
    const context = { command: (name: string, _description: string, options: { authority: string } = { authority: 'everyone' }) => {
      const item = { authority: options.authority, action: undefined as ((argv: { session: Session }) => Promise<unknown>) | undefined }
      commands.set(name, item)
      return { action: (callback: typeof item.action) => { item.action = callback }, alias: () => ({ action: (callback: typeof item.action) => { item.action = callback } }) }
    } } as unknown as Context
    const login = vi.fn()
    registerCommands(context, defaults(), { store: {} as SubscriptionStore, resolve: vi.fn(), card: vi.fn(), feed: vi.fn(), sendCard: vi.fn(), login, isLoggedIn: vi.fn(), signal: new AbortController().signal })
    expect(commands.size).toBe(8)
    expect(commands.get('登录B站')?.authority).toBe('owner')
    expect(commands.get('订阅用户 <target:text>')?.authority).toBe('admin')
    await commands.get('登录B站')!.action!({ session: session() })
    expect(login).not.toHaveBeenCalled()
    await commands.get('登录B站')!.action!({ session: session({ isDirect: true }) })
    expect(login).toHaveBeenCalledOnce()
  })

  it.each([
    ['user', '123'], ['user', 'https://space.bilibili.com/123'],
    ['bangumi', '5998'], ['bangumi', 'ss5998'], ['bangumi', 'https://www.bilibili.com/bangumi/play/ss5998'],
  ])('cancels %s subscriptions using %s without fetching a profile', async (kind, value) => {
    const { commands, deps } = commandFixture()
    const current = session()
    await commands.get(kind === 'user' ? '取消订阅 <uid:string>' : '取消订阅番剧 <season:string>')!.action!({ session: current }, value)
    expect(deps.store.remove).toHaveBeenCalledWith({ botId: 'qq:bot', channelId: 'g1' }, { kind, id: kind === 'user' ? '123' : '5998' })
    expect(deps.card).not.toHaveBeenCalled()
    expect(String(vi.mocked(current.send).mock.calls[0][0])).toContain('已取消订阅')
  })
  it.each(['bad', '-1', 'https://space.bilibili.com.evil.test/123', 'https://www.bilibili.com/video/BV1xx411c7mD'])('retains the invalid ID error: %s', async value => {
    const { commands, deps } = commandFixture()
    const current = session()
    await commands.get('取消订阅 <uid:string>')!.action!({ session: current }, value)
    expect(deps.store.remove).not.toHaveBeenCalled()
    expect(String(vi.mocked(current.send).mock.calls[0][0])).toContain('请输入有效数字 ID。')
  })
  it.each([true, false])('shows safe status to everyone using current login state %s', async loggedIn => {
    const config = defaults()
    config.bilibili.cookie = 'SESSDATA=private-session'
    config.bilibili.refreshToken = 'private-refresh'
    config.platforms.xiaohongshuCookie = 'private-xhs'
    config.platforms.douyin = true
    config.platforms.xiaohongshu = true
    const { commands, deps } = commandFixture(config)
    deps.isLoggedIn.mockResolvedValue(loggedIn)
    expect(commands.get('subx状态')?.authority).toBe('everyone')
    expect(commands.get('subx_status')).toBe(commands.get('subx状态'))
    const output = String(await commands.get('subx状态')!.action!({ session: session() }))
    expect(output).toContain(loggedIn ? '已登录' : '匿名')
    expect(output).toContain('B站、抖音、小红书')
    expect(output).toContain('本群订阅：2')
    expect(output).toContain('60 秒')
    expect(output).not.toMatch(/private-|SESSDATA|cookie|token/i)
    expect(deps.store.list).toHaveBeenCalledWith({ botId: 'qq:bot', channelId: 'g1' })
  })
  it('allows direct status, suppresses disabled groups, and handles failed login checks', async () => {
    const config = defaults()
    config.disabledGroups = ['g1']
    config.subscription.enabled = false
    const { commands, deps } = commandFixture(config)
    const action = commands.get('subx状态')!.action!
    expect(await action({ session: session() })).toBeUndefined()
    expect(deps.isLoggedIn).not.toHaveBeenCalled()
    deps.isLoggedIn.mockRejectedValue(new Error('private-token'))
    const output = String(await action({ session: session({ isDirect: true }) }))
    expect(output).toContain('私聊不适用')
    expect(output).toContain('暂时无法确认')
    expect(output).toContain('已关闭')
    expect(output).not.toContain('private-token')
    expect(deps.store.list).not.toHaveBeenCalled()
  })
})
