import { randomUUID } from 'node:crypto'
import { AtomicStore } from '../storage.js'
import type { StorageProvider, SubscriptionEvent, SubscriptionFeed } from '../../types.js'

export interface SubscriptionTarget { botId: string; channelId: string }
export interface SubscriptionSource { kind: 'user' | 'bangumi'; id: string; label: string }
export interface SubscriptionRecord {
  key: string
  generation: string
  target: SubscriptionTarget
  source: SubscriptionSource
  initialized: boolean
  cursors: Record<string, string>
  delivered: string[]
  pending: SubscriptionEvent[]
}
interface State { version: 1; records: Record<string, SubscriptionRecord> }

export function subscriptionKey(target: SubscriptionTarget, source: Pick<SubscriptionSource, 'kind' | 'id'>): string {
  return JSON.stringify([target.botId, target.channelId, source.kind, source.id])
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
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
    return Array.isArray(record.pending) && record.pending.every(event => isRecord(event) && typeof event.key === 'string' && typeof event.cursor === 'string'
      && isRecord(event.card) && typeof event.card.type === 'string' && typeof event.card.id === 'string' && typeof event.card.title === 'string' && typeof event.card.url === 'string')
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

  async delivered(record: SubscriptionRecord, event: SubscriptionEvent): Promise<void> {
    await this.store.update(state => {
      const current = state.records[record.key]
      if (!current || current.generation !== record.generation) return
      current.pending = current.pending.filter(item => item.key !== event.key)
      current.delivered = [...current.delivered.filter(key => key !== event.key), event.key].slice(-512)
    })
  }

  settled(): Promise<void> { return this.store.settled() }
}
