import type { SubscriptionEvent, SubscriptionFeed, Log } from '../../types.js'
import { SubscriptionStore, type PendingEvent, type SubscriptionRecord, type SubscriptionTarget } from './store.js'

export interface FeedProvider {
  userFeed(id: string, cursors: Record<string, string>): Promise<SubscriptionFeed & { riskCode?: number }>
  bangumiFeed(id: string, cursors: Record<string, string>): Promise<SubscriptionFeed>
}
interface SchedulerOptions {
  send(target: SubscriptionTarget, event: SubscriptionEvent): Promise<void>
  sendVideo?(targets: readonly SubscriptionTarget[], event: SubscriptionEvent): Promise<readonly SubscriptionTarget[]>
  enabled(target: SubscriptionTarget): boolean
  log: Log
  signal: AbortSignal
  delayMs?: number
  now?: () => number
}

const riskCodes = new Set([-352, -412, -429])
const riskDelay = (strikes: number) => Math.min(3_600_000, 60_000 * 2 ** Math.min(strikes - 1, 6))

export class SubscriptionScheduler {
  private running?: Promise<void>
  private stopped = false
  private backoffUntil = 0
  private strikes = 0
  private readonly sourceBackoff = new Map<string, { until: number; strikes: number }>()
  private readonly now: () => number

  constructor(private readonly store: SubscriptionStore, private readonly feeds: FeedProvider, private readonly options: SchedulerOptions) {
    this.now = options.now ?? Date.now
  }

  tick(): Promise<void> {
    if (this.stopped || this.options.signal.aborted) return Promise.resolve()
    if (this.running) return this.running
    this.running = this.run().finally(() => { this.running = undefined })
    return this.running
  }

  private get inactive(): boolean { return this.stopped || this.options.signal.aborted }

  private async flush(record: SubscriptionRecord): Promise<void> {
    const current = await this.store.current(record)
    if (!current) return
    for (const event of current.pending) {
      if (this.inactive || !this.options.enabled(current.target) || !await this.store.current(record)) return
      if ((event.retryAt ?? 0) > this.now()) return
      try { await this.options.send(current.target, event) }
      catch {
        if (this.inactive) return
        const outcome = await this.failed(record, event, 'pending')
        if (outcome !== 'removed') return
        continue
      }
      await this.store.delivered(record, event, !!this.options.sendVideo && event.kind === 'video' && !!event.videoBvid && event.card.type === 'video')
    }
  }

  private async failed(record: SubscriptionRecord, event: SubscriptionEvent, queue: 'pending' | 'pendingVideos') {
    const outcome = await this.store.settleDelivery(record, event, queue, this.now())
    if (outcome) this.options.log.warn(`Subscription ${queue === 'pending' ? 'card' : 'video'} ${event.key} delivery failed; ${outcome === 'removed' ? 'retry limit reached' : 'queued for retry'}`)
    return outcome
  }

  private async flushVideos(records: SubscriptionRecord[]): Promise<void> {
    const send = this.options.sendVideo
    if (!send) return
    const videos = new Map<string, { record: SubscriptionRecord; event: PendingEvent }[]>()
    for (const record of records) {
      const current = await this.store.current(record)
      if (!current || !this.options.enabled(current.target)) continue
      for (const event of current.pendingVideos ?? []) {
        if ((event.retryAt ?? 0) > this.now()) continue
        const batch = videos.get(event.key) ?? []
        batch.push({ record: current, event })
        videos.set(event.key, batch)
      }
    }
    for (const batch of videos.values()) {
      if (this.inactive) return
      const eligible = []
      for (const item of batch) if (await this.store.current(item.record)) eligible.push(item)
      if (!eligible.length) continue
      const targets = eligible.map(({ record }) => record.target)
      const failed = new Set(await send(targets, eligible[0].event).catch(() => targets))
      for (const { record, event } of eligible) {
        if (!failed.has(record.target)) await this.store.settleDelivery(record, event, 'pendingVideos')
        else if (!this.inactive) await this.failed(record, event, 'pendingVideos')
      }
    }
  }

  private backOff(): void {
    this.strikes++
    this.backoffUntil = this.now() + riskDelay(this.strikes)
    this.options.log.warn('Bilibili risk control; subscription polling backed off')
  }

  private async run(): Promise<void> {
    try {
      const records = (await this.store.list()).filter(record => this.options.enabled(record.target))
      const activeSources = new Set<string>()
      const batches = new Map<string, { sourceKey: string; records: SubscriptionRecord[] }>()
      for (const record of records) {
        const sourceKey = JSON.stringify([record.source.kind, record.source.id])
        activeSources.add(sourceKey)
        const key = JSON.stringify([sourceKey, Object.entries(record.cursors).sort(([left], [right]) => left.localeCompare(right))])
        const batch = batches.get(key) ?? { sourceKey, records: [] }
        batch.records.push(record)
        batches.set(key, batch)
      }
      for (const key of this.sourceBackoff.keys()) if (!activeSources.has(key)) this.sourceBackoff.delete(key)
      const partiallyLimited = new Set<string>(), healthy = new Set<string>()
      for (const { sourceKey, records: batch } of batches.values()) {
        if (this.inactive || this.now() < this.backoffUntil) break
        if (this.now() < (this.sourceBackoff.get(sourceKey)?.until ?? 0)) continue
        const [{ source, cursors }] = batch
        let feed: (SubscriptionFeed & { riskCode?: number }) | undefined
        try {
          feed = source.kind === 'user' ? await this.feeds.userFeed(source.id, cursors) : await this.feeds.bangumiFeed(source.id, cursors)
        } catch (error) {
          if (this.inactive) return
          const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
          if (typeof code === 'number' && riskCodes.has(code)) this.backOff()
          else this.options.log.warn('Subscription poll failed; cursors retained')
        }
        if (this.inactive) return
        if (feed) {
          for (const record of batch) await this.store.stage(record, feed)
          if (feed.riskCode !== undefined && riskCodes.has(feed.riskCode)) partiallyLimited.add(sourceKey)
          else { healthy.add(sourceKey); this.strikes = 0 }
        }
        if (this.options.delayMs !== 0 && !this.options.signal.aborted) {
          try { await this.pause(this.options.delayMs ?? 350) }
          catch { return }
        }
      }
      for (const key of healthy) if (!partiallyLimited.has(key)) this.sourceBackoff.delete(key)
      for (const key of partiallyLimited) {
        const strikes = (this.sourceBackoff.get(key)?.strikes ?? 0) + 1
        this.sourceBackoff.set(key, { until: this.now() + riskDelay(strikes), strikes })
        this.options.log.warn(`Bilibili risk control; partial subscription polling backed off for ${key}`)
      }
      for (const record of records) await this.flush(record)
      await this.flushVideos(records)
    } catch {
      if (!this.options.signal.aborted) this.options.log.warn('Subscription storage unavailable; polling paused')
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.options.signal.removeEventListener('abort', abort); resolve() }
      const abort = () => { clearTimeout(timer); this.options.signal.removeEventListener('abort', abort); reject(new Error('Aborted')) }
      const timer = setTimeout(done, ms)
      this.options.signal.addEventListener('abort', abort, { once: true })
      if (this.options.signal.aborted) abort()
    })
  }

  async stop(): Promise<void> { this.stopped = true; await this.running; await this.store.settled() }
}
