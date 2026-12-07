import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { initWasm, Resvg } from '@resvg/resvg-wasm'
import type { Font } from 'satori'
import type { HttpClient, StorageProvider } from '../../types.js'

const require = createRequire(import.meta.url)

let wasmInitPromise: Promise<void> | null = null
const fontsPromises = new Map<string, Promise<Font[]>>()

const FONT_DOWNLOAD_TIMEOUT_MS = 30_000
const FONT_MAX_BYTES = 32 * 1024 * 1024
const SYSTEM_FONT_MAX_DEPTH = 5

export interface BundledFontSpec {
  file: string
  weight: 400 | 700
  sha256?: string
  urls: readonly string[]
}

export const FONT_SPECS: readonly BundledFontSpec[] = [
  {
    file: 'NotoSansSC-Regular.ttf',
    weight: 400,
    sha256: 'b1c3cfa55051eae01f430990b9dd18d34c0262e81109ea207794b7005ac11b3e',
    urls: [
      'https://ghfast.top/https://raw.githubusercontent.com/UnsplashZ/llbot-plugin-subx/main/assets/fonts/NotoSansSC-Regular.ttf',
      'https://gh-proxy.org/https://raw.githubusercontent.com/UnsplashZ/llbot-plugin-subx/main/assets/fonts/NotoSansSC-Regular.ttf',
      'https://raw.githubusercontent.com/UnsplashZ/llbot-plugin-subx/main/assets/fonts/NotoSansSC-Regular.ttf',
      'https://cdn.jsdelivr.net/gh/UnsplashZ/llbot-plugin-subx@main/assets/fonts/NotoSansSC-Regular.ttf',
      'https://fastly.jsdelivr.net/gh/UnsplashZ/llbot-plugin-subx@main/assets/fonts/NotoSansSC-Regular.ttf',
    ],
  },
  {
    file: 'NotoSansSC-Bold.ttf',
    weight: 700,
    sha256: '97239b0ee5e182b7c9382b163c921966c2b16a1c239b071f8a3806d0f046b332',
    urls: [
      'https://ghfast.top/https://raw.githubusercontent.com/UnsplashZ/llbot-plugin-subx/main/assets/fonts/NotoSansSC-Bold.ttf',
      'https://gh-proxy.org/https://raw.githubusercontent.com/UnsplashZ/llbot-plugin-subx/main/assets/fonts/NotoSansSC-Bold.ttf',
      'https://raw.githubusercontent.com/UnsplashZ/llbot-plugin-subx/main/assets/fonts/NotoSansSC-Bold.ttf',
      'https://cdn.jsdelivr.net/gh/UnsplashZ/llbot-plugin-subx@main/assets/fonts/NotoSansSC-Bold.ttf',
      'https://fastly.jsdelivr.net/gh/UnsplashZ/llbot-plugin-subx@main/assets/fonts/NotoSansSC-Bold.ttf',
    ],
  },
]

export const MISANS_FONT_SPECS: readonly BundledFontSpec[] = [
  {
    file: 'MiSans-Regular.ttf',
    weight: 400,
    urls: [
      'https://ghfast.top/https://raw.githubusercontent.com/yy4382/yfi.moe/main/app/blog-astro/src/assets/fonts/MiSans-Regular.ttf',
      'https://gh-proxy.org/https://raw.githubusercontent.com/yy4382/yfi.moe/main/app/blog-astro/src/assets/fonts/MiSans-Regular.ttf',
      'https://cdn.jsdelivr.net/gh/yy4382/yfi.moe@main/app/blog-astro/src/assets/fonts/MiSans-Regular.ttf',
      'https://fastly.jsdelivr.net/gh/yy4382/yfi.moe@main/app/blog-astro/src/assets/fonts/MiSans-Regular.ttf',
      'https://raw.githubusercontent.com/yy4382/yfi.moe/main/app/blog-astro/src/assets/fonts/MiSans-Regular.ttf',
    ],
  },
  {
    file: 'MiSans-Bold.ttf',
    weight: 700,
    urls: [
      'https://ghfast.top/https://raw.githubusercontent.com/yy4382/yfi.moe/main/app/blog-astro/src/assets/fonts/MiSans-Bold.ttf',
      'https://gh-proxy.org/https://raw.githubusercontent.com/yy4382/yfi.moe/main/app/blog-astro/src/assets/fonts/MiSans-Bold.ttf',
      'https://cdn.jsdelivr.net/gh/yy4382/yfi.moe@main/app/blog-astro/src/assets/fonts/MiSans-Bold.ttf',
      'https://fastly.jsdelivr.net/gh/yy4382/yfi.moe@main/app/blog-astro/src/assets/fonts/MiSans-Bold.ttf',
      'https://raw.githubusercontent.com/yy4382/yfi.moe/main/app/blog-astro/src/assets/fonts/MiSans-Bold.ttf',
    ],
  },
]

