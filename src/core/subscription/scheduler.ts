import type { SubscriptionEvent, SubscriptionFeed, Log } from '../../types.js'
import { SubscriptionStore, type SubscriptionRecord, type SubscriptionTarget } from './store.js'

export interface FeedProvider {
  userFeed(id: string, cursors: Record<string, string>): Promise<SubscriptionFeed>
  bangumiFeed(id: string, cursors: Record<string, string>): Promise<SubscriptionFeed>
}
interface SchedulerOptions {
  send(target: SubscriptionTarget, event: SubscriptionEvent): Promise<void>
  enabled(target: SubscriptionTarget): boolean
  log: Log
  signal: AbortSignal
  delayMs?: number
  now?: () => number
}

export class SubscriptionScheduler {
  private running?: Promise<void>
  private stopped = false
  private backoffUntil = 0
  private strikes = 0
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

  private async flush(record: SubscriptionRecord): Promise<boolean> {
    const current = await this.store.current(record)
    if (!current) return false
    for (const event of current.pending) {
      if (this.stopped || this.options.signal.aborted || !this.options.enabled(current.target) || !await this.store.current(record)) return false
      try { await this.options.send(current.target, event) }
      catch { this.options.log.warn('Subscription delivery failed; queued for retry'); return false }
      await this.store.delivered(record, event)
    }
    return true
  }

  private async run(): Promise<void> {
    try {
      const records = await this.store.list()
      for (const record of records) {
        if (this.stopped || this.options.signal.aborted) return
        if (!this.options.enabled(record.target) || !await this.flush(record)) continue
        if (this.now() < this.backoffUntil) continue
        try {
          const current = await this.store.current(record)
          if (!current) continue
          const feed = current.source.kind === 'user'
            ? await this.feeds.userFeed(current.source.id, current.cursors)
            : await this.feeds.bangumiFeed(current.source.id, current.cursors)
          if (this.stopped || this.options.signal.aborted) return
          await this.store.stage(current, feed)
          await this.flush(current)
          this.strikes = 0
        } catch (error) {
          const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
          if (code === -352 || code === -412) {
            this.strikes++
            this.backoffUntil = this.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(this.strikes - 1, 6))
            this.options.log.warn('Bilibili risk control; subscription polling backed off');
          } else if (!this.options.signal.aborted) this.options.log.warn('Subscription poll failed; cursors retained')
        }
        if (this.options.delayMs !== 0 && !this.options.signal.aborted) {
          try { await this.pause(this.options.delayMs ?? 350) }
          catch { return }
        }
      }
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
