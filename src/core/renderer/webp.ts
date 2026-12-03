import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import decode, { init } from '@jsquash/webp/decode.js'
import { PNG } from 'pngjs'

const require = createRequire(import.meta.url)
let decoderReady: Promise<void> | undefined

async function initializeDecoder(): Promise<void> {
  // Supply local WASM bytes because Node cannot fetch the package's file URL.
  const moduleOptions = {
    wasmBinary: await readFile(require.resolve('@jsquash/webp/codec/dec/webp_dec.wasm')),
    noInitialRun: true,
  }
  await init(moduleOptions)
}

export async function decodeWebpToPng(
  buffer: Buffer,
  expected: { width: number; height: number },
): Promise<Buffer> {
  await (decoderReady ??= initializeDecoder())
  const decoded = await decode(Uint8Array.from(buffer).buffer)
  if (decoded.width !== expected.width || decoded.height !== expected.height) {
    throw new Error('Decoded WebP dimensions do not match the validated header')
  }
  const png = new PNG({ width: decoded.width, height: decoded.height })
  png.data.set(decoded.data)
  return PNG.sync.write(png)
}
