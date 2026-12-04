import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { initWasm, Resvg } from '@resvg/resvg-wasm'
import type { Font } from 'satori'
import type { HttpClient, StorageProvider } from '../../types.js'

const require = createRequire(import.meta.url)

let wasmInitPromise: Promise<void> | null = null
const fontsPromises = new Map<string, Promise<Font[]>>()

const FONT_DOWNLOAD_TIMEOUT_MS = 60_000
const FONT_MAX_BYTES = 32 * 1024 * 1024

export interface BundledFontSpec {
  file: string
  weight: 400 | 700
  sha256: string
  urls: readonly string[]
}

export const FONT_SPECS: readonly BundledFontSpec[] = [
  {
    file: 'NotoSansSC-Regular.ttf',
    weight: 400,
    sha256: 'b1c3cfa55051eae01f430990b9dd18d34c0262e81109ea207794b7005ac11b3e',
    urls: [
      'https://cdn.jsdelivr.net/gh/UnsplashZ/llbot-plugin-subx@main/assets/fonts/NotoSansSC-Regular.ttf',
      'https://fastly.jsdelivr.net/gh/UnsplashZ/llbot-plugin-subx@main/assets/fonts/NotoSansSC-Regular.ttf',
      'https://raw.githubusercontent.com/UnsplashZ/llbot-plugin-subx/main/assets/fonts/NotoSansSC-Regular.ttf',
    ],
  },
  {
    file: 'NotoSansSC-Bold.ttf',
    weight: 700,
    sha256: '97239b0ee5e182b7c9382b163c921966c2b16a1c239b071f8a3806d0f046b332',
    urls: [
      'https://cdn.jsdelivr.net/gh/UnsplashZ/llbot-plugin-subx@main/assets/fonts/NotoSansSC-Bold.ttf',
      'https://fastly.jsdelivr.net/gh/UnsplashZ/llbot-plugin-subx@main/assets/fonts/NotoSansSC-Bold.ttf',
      'https://raw.githubusercontent.com/UnsplashZ/llbot-plugin-subx/main/assets/fonts/NotoSansSC-Bold.ttf',
    ],
  },
]

export interface FontLoaderOptions {
  http?: HttpClient
  storage?: StorageProvider
  cacheDir?: string
  specs?: readonly BundledFontSpec[]
}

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

function matchesSha256(bytes: Buffer, expected: string): boolean {
  return createHash('sha256').update(bytes).digest('hex') === expected
}

async function readVerifiedFont(filePath: string, expectedSha256: string): Promise<Buffer | null> {
  try {
    const bytes = await readFile(filePath)
    if (bytes.length === 0) return null
    if (!matchesSha256(bytes, expectedSha256)) return null
    return bytes
  } catch {
    return null
  }
}

async function writeAtomicFont(filePath: string, bytes: Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, bytes)
    await rename(tempPath, filePath)
  } finally {
    await unlink(tempPath).catch(() => {})
  }
}

async function downloadFont(spec: BundledFontSpec, http: HttpClient): Promise<Buffer> {
  let lastError: unknown
  for (const url of spec.urls) {
    try {
      const response = await http.request(url, {
        timeoutMs: FONT_DOWNLOAD_TIMEOUT_MS,
        maxBytes: FONT_MAX_BYTES,
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status} while downloading ${spec.file}`)
      }
      if (!matchesSha256(response.body, spec.sha256)) {
        throw new Error(`Checksum mismatch for ${spec.file}`)
      }
      return response.body
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`Unable to download font ${spec.file}`, { cause: lastError })
}

async function resolveCacheDir(options?: FontLoaderOptions): Promise<string> {
  if (options?.cacheDir) return options.cacheDir
  if (options?.storage) return path.join(await options.storage.dir(), 'fonts')
  return resolveAssetsFontDir()
}

async function loadOneFont(spec: BundledFontSpec, bundledDir: string, cacheDir: string, http?: HttpClient): Promise<Font> {
  const bundled = await readVerifiedFont(path.join(bundledDir, spec.file), spec.sha256)
  if (bundled) {
    return { name: 'NotoSansSC', data: bundled, weight: spec.weight, style: 'normal' as const }
  }

  const cachedPath = path.join(cacheDir, spec.file)
  if (cacheDir !== bundledDir) {
    const cached = await readVerifiedFont(cachedPath, spec.sha256)
    if (cached) {
      return { name: 'NotoSansSC', data: cached, weight: spec.weight, style: 'normal' as const }
    }
  }

  if (!http) {
    throw new Error(`Font ${spec.file} is missing and no HTTP client is available to download it`)
  }

  const downloaded = await downloadFont(spec, http)
  await writeAtomicFont(cachedPath, downloaded).catch(() => {})
  return { name: 'NotoSansSC', data: downloaded, weight: spec.weight, style: 'normal' as const }
}

export async function loadBundledFonts(options?: FontLoaderOptions): Promise<Font[]> {
  const bundledDir = resolveAssetsFontDir()
  const cacheDir = await resolveCacheDir(options)
  const specs = options?.specs ?? FONT_SPECS
  const key = options?.specs ? `custom:${cacheDir}:${specs.map((s) => s.sha256).join(',')}` : cacheDir
  let pending = fontsPromises.get(key)
  if (!pending) {
    pending = Promise.all(specs.map((spec) => loadOneFont(spec, bundledDir, cacheDir, options?.http))).catch((error) => {
      fontsPromises.delete(key)
      throw error
    })
    fontsPromises.set(key, pending)
  }
  return pending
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
