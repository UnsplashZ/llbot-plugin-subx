import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { SubscriptionStore, type SubscriptionTarget } from '../../../src/core/subscription/store.js'
import { SubscriptionScheduler, type FeedProvider } from '../../../src/core/subscription/scheduler.js'
import { AtomicStore } from '../../../src/core/storage.js'
import type { SubscriptionEvent, SubscriptionFeed } from '../../../src/types.js'

const directories: string[] = []
async function storage() {
  const root = resolve('test/output')
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'store-test-'))
  directories.push(directory)
  return { dir: async () => directory }
}
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })
const target = { botId: 'qq:one', channelId: 'group' }
const source = { kind: 'user' as const, id: '123', label: '测试UP主' }
const event = (id: string): SubscriptionEvent => ({ key: `dynamic:${id}`, cursor: id, card: { type: 'dynamic', id, url: `https://t.bilibili.com/${id}`, title: `动态 ${id}` } })
const feed = (...ids: string[]): SubscriptionFeed => ({ events: ids.map(event), cursors: { dynamic: ids.at(-1) ?? '0' } })
function scheduler(store: SubscriptionStore, provider: FeedProvider, send = vi.fn(async (_target: SubscriptionTarget, _event: SubscriptionEvent) => {})) {
  const log = { info: vi.fn(), warn: vi.fn() }
  const controller = new AbortController()
  return { runner: new SubscriptionScheduler(store, provider, { send, log, enabled: () => true, signal: controller.signal, delayMs: 0 }), send, log, controller }
}

describe('atomic persistence', () => {
  it('serializes mutations across instances and persists private files', async () => {
    const location = await storage()
    const valid = (value: unknown): value is { count: number } => typeof value === 'object' && value !== null && 'count' in value && typeof value.count === 'number'
    const first = new AtomicStore(location, 'counter.json', () => ({ count: 0 }), valid)
    const second = new AtomicStore(location, 'counter.json', () => ({ count: 0 }), valid)
    await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 ? first : second).update(value => { value.count++ })))
    expect((await first.get()).count).toBe(20)
    expect((await stat(await first.path)).mode & 0o777).toBe(0o600)
    await writeFile(await first.path, '{not json')
    await expect(second.get()).rejects.toThrow('Invalid plugin storage JSON')
    expect(await readFile(await first.path, 'utf8')).toBe('{not json')
  })
})

describe('subscriptions', () => {
  it('baselines without historical spam and deduplicates across restart', async () => {
    const location = await storage()
    const store = new SubscriptionStore(location)
    await store.add(target, source)
    const provider = { userFeed: vi.fn().mockResolvedValueOnce(feed('1')).mockResolvedValue(feed('1', '2')), bangumiFeed: vi.fn() }
    const first = scheduler(store, provider)
    await first.runner.tick()
    expect(first.send).not.toHaveBeenCalled()
    await first.runner.tick()
    expect(first.send).toHaveBeenCalledTimes(1)
    expect(first.send.mock.calls[0][1].key).toBe('dynamic:2')
    const restarted = scheduler(new SubscriptionStore(location), provider)
    await restarted.runner.tick()
    expect(restarted.send).not.toHaveBeenCalled()
  })

  it('retries only the failed group and keeps an outbox across restart', async () => {
    const location = await storage()
    const store = new SubscriptionStore(location)
    const secondTarget = { ...target, channelId: 'second' }
    await store.add(target, source, feed('1'))
    await store.add(secondTarget, source, feed('1'))
    const provider = { userFeed: vi.fn().mockResolvedValue(feed('2')), bangumiFeed: vi.fn() }
    const send = vi.fn(async (destination: SubscriptionTarget, _event: SubscriptionEvent) => { if (destination.channelId === 'second') throw new Error('offline') })
    await scheduler(store, provider, send).runner.tick()
    expect(send).toHaveBeenCalledTimes(2)
    expect((await store.list(target))[0].pending).toHaveLength(0)
    expect((await store.list(secondTarget))[0].pending).toHaveLength(1)
    const restarted = scheduler(new SubscriptionStore(location), provider)
    await restarted.runner.tick()
    expect(restarted.send).toHaveBeenCalledTimes(1)
    expect(restarted.send.mock.calls[0][0]).toEqual(secondTarget)
  })

  it('deduplicates an archive recovered after its dynamic announcement was delivered', async () => {
    const store = new SubscriptionStore(await storage())
    await store.add(target, source, { events: [], cursors: { dynamic: '1', video: 'BVold' } })
    const announcement = { ...event('2'), key: 'video:BVnew' }
    const archive = { ...announcement, card: { ...announcement.card, type: 'video' as const, id: 'BVnew' } }
    const provider = { userFeed: vi.fn()
      .mockResolvedValueOnce({ events: [announcement], cursors: { dynamic: '2', video: 'BVold' } })
      .mockResolvedValueOnce({ events: [archive], cursors: { dynamic: '2', video: 'BVnew' } }), bangumiFeed: vi.fn() }
    const active = scheduler(store, provider)
    await active.runner.tick()
    expect((await store.list())[0].cursors).toEqual({ dynamic: '2', video: 'BVold' })
    await active.runner.tick()
    expect(active.send).toHaveBeenCalledTimes(1)
    expect((await store.list())[0].cursors).toEqual({ dynamic: '2', video: 'BVnew' })
  })

  it('never advances watermarks on failed API calls and backs off risk control', async () => {
    const store = new SubscriptionStore(await storage())
    await store.add(target, source, feed('1'))
    let now = 0
    const provider = { userFeed: vi.fn().mockRejectedValue(Object.assign(new Error('risk'), { code: -352 })), bangumiFeed: vi.fn() }
    const runner = new SubscriptionScheduler(store, provider, { send: vi.fn(), enabled: () => true, signal: new AbortController().signal, log: { info: vi.fn(), warn: vi.fn() }, now: () => now, delayMs: 0 })
    await runner.tick()
    await runner.tick()
    expect(provider.userFeed).toHaveBeenCalledTimes(1)
    expect((await store.list())[0].cursors).toEqual({ dynamic: '1' })
    now = 60_001
    await runner.tick()
    expect(provider.userFeed).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent ticks and does not resurrect removed subscriptions', async () => {
    const store = new SubscriptionStore(await storage())
    await store.add(target, source, feed('1'))
    let release!: (value: SubscriptionFeed) => void
    const provider = { userFeed: vi.fn(() => new Promise<SubscriptionFeed>(resolve => { release = resolve })), bangumiFeed: vi.fn() }
    const active = scheduler(store, provider)
    const first = active.runner.tick()
    const second = active.runner.tick()
    expect(first).toBe(second)
    await vi.waitFor(() => expect(provider.userFeed).toHaveBeenCalledTimes(1))
    await store.remove(target, source)
    await store.add(target, source, feed('1'))
    release(feed('2'))
    await first
    expect(active.send).not.toHaveBeenCalled()
    expect((await store.list())[0].cursors).toEqual({ dynamic: '1' })
  })

  it('separates bot identities and stops cleanly on abort', async () => {
    const store = new SubscriptionStore(await storage())
    await store.add(target, source, feed('1'))
    await store.add({ ...target, botId: 'qq:two' }, source, feed('1'))
    expect(await store.list()).toHaveLength(2)
    const active = scheduler(store, { userFeed: vi.fn().mockResolvedValue(feed('2')), bangumiFeed: vi.fn() })
    active.controller.abort()
    await active.runner.tick()
    await active.runner.stop()
    expect(active.send).not.toHaveBeenCalled()
  })
})
