import { mkdir, readFile, readdir, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelDownloadTimers, cleanDownloads, DownloadWorkspace, ensureDiskQuota, getDownloadStats, pruneExpiredFiles, scheduleDelete } from '../../../src/core/media/index.js'
import { temporaryStorage } from './fixtures.js'

let temp: Awaited<ReturnType<typeof temporaryStorage>>
let dir: string
let workspace: DownloadWorkspace | undefined
beforeEach(async () => {
  temp = await temporaryStorage()
  dir = join(temp.dir, 'downloads')
})
afterEach(async () => {
  await workspace?.stop()
  await cancelDownloadTimers()
  await temp.remove()
  workspace = undefined
  vi.useRealTimers()
})

const empty = { fileCount: 0, totalBytes: 0 }

describe('Media cleanup', () => {
  it('resolves downloads under the plugin storage and handles a missing directory', async () => {
    workspace = new DownloadWorkspace(temp.storage)
    expect(await workspace.dir()).toBe(dir)
    await expect(workspace.getDownloadStats()).resolves.toEqual(empty)
    await expect(workspace.cleanDownloads()).resolves.toEqual({ status: 'cleaned', removed: empty })
    expect(await readdir(temp.dir)).toEqual([])
  })

  it('counts and deletes regular download files while leaving links and subdirectories alone', async () => {
    await mkdir(dir)
    const other = join(temp.dir, 'other.mp4')
    await writeFile(other, 'outside')
    await writeFile(join(dir, 'video.mp4'), '12345')
    await writeFile(join(dir, 'audio.tmp'), '123')
    await symlink(other, join(dir, 'link.mp4'))
    await mkdir(join(dir, 'folder'))
    await expect(getDownloadStats(dir)).resolves.toEqual({ fileCount: 2, totalBytes: 8 })
    await expect(cleanDownloads(dir, { activeTasksCount: 1 })).resolves.toEqual({ status: 'busy', activeTasksCount: 1 })
    await expect(ensureDiskQuota(dir, 8)).rejects.toMatchObject({ code: 'DISK_QUOTA' })
    await expect(ensureDiskQuota(dir, 9)).resolves.toEqual({ fileCount: 2, totalBytes: 8 })
    await expect(cleanDownloads(dir, { activeTasksCount: 0 })).resolves.toEqual({ status: 'cleaned', removed: { fileCount: 2, totalBytes: 8 } })
    expect((await readdir(dir)).sort()).toEqual(['folder', 'link.mp4'])
    expect(await readFile(other, 'utf8')).toBe('outside')
  })

  it('refuses to scan or clean a symlinked downloads directory', async () => {
    const outside = join(temp.dir, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'video.mp4'), 'video')
    await symlink(outside, dir)
    await expect(cleanDownloads(dir, { activeTasksCount: 0 })).rejects.toThrow('Download path must be a directory')
    expect(await readdir(outside)).toEqual(['video.mp4'])
  })

  it('prunes by modification time and respects workspace activity and pending delayed deletions', async () => {
    workspace = new DownloadWorkspace(temp.storage)
    await mkdir(dir)
    const fresh = join(dir, 'fresh.mp4')
    const old = join(dir, 'old.mp4')
    const scheduled = join(dir, 'scheduled.mp4')
    await Promise.all([writeFile(fresh, 'new'), writeFile(old, 'old'), writeFile(scheduled, 'deferred')])
    await Promise.all([utimes(old, 1, 1), utimes(scheduled, 1, 1)])
    workspace.scheduleDelete(scheduled, 60_000)
    const gate = Promise.withResolvers<void>()
    const task = workspace.run(async () => { await gate.promise; return { value: true, keep: [] } })
    await expect(workspace.pruneExpiredFiles(5_000)).resolves.toEqual(empty)
    gate.resolve()
    await task
    await expect(workspace.pruneExpiredFiles(5_000)).resolves.toEqual({ fileCount: 1, totalBytes: 3 })
    expect((await readdir(dir)).sort()).toEqual(['fresh.mp4', 'scheduled.mp4'])
    await expect(pruneExpiredFiles(dir, 5_000)).resolves.toEqual({ fileCount: 1, totalBytes: 8 })
  })

  it('reschedules delayed deletion and cancels outstanding timers on demand', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'clearInterval', 'clearTimeout'] })
    await mkdir(dir)
    const delayed = join(dir, 'delayed.mp4')
    const cancelled = join(dir, 'cancelled.mp4')
    await Promise.all([writeFile(delayed, 'old'), writeFile(cancelled, 'cancelled')])
    scheduleDelete(delayed, 30)
    scheduleDelete(delayed, 60)
    await vi.advanceTimersByTimeAsync(30)
    expect(await readFile(delayed, 'utf8')).toBe('old')
    await vi.advanceTimersByTimeAsync(30)
    await vi.waitFor(async () => expect(await readdir(dir)).toEqual(['cancelled.mp4']))
    scheduleDelete(cancelled, 50)
    await cancelDownloadTimers()
    await vi.advanceTimersByTimeAsync(100)
    expect(await readdir(dir)).toEqual(['cancelled.mp4'])
  })

  it('runs periodic pruning and cancels workspace deletion and prune timers on stop', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'clearInterval', 'clearTimeout'] })
    workspace = new DownloadWorkspace(temp.storage)
    await mkdir(dir)
    const old = join(dir, 'old.mp4')
    await writeFile(old, 'old')
    await utimes(old, 1, 1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await vi.waitFor(async () => expect(await readdir(dir)).toEqual([]))
    const retained = join(dir, 'retained.mp4')
    await writeFile(retained, 'retained')
    await utimes(retained, 1, 1)
    workspace.scheduleDelete(retained, 10)
    await workspace.stop()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(await readdir(dir)).toEqual(['retained.mp4'])
  })
})
