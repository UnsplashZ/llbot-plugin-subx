import { randomUUID } from 'node:crypto'
import { lstat, mkdir, opendir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { StorageProvider } from '../../types.js'

export const DEFAULT_DOWNLOAD_QUOTA_BYTES = 5 * 1024 ** 3
export const DEFAULT_AUTO_DELETE_DELAY_MS = 60_000
const DEFAULT_MAX_FILE_AGE_MS = 60 * 60_000
const PRUNE_INTERVAL_MS = 5 * 60_000

export interface DownloadStats { fileCount: number; totalBytes: number }
export type CleanDownloadsResult =
  | { status: 'busy'; activeTasksCount: number }
  | { status: 'cleaned'; removed: DownloadStats }

export type MediaDownloadErrorCode =
  | 'DISABLED' | 'DUPLICATE' | 'STOPPED' | 'DISK_QUOTA' | 'INVALID_PAGE' | 'DURATION_LIMIT' | 'DURATION_UNKNOWN'
  | 'FILE_SIZE_LIMIT' | 'NO_STREAMS' | 'INVALID_MEDIA' | 'BILIBILI_API' | 'FFMPEG_FAILED'

export class MediaDownloadError extends Error {
  constructor(readonly code: MediaDownloadErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'MediaDownloadError'
  }
}

async function ignoreMissing<T>(operation: Promise<T>): Promise<T | undefined> {
  try { return await operation }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function* downloadFiles(dir: string) {
  const stat = await ignoreMissing(lstat(dir))
  if (!stat) return
  if (!stat.isDirectory()) throw new Error('Download path must be a directory')
  const entries = await ignoreMissing(opendir(dir))
  if (!entries) return
  for await (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(dir, entry.name)
    const file = await ignoreMissing(lstat(path))
    if (file?.isFile()) yield { path, file }
  }
}

async function countFiles(dir: string, remove?: (path: string, mtimeMs: number) => boolean): Promise<DownloadStats> {
  const stats = { fileCount: 0, totalBytes: 0 }
  for await (const { path, file } of downloadFiles(dir)) {
    if (remove) {
      if (!remove(path, file.mtimeMs)) continue
      if (!await ignoreMissing(unlink(path).then(() => true))) continue
    }
    stats.fileCount++
    stats.totalBytes += file.size
  }
  return stats
}

export function getDownloadStats(dir: string): Promise<DownloadStats> {
  return countFiles(dir)
}

export async function cleanDownloads(dir: string, { activeTasksCount }: { activeTasksCount: number }): Promise<CleanDownloadsResult> {
  if (activeTasksCount > 0) return { status: 'busy', activeTasksCount }
  return { status: 'cleaned', removed: await countFiles(dir, () => true) }
}

export function pruneExpiredFiles(dir: string, maxAgeMs: number): Promise<DownloadStats> {
  return prune(dir, maxAgeMs)
}

function prune(dir: string, maxAgeMs: number, scheduled?: ReadonlyMap<string, NodeJS.Timeout>): Promise<DownloadStats> {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new RangeError('Invalid download file age')
  const cutoff = Date.now() - maxAgeMs
  return countFiles(dir, (path, mtimeMs) => mtimeMs <= cutoff && !scheduled?.has(path))
}

/** Preflight against the current on-disk size of the download directory. */
export async function ensureDiskQuota(dir: string, maxBytes = DEFAULT_DOWNLOAD_QUOTA_BYTES): Promise<DownloadStats> {
  const stats = await getDownloadStats(dir)
  if (stats.totalBytes >= maxBytes) {
    throw new MediaDownloadError('DISK_QUOTA', `Download directory reached its ${maxBytes}-byte quota`)
  }
  return stats
}

function reportCleanupError(error: unknown) {
  console.warn('Media download cleanup failed', error)
}

class DeleteScheduler {
  readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly pending = new Set<Promise<unknown>>()

  schedule(filePath: string, delayMs: number): void {
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 2 ** 31 - 1) throw new RangeError('Invalid delete delay')
    const path = resolve(filePath)
    const previous = this.timers.get(path)
    if (previous) clearTimeout(previous)
    const timer = setTimeout(() => {
      const deletion = ignoreMissing(unlink(path)).catch(reportCleanupError).finally(() => {
        if (this.timers.get(path) === timer) this.timers.delete(path)
        this.pending.delete(deletion)
      })
      this.pending.add(deletion)
    }, delayMs)
    timer.unref()
    this.timers.set(path, timer)
  }

  async cancel(): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    await Promise.all(this.pending)
  }
}

const standaloneDeletes = new DeleteScheduler()

export function scheduleDelete(filePath: string, delayMs: number): void {
  standaloneDeletes.schedule(filePath, delayMs)
}

/** Cancel standalone deletions. DownloadWorkspace.stop handles each workspace's own timers. */
export function cancelDownloadTimers(): Promise<void> {
  return standaloneDeletes.cancel()
}

class Semaphore {
  private running = 0
  private readonly waiting = new Set<() => void>()

  constructor(private readonly limit: number) {}

