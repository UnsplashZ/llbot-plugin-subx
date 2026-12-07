import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import type { HttpOptions, HttpResult, StorageProvider } from '../../../src/types.js'

export async function temporaryStorage() {
  const dir = await mkdtemp(join(tmpdir(), 'subx-media-'))
  const storage: StorageProvider = { dir: async () => dir }
  return { dir, storage, remove: () => rm(dir, { force: true, recursive: true }) }
}

export function httpMock() {
  return {
    request: vi.fn<(url: string, options?: HttpOptions) => Promise<HttpResult>>(),
    json: vi.fn(),
    text: vi.fn(),
  }
}

function box(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(header.length + data.length)
  header.write(type, 4)
  return Buffer.concat([header, data])
}

export function mp4(duration?: number): Buffer {
  const fileType = box('ftyp', Buffer.from('isom0000isom'))
  if (duration === undefined) return fileType
  const movieHeader = Buffer.alloc(20)
  movieHeader.writeUInt32BE(1_000, 12)
  movieHeader.writeUInt32BE(duration * 1_000, 16)
  return Buffer.concat([fileType, box('moov', box('mvhd', movieHeader))])
}

export function response(url: string, body: Buffer, status = 200, headers?: HeadersInit): HttpResult {
  return { url, body, status, headers: new Headers(headers) }
}
