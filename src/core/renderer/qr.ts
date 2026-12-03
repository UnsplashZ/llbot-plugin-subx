import qrcodeFactory from 'qrcode-generator'
import { renderSvgToPng } from './wasm.js'

qrcodeFactory.stringToBytes = value => Array.from(Buffer.from(value, 'utf8'))

export interface QrMatrix {
  size: number
  modules: boolean[][]
}

export function createQrMatrix(content: string): QrMatrix {
  const qr = qrcodeFactory(0, 'M')
  qr.addData(content)
  qr.make()
  const size = qr.getModuleCount()
  const modules: boolean[][] = []
  for (let row = 0; row < size; row++) {
    const line: boolean[] = []
    for (let col = 0; col < size; col++) {
      line.push(qr.isDark(row, col))
    }
    modules.push(line)
  }
  return { size, modules }
}

export function buildQrSvg(
  content: string | QrMatrix,
  options: { pixelSize?: number; darkColor?: string; lightColor?: string; margin?: number } = {},
): string {
  const pixelSize = options.pixelSize ?? 320
  const darkColor = options.darkColor ?? '#111827'
  const lightColor = options.lightColor ?? '#FFFFFF'
  const margin = options.margin ?? 4

  const { size, modules } = typeof content === 'string' ? createQrMatrix(content) : content
  const viewSize = size + margin * 2
  const rects: string[] = []
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (modules[row][col]) {
        rects.push(`<rect x="${col + margin}" y="${row + margin}" width="1" height="1" />`)
      }
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">`,
    `<rect width="${viewSize}" height="${viewSize}" fill="${lightColor}" />`,
    `<g fill="${darkColor}">${rects.join('')}</g>`,
    '</svg>',
  ].join('')
}

export async function renderQr(url: string): Promise<Buffer> {
  const normalized = String(url ?? '').trim()
  if (!normalized) {
    throw new Error('renderQr requires a non-empty URL')
  }
  const svg = buildQrSvg(normalized, { pixelSize: 360, margin: 4 })
  return renderSvgToPng(svg, 360)
}