export const DEFAULT_SYSTEM_FONT_DIRS: readonly string[] = [
  '/usr/share/fonts',
  '/usr/local/share/fonts',
  '/app/fonts',
  '/System/Library/Fonts',
  '/Library/Fonts',
]

export interface FontLoaderOptions {
  http?: HttpClient
  storage?: StorageProvider
  cacheDir?: string
  specs?: readonly BundledFontSpec[]
  fallbackSpecs?: readonly BundledFontSpec[]
  systemFontDirs?: readonly string[]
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

export function isValidFontBytes(bytes: Buffer): boolean {
  if (bytes.length < 4 || bytes.length > FONT_MAX_BYTES) return false
  const tag = bytes.subarray(0, 4)
  // TrueType (00 01 00 00 / 'true'), OpenType CFF ('OTTO'), WOFF 1.0 ('wOFF')
  if (tag[0] === 0x00 && tag[1] === 0x01 && tag[2] === 0x00 && tag[3] === 0x00) return true
  const ascii = tag.toString('ascii')
  return ascii === 'OTTO' || ascii === 'true' || ascii === 'wOFF'
}

function verifyFontBytes(bytes: Buffer, expectedSha256?: string): boolean {
  if (bytes.length === 0) return false
  if (expectedSha256) return matchesSha256(bytes, expectedSha256)
  return isValidFontBytes(bytes)
}

async function readVerifiedFont(filePath: string, expectedSha256?: string): Promise<Buffer | null> {
  try {
    const bytes = await readFile(filePath)
    if (!verifyFontBytes(bytes, expectedSha256)) return null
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
        followRedirects: true,
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status} while downloading ${spec.file}`)
      }
      if (!verifyFontBytes(response.body, spec.sha256)) {
        throw new Error(spec.sha256 ? `Checksum mismatch for ${spec.file}` : `Invalid font payload for ${spec.file}`)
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

async function loadFontFamily(
  specs: readonly BundledFontSpec[],
  bundledDir: string,
  cacheDir: string,
  http?: HttpClient,
): Promise<Font[]> {
  return Promise.all(specs.map((spec) => loadOneFont(spec, bundledDir, cacheDir, http)))
}

const CJK_FONT_KEYWORDS = [
  'notosanscjk',
  'notosanssc',
  'misans',
  'sourcehansans',
  'wenquanyi',
  'wqy',
  'pingfang',
  'hiragino',
  'yahei',
  'msyh',
  'simhei',
  'droidsansfallback',
  'sarasa',
  'harmonyos',
  'alibaba',
  'opposans',
  'cjk',
]

const SANS_FONT_KEYWORDS = [
  'notosans',
  'dejavusans',
  'liberation',
  'roboto',
  'inter',
  'arial',
  'helvetica',
  'sans',
]

function normalizeFontName(filePath: string): string {
  return path.basename(filePath).toLowerCase().replace(/[\s_-]+/g, '')
}

function scoreSystemFont(filePath: string, wantBold: boolean): number {
  const name = normalizeFontName(filePath)
  let score = 0
  if (CJK_FONT_KEYWORDS.some((kw) => name.includes(kw))) score += 100
  else if (SANS_FONT_KEYWORDS.some((kw) => name.includes(kw))) score += 40

  const isBold = /bold|semibold|demibold|heavy|700/.test(name)
  const isItalic = /italic|oblique/.test(name)
  const isLightOrThin = /thin|extralight|ultralight|light|100|200|300/.test(name)
  const isRegular = /regular|normal|medium|book|400/.test(name)

  if (isItalic) score -= 30
  if (isLightOrThin) score -= 10
  if (wantBold) {
    if (isBold) score += 25
    else if (isRegular) score += 5
  } else {
    if (!isBold && isRegular) score += 25
    else if (!isBold) score += 15
    else score -= 10
  }
  return score
}

async function collectFontFiles(dir: string, depth: number, results: string[]): Promise<void> {
  if (depth > SYSTEM_FONT_MAX_DEPTH) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectFontFiles(fullPath, depth + 1, results)
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const ext = path.extname(entry.name).toLowerCase()
      if (ext === '.ttf' || ext === '.otf') {
        results.push(fullPath)
      }
    }
  }
}

async function readFirstValidSystemFont(candidates: string[]): Promise<Buffer | null> {
  for (const filePath of candidates) {
    try {
      const info = await stat(filePath)
      if (!info.isFile() || info.size < 4 || info.size > FONT_MAX_BYTES) continue
      const bytes = await readFile(filePath)
      if (isValidFontBytes(bytes)) return bytes
    } catch {
      continue
    }
  }
  return null
}

export async function loadSystemFonts(customDirs?: readonly string[]): Promise<Font[] | null> {
  const dirs: string[] = []
  if (!customDirs && process.env.SUBX_FONT_DIR) {
    dirs.push(process.env.SUBX_FONT_DIR)
  }
  dirs.push(...(customDirs ?? DEFAULT_SYSTEM_FONT_DIRS))

  const files: string[] = []
  for (const dir of dirs) {
    await collectFontFiles(dir, 0, files)
  }
  if (files.length === 0) return null

  const regularCandidates = [...files].sort((a, b) => scoreSystemFont(b, false) - scoreSystemFont(a, false))
  const boldCandidates = [...files].sort((a, b) => scoreSystemFont(b, true) - scoreSystemFont(a, true))

  const regular = await readFirstValidSystemFont(regularCandidates)
  if (!regular) return null
  const bold = (await readFirstValidSystemFont(boldCandidates)) ?? regular

  return [
    { name: 'NotoSansSC', data: regular, weight: 400, style: 'normal' as const },
    { name: 'NotoSansSC', data: bold, weight: 700, style: 'normal' as const },
  ]
}

export async function loadBundledFonts(options?: FontLoaderOptions): Promise<Font[]> {
  const bundledDir = resolveAssetsFontDir()
  const cacheDir = await resolveCacheDir(options)
  const specs = options?.specs ?? FONT_SPECS
  const fallbackSpecs = options?.fallbackSpecs ?? (options?.specs ? [] : MISANS_FONT_SPECS)
  const key = options?.specs || options?.fallbackSpecs || options?.systemFontDirs
    ? `custom:${cacheDir}:${specs.map((s) => `${s.file}:${s.sha256 ?? ''}`).join(',')}:${fallbackSpecs.map((s) => s.file).join(',')}:${(options?.systemFontDirs ?? []).join(',')}`
    : cacheDir

  let pending = fontsPromises.get(key)
  if (!pending) {
    pending = (async () => {
      let primaryError: unknown
      try {
        return await loadFontFamily(specs, bundledDir, cacheDir, options?.http)
      } catch (error) {
        primaryError = error
      }

      if (fallbackSpecs.length > 0) {
        try {
          return await loadFontFamily(fallbackSpecs, bundledDir, cacheDir, options?.http)
        } catch {
          // Fall through to system font discovery
        }
      }

      const systemFonts = await loadSystemFonts(options?.systemFontDirs)
      if (systemFonts) return systemFonts

      throw primaryError
    })().catch((error) => {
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