  async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.running < this.limit) {
      this.running++
      return
    }
    await new Promise<void>((grant, reject) => {
      const enqueue = () => {
        this.waiting.delete(enqueue)
        signal.removeEventListener('abort', abort)
        grant()
      }
      const abort = () => {
        this.waiting.delete(enqueue)
        reject(signal.reason)
      }
      this.waiting.add(enqueue)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  release(): void {
    const next = this.waiting.values().next().value
    if (next) next()
    else this.running--
  }
}

export interface DownloadWorkspaceOptions { maxConcurrency?: number; maxBytes?: number }

type TemporaryDownload<T> = { value: T; keep: readonly string[] }
type DownloadOperation<T> = (allocate: (extension: string) => string, signal: AbortSignal) => Promise<TemporaryDownload<T>>

/** Share one workspace between both engines for cleanup and concurrency across platforms. */
export class DownloadWorkspace {
  private readonly semaphore: Semaphore
  private readonly shutdown = new AbortController()
  private readonly tasks = new Set<Promise<unknown>>()
  private readonly deletions = new DeleteScheduler()
  private readonly pruneTimer: NodeJS.Timeout
  private readonly maxBytes: number
  private maintenance?: Promise<unknown>

  constructor(private readonly storage: StorageProvider, options: DownloadWorkspaceOptions = {}) {
    const limit = options.maxConcurrency ?? 3
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid download concurrency limit')
    this.maxBytes = options.maxBytes ?? DEFAULT_DOWNLOAD_QUOTA_BYTES
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) throw new RangeError('Invalid download quota')
    this.semaphore = new Semaphore(limit)
    this.pruneTimer = setInterval(() => { void this.pruneExpiredFiles().catch(reportCleanupError) }, PRUNE_INTERVAL_MS)
    this.pruneTimer.unref()
  }

  get signal(): AbortSignal { return this.shutdown.signal }
  get activeTasksCount(): number { return this.tasks.size }

  async dir(): Promise<string> { return resolve(await this.storage.dir(), 'downloads') }

  async getDownloadStats(): Promise<DownloadStats> { return getDownloadStats(await this.dir()) }

  cleanDownloads(): Promise<CleanDownloadsResult> {
    const activeTasksCount = this.activeTasksCount
    if (activeTasksCount) return Promise.resolve({ status: 'busy', activeTasksCount })
    return this.maintain(async () => {
      const result = await cleanDownloads(await this.dir(), { activeTasksCount })
      await this.deletions.cancel()
      return result
    })
  }

  pruneExpiredFiles(maxAgeMs = DEFAULT_MAX_FILE_AGE_MS): Promise<DownloadStats> {
    if (this.activeTasksCount) return Promise.resolve({ fileCount: 0, totalBytes: 0 })
    return this.maintain(async () => prune(await this.dir(), maxAgeMs, this.deletions.timers))
  }

  scheduleDelete(filePath: string, delayMs: number): void {
    if (!this.signal.aborted) this.deletions.schedule(filePath, delayMs)
  }

  run<T>(operation: DownloadOperation<T>, signal?: AbortSignal): Promise<T> {
    const taskSignal = signal ? AbortSignal.any([signal, this.signal]) : this.signal
    const task = this.execute(operation, taskSignal).finally(() => this.tasks.delete(task))
    this.tasks.add(task)
    return task
  }

  async stop(): Promise<void> {
    this.shutdown.abort(new MediaDownloadError('STOPPED', 'Media download workspace stopped'))
    clearInterval(this.pruneTimer)
    await Promise.allSettled([this.deletions.cancel(), this.maintenance, ...this.tasks])
  }

  private maintain<T>(operation: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted()
    // Serialize maintenance and make subsequently admitted tasks wait for it.
    const previous = this.maintenance
    const task = Promise.resolve(previous).then(operation, operation).finally(() => {
      if (this.maintenance === task) this.maintenance = undefined
    })
    this.maintenance = task
    return task
  }

  private async execute<T>(operation: DownloadOperation<T>, signal: AbortSignal): Promise<T> {
    await this.semaphore.acquire(signal)
    try {
      await this.maintenance
      signal.throwIfAborted()
      const dir = await this.dir()
      await ensureDiskQuota(dir, this.maxBytes)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      return await runWithTemporaryFiles(dir, operation, signal)
    } finally {
      this.semaphore.release()
    }
  }
}

async function runWithTemporaryFiles<T>(dir: string, operation: DownloadOperation<T>, signal: AbortSignal): Promise<T> {
  const paths = new Set<string>()
  const allocate = (extension: string) => {
    const path = join(dir, `${randomUUID()}${extension}`)
    paths.add(path)
    return path
  }
  const remove = async (keep: readonly string[] = []) => {
    const results = await Promise.allSettled([...paths].filter(path => !keep.includes(path)).map(path => ignoreMissing(unlink(path))))
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length) throw new AggregateError(failures, 'Could not remove temporary download files')
  }
  try {
    const { value, keep } = await operation(allocate, signal)
    signal.throwIfAborted()
    await remove(keep)
    signal.throwIfAborted()
    return value
  } catch (error) {
    try { await remove() }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Download and temporary file cleanup failed') }
    throw error
  }
}
