import { randomUUID } from 'node:crypto'
import { AtomicStore } from '../storage.js'
import type { StorageProvider, SubscriptionEvent, SubscriptionFeed } from '../../types.js'

export interface SubscriptionTarget { botId: string; channelId: string }
export interface SubscriptionSource { kind: 'user' | 'bangumi'; id: string; label: string }
export interface PendingEvent extends SubscriptionEvent { failures?: number; retryAt?: number }
export interface SubscriptionRecord {
  key: string
  generation: string
  target: SubscriptionTarget
  source: SubscriptionSource
  initialized: boolean
  cursors: Record<string, string>
  delivered: string[]
  pending: PendingEvent[]
  pendingVideos?: PendingEvent[]
}
interface State { version: 1; records: Record<string, SubscriptionRecord> }
const maxFailures = 5

export function subscriptionKey(target: SubscriptionTarget, source: Pick<SubscriptionSource, 'kind' | 'id'>): string {
  return JSON.stringify([target.botId, target.channelId, source.kind, source.id])
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function pendingEvents(value: unknown): boolean {
  return Array.isArray(value) && value.every(event => isRecord(event) && typeof event.key === 'string' && typeof event.cursor === 'string'
    && (event.failures === undefined || typeof event.failures === 'number' && Number.isInteger(event.failures) && event.failures >= 0 && event.failures < maxFailures)
    && (event.retryAt === undefined || typeof event.retryAt === 'number' && Number.isSafeInteger(event.retryAt) && event.retryAt >= 0)
    && isRecord(event.card) && typeof event.card.type === 'string' && typeof event.card.id === 'string' && typeof event.card.title === 'string' && typeof event.card.url === 'string')
}
function valid(value: unknown): value is State {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.records)) return false
  return Object.entries(value.records).every(([key, record]) => {
    if (!isRecord(record) || !isRecord(record.target) || !isRecord(record.source) || !isRecord(record.cursors)) return false
    if (record.key !== key || typeof record.generation !== 'string' || typeof record.initialized !== 'boolean') return false
    if (typeof record.target.botId !== 'string' || typeof record.target.channelId !== 'string') return false
    if (!['user', 'bangumi'].includes(String(record.source.kind)) || typeof record.source.id !== 'string' || typeof record.source.label !== 'string') return false
    if (subscriptionKey(record.target as unknown as SubscriptionTarget, record.source as unknown as SubscriptionSource) !== key) return false
    if (!Object.values(record.cursors).every(cursor => typeof cursor === 'string')) return false
    if (!Array.isArray(record.delivered) || !record.delivered.every(item => typeof item === 'string')) return false
    return pendingEvents(record.pending) && (record.pendingVideos === undefined || pendingEvents(record.pendingVideos))
  })
}

export class SubscriptionStore {
  private readonly store: AtomicStore<State>
  constructor(storage: StorageProvider) { this.store = new AtomicStore(storage, 'subscriptions.json', () => ({ version: 1, records: {} }), valid) }

  async list(target?: SubscriptionTarget): Promise<SubscriptionRecord[]> {
    return Object.values((await this.store.get()).records).filter(record => !target || record.target.botId === target.botId && record.target.channelId === target.channelId)
  }

  async add(target: SubscriptionTarget, source: SubscriptionSource, baseline?: SubscriptionFeed): Promise<boolean> {
    return this.store.update(state => {
      const key = subscriptionKey(target, source)
      if (state.records[key]) return false
      state.records[key] = {
        key, generation: randomUUID(), target, source, initialized: !!baseline,
        cursors: baseline?.cursors ?? {}, delivered: baseline?.events.map(event => event.key).slice(-512) ?? [], pending: [],
      }
      return true
    })
  }

  async remove(target: SubscriptionTarget, source: Pick<SubscriptionSource, 'kind' | 'id'>): Promise<boolean> {
    return this.store.update(state => {
      const key = subscriptionKey(target, source)
      if (!state.records[key]) return false
      delete state.records[key]
      return true
    })
  }

  async stage(record: SubscriptionRecord, feed: SubscriptionFeed): Promise<void> {
    await this.store.update(state => {
      const current = state.records[record.key]
      if (!current || current.generation !== record.generation) return
      const known = new Set([...current.delivered, ...current.pending.map(event => event.key)])
      if (current.initialized) {
        for (const event of feed.events) if (!known.has(event.key)) { current.pending.push(event); known.add(event.key) }
      } else current.delivered = feed.events.map(event => event.key).slice(-512)
      current.cursors = feed.cursors
      current.initialized = true
    })
  }

  async current(record: SubscriptionRecord): Promise<SubscriptionRecord | undefined> {
    const current = (await this.store.get()).records[record.key]
    return current?.generation === record.generation ? current : undefined
  }

  async delivered(record: SubscriptionRecord, event: SubscriptionEvent, queueVideo = false): Promise<void> {
    await this.store.update(state => {
      const current = state.records[record.key]
      if (!current || current.generation !== record.generation) return
      current.pending = current.pending.filter(item => item.key !== event.key)
      current.delivered = [...current.delivered.filter(key => key !== event.key), event.key].slice(-512)
      if (queueVideo) {
        const pending = current.pendingVideos ??= []
        if (!pending.some(item => item.key === event.key)) {
          const { failures: _failures, retryAt: _retryAt, ...video } = event as PendingEvent
          pending.push(video)
        }
      }
    })
  }

  async settleDelivery(record: SubscriptionRecord, event: SubscriptionEvent, queue: 'pending' | 'pendingVideos', retryAtFrom?: number): Promise<'removed' | 'retry' | undefined> {
    return this.store.update(state => {
      const current = state.records[record.key]
      if (!current || current.generation !== record.generation) return
      const pending = current[queue]
      const index = pending?.findIndex(item => item.key === event.key) ?? -1
      if (!pending || index < 0) return
      const item = pending[index]
      if (retryAtFrom !== undefined) {
        const failures = (item.failures ?? 0) + 1
        if (failures < maxFailures) {
          item.failures = failures
          item.retryAt = retryAtFrom + 15_000 * 2 ** (failures - 1)
          return 'retry'
        }
      }
      pending.splice(index, 1)
      if (queue === 'pending') current.delivered = [...current.delivered, event.key].slice(-512)
      return 'removed'
    })
  }

  settled(): Promise<void> { return this.store.settled() }
}
