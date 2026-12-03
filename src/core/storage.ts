import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { StorageProvider } from '../types.js'

const queues = new Map<string, Promise<unknown>>()

export class AtomicStore<T> {
  readonly path: Promise<string>

  constructor(storage: StorageProvider, filename: string, private readonly initial: () => T, private readonly validate: (value: unknown) => value is T) {
    this.path = storage.dir().then(root => join(root, filename))
  }

  private async readFile(path: string): Promise<T> {
    let text: string
    try { text = await readFile(path, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.initial()
      throw new Error('Unable to read plugin storage', { cause: error })
    }
    let value: unknown
    try { value = JSON.parse(text) }
    catch { throw new Error('Invalid plugin storage JSON') }
    if (!this.validate(value)) throw new Error('Invalid plugin storage data')
    return value
  }

  private async serial<R>(operation: (path: string) => Promise<R>): Promise<R> {
    const path = await this.path
    const task = (queues.get(path) ?? Promise.resolve()).catch(() => {}).then(() => operation(path))
    queues.set(path, task)
    try { return await task }
    finally { if (queues.get(path) === task) queues.delete(path) }
  }

  get(): Promise<T> { return this.serial(path => this.readFile(path)) }

  update<R>(change: (draft: T) => R | Promise<R>): Promise<R> {
    return this.serial(async path => {
      const draft = await this.readFile(path)
      const result = await change(draft)
      if (!this.validate(draft)) throw new Error('Invalid plugin storage update')
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        const handle = await open(temporary, 'wx', 0o600)
        try { await handle.writeFile(JSON.stringify(draft) + '\n', 'utf8'); await handle.sync() }
        finally { await handle.close() }
        await rename(temporary, path)
      } finally {
        await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
      }
      return result
    })
  }

  async settled(): Promise<void> { await queues.get(await this.path) }
}
