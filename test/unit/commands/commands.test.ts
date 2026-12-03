import { describe, expect, it, vi } from 'vitest'
import { h, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { Config, groupEnabled } from '../../../src/config.js'
import { commandTarget, parseSubscription, registerCommands } from '../../../src/commands/index.js'
import { messageInput } from '../../../src/message.js'
import type { SubscriptionStore } from '../../../src/core/subscription/store.js'

const defaults = () => Config({})
const session = (overrides: Record<string, unknown> = {}) => ({ isDirect: false, channelId: 'g1', userId: 'u1', bot: { sid: 'qq:bot' }, send: vi.fn(), ...overrides }) as unknown as Session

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
      return { action: (callback: typeof item.action) => { item.action = callback } }
    } } as unknown as Context
    const login = vi.fn()
    registerCommands(context, defaults(), { store: {} as SubscriptionStore, resolve: vi.fn(), card: vi.fn(), feed: vi.fn(), sendCard: vi.fn(), login, signal: new AbortController().signal })
    expect(commands.size).toBe(7)
    expect(commands.get('登录B站')?.authority).toBe('owner')
    expect(commands.get('订阅用户 <target:text>')?.authority).toBe('admin')
    await commands.get('登录B站')!.action!({ session: session() })
    expect(login).not.toHaveBeenCalled()
    await commands.get('登录B站')!.action!({ session: session({ isDirect: true }) })
    expect(login).toHaveBeenCalledOnce()
  })
})
