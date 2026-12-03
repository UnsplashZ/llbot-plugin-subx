import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { initWasm, Resvg } from '@resvg/resvg-wasm'
import type { Font } from 'satori'

const require = createRequire(import.meta.url)

let wasmInitPromise: Promise<void> | null = null
let fontsPromise: Promise<Font[]> | null = null

function resolveAssetsFontDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(currentDir, '..', '..', '..', 'assets', 'fonts')
}

export function getBundledFontPaths(): { regular: string; bold: string } {
  const dir = resolveAssetsFontDir()
  return {
    regular: path.join(dir, 'NotoSansSC-Regular.ttf'),
    bold: path.join(dir, 'NotoSansSC-Bold.ttf'),
  }
}

export async function ensureResvgInitialized(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      const wasmPath = require.resolve('@resvg/resvg-wasm/index_bg.wasm')
      const wasmBytes = await readFile(wasmPath)
      await initWasm(wasmBytes)
    })().catch((error) => {
      wasmInitPromise = null
      throw error
    })
  }
  return wasmInitPromise
}

export async function loadBundledFonts(): Promise<Font[]> {
  if (!fontsPromise) {
    fontsPromise = (async (): Promise<Font[]> => {
      const paths = getBundledFontPaths()
      const [regular, bold] = await Promise.all([
        readFile(paths.regular),
        readFile(paths.bold),
      ])
      return [
        { name: 'NotoSansSC', data: regular, weight: 400, style: 'normal' as const },
        { name: 'NotoSansSC', data: bold, weight: 700, style: 'normal' as const },
      ]
    })().catch((error) => {
      fontsPromise = null
      throw error
    })
  }
  return fontsPromise
}

export async function renderSvgToPng(svg: string, width?: number): Promise<Buffer> {
  await ensureResvgInitialized()
  const resvg = new Resvg(
    svg,
    width ? { fitTo: { mode: 'width', value: width } } : undefined,
  )
  const rendered = resvg.render()
  try {
    return Buffer.from(rendered.asPng())
  } finally {
    rendered.free()
    resvg.free()
  }
}
