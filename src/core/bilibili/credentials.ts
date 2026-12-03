import { createHash } from 'node:crypto'
import type { StorageProvider } from '../../types.js'
import { AtomicStore } from '../storage.js'

export interface CredentialPair { cookie: string | null; refreshToken: string | null }
export interface CredentialSnapshot extends CredentialPair {
  revision: number
  nextCheckAt: number
  pendingConfirmToken: string | null
}
interface StoredCredentials extends CredentialSnapshot { fingerprint: string }

function valid(value: unknown): value is StoredCredentials {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<StoredCredentials>
  return typeof row.fingerprint === 'string' && Number.isSafeInteger(row.revision) && Number.isFinite(row.nextCheckAt)
    && [row.cookie, row.refreshToken, row.pendingConfirmToken].every(field => field === null || typeof field === 'string')
}

export class CredentialStore {
  readonly ready: Promise<void>
  private readonly store: AtomicStore<StoredCredentials>
  private readonly pending = new Set<Promise<unknown>>()

  constructor(storage: StorageProvider, initial: CredentialPair) {
    const cookie = initial.cookie ?? null
    const refreshToken = initial.refreshToken ?? null
    const fingerprint = createHash('sha256').update(JSON.stringify([cookie, refreshToken])).digest('hex')
    const configured = { cookie, refreshToken, fingerprint, pendingConfirmToken: null, nextCheckAt: 0 }
    this.store = new AtomicStore(storage, 'bilibili-credentials.json', () => ({ ...configured, revision: 0 }), valid)
    this.ready = this.store.update(row => {
      if (row.fingerprint !== fingerprint) Object.assign(row, configured, { revision: row.revision + 1 })
    })
  }

  async get(): Promise<CredentialPair> {
    const { cookie, refreshToken } = await this.snapshot()
    return { cookie, refreshToken }
  }

  async snapshot(): Promise<CredentialSnapshot> {
    await this.ready
    const { fingerprint: _, ...snapshot } = await this.store.get()
    return snapshot
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task)
    return task.finally(() => this.pending.delete(task))
  }

  save(revision: number, patch: Partial<Omit<CredentialSnapshot, 'revision'>>): Promise<boolean> {
    return this.track(this.compareAndSave(revision, patch))
  }

  private async compareAndSave(revision: number, patch: Partial<Omit<CredentialSnapshot, 'revision'>>): Promise<boolean> {
    await this.ready
    return this.store.update(row => {
      if (row.revision !== revision) return false
      Object.assign(row, patch, { revision: revision + 1 })
      return true
    })
  }

  replace(pair: CredentialPair): Promise<void> {
    return this.track(this.replaceCurrent(pair))
  }

  private async replaceCurrent(pair: CredentialPair): Promise<void> {
    const patch = { cookie: pair.cookie, refreshToken: pair.refreshToken, pendingConfirmToken: null, nextCheckAt: 0 }
    // A completed interactive login takes precedence over concurrent maintenance.
    while (!await this.compareAndSave((await this.snapshot()).revision, patch)) { /* retry with the current revision */ }
  }

  async settled(): Promise<void> {
    await this.ready
    await Promise.all(this.pending)
    await this.store.settled()
  }
}
