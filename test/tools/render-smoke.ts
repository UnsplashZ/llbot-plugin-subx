import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PNG } from 'pngjs'
import type { CardData } from '../../src/types.js'
import { CardRenderer } from '../../src/core/renderer/index.js'
import { foreground, longTailCards, offlineHttp, options, primaryCards, visualCases } from '../fixtures/renderer.js'
import { cardPictureUrls } from '../../src/core/renderer/images.js'

const output = process.env.SUBX_RENDER_OUTPUT_DIR
  ? pathToFileURL(resolve(process.env.SUBX_RENDER_OUTPUT_DIR) + sep)
  : new URL('../output/', import.meta.url)
await mkdir(output, { recursive: true })
const unexpectedRequests: string[] = []
const http = { ...offlineHttp, request: async (url: string) => { unexpectedRequests.push(url); return offlineHttp.request(url) } }
const renderers = {
  light: new CardRenderer(http, options),
  night: new CardRenderer(http, { ...options, nightMode: 'on' }),
}
const hiddenBadgeRenderers = {
  light: new CardRenderer(http, { ...options, labelConfig: { help: false } }),
  night: new CardRenderer(http, { ...options, nightMode: 'on', labelConfig: { help: false } }),
}
const [video, season, dynamic, article, live, user, douyin, xhs, subscriptions] = primaryCards
const [wide, square, tall] = dynamic.images!
const longPhoto = { ...tall, width: 100, height: 210, url: tall.url.replace(',', ', ') }
const fifthPhoto = { ...wide, url: wide.url.replace(',', ', ') }
const emoji = { type: 'emoji', text: '[山野]', emojiUrl: square.url } as const
const richText: NonNullable<CardData['richText']> = [
  { type: 'text', text: '新路线已经踏勘完毕 ' }, emoji, { type: 'topic', text: '#山野记录#' },
  { type: 'text', text: ' ' }, { type: 'at', text: '@林间观察员' }, { type: 'text', text: '\n相关内容 ' },
  { type: 'link', text: '行程指引' }, { type: 'text', text: ' · ' }, { type: 'bv', text: '路线视频' }, { type: 'text', text: ' · ' },
  { type: 'vote', text: '结果投票' }, { type: 'text', text: ' · ' }, { type: 'lottery', text: '抽奖' },
  { type: 'text', text: ' · ' }, { type: 'goods', text: '摄影指南' },
  { type: 'text', text: ' ' }, { type: 'emoji', text: '[表情缺失]', emojiUrl: 'data:image/png;base64,AAAA' },
]
const vote: NonNullable<CardData['vote']> = { title: '下期拍摄地点', desc: '选出最想看的路线。', joinNum: 223, choiceCnt: 2,
  options: [{ desc: '北坡 · 日出观景台', count: 142, image: square.url }, { desc: '西侧 · 潮间栈道', count: 113 }, { desc: '山谷 · 林间邮局', count: 45 }] }
const embeddedCards: NonNullable<CardData['embeddedCards']> = [
  { kind: 'video', title: video.title, subtitle: '自然影像', desc: video.description, badge: '视频', cover: wide.url, stats: video.stats },
  { kind: 'bangumi', title: season.title, subtitle: '每周五更新', cover: tall.url, stats: season.stats },
  { kind: 'live', title: live.title, subtitle: '生活 · 户外', cover: wide.url, stats: live.stats },
  { kind: 'article', title: article.title, desc: article.description, cover: wide.url },
  { kind: 'common', title: '林中活动', badge: '活动', subtitle: '秋季摄影征集', desc: '征集自然摄影作品。' },
  { kind: 'link_card', title: '出发前的准备', subtitle: '行程指引', cover: square.url, desc: '在山脚集合，记得带上饮水。' },
]
const articlePreview: CardData = { ...article, author: { ...article.author!, nameplate: square.url, decorationCard: wide.url, fanNumber: '02418' },
  images: [wide, square, tall], description: '沿着山路，走到可以看见大海的地方。'.repeat(13), stats: [{ label: '阅读', value: 12430 }] }
const opus: CardData = { ...dynamic, type: 'opus', title: '下一次出发', titleRichText: [{ type: 'text', text: '下一次出发 ' }, emoji],
  description: undefined, richText, images: [wide, tall], vote, embeddedCards, author: { ...dynamic.author!, fanColor: '#B84E72' },
  original: { ...articlePreview, isArticleOrig: true, vote: { title: '下次拍摄时间', options: [{ desc: '清晨', count: 9 }], joinNum: 9 },
    embeddedCards: embeddedCards.slice(-1), richText: [{ type: 'topic', text: '#摄影笔记#' }, { type: 'text', text: ` ${articlePreview.description}` }] } }
const sections: NonNullable<CardData['sections']> = [
  { title: 'UP 主', count: 14, items: Array.from({ length: 14 }, (_, i) => ({ id: `${10010 + i}`, title: `山野观察员 ${i + 1}`,
    avatar: square.url, description: i === 0 ? 'UID 10010 · 1 条待重试' : undefined,
    verifyType: i % 3 === 0 ? 0 : i % 3 === 1 ? 1 : undefined })) },
  { title: '番剧', count: 2, items: [{ id: 'md123', title: '山海之间', avatar: tall.url, badge: '连载中' }, { id: 'md456', title: '森林邮局', badge: '已完结' }] },
]
const pages = [{ page: 1, cid: 123, part: '山脊' }, { page: 2, cid: 124, part: '海岸' }]
const parityCases: { name: string; card: CardData; hideTypeBadge?: boolean }[] = [
  { name: 'opus-rich-vote-resources', card: opus },
  { name: 'article-excerpt', card: articlePreview },
  { name: 'user-latest-gallery', card: { ...user, author: { ...user.author!, medalName: '山野', medalLevel: 12 },
    stats: [...user.stats!, { label: '播放', value: 439941 }], latestDynamic: { ...dynamic, images: [wide, square, tall], richText, vote, embeddedCards: embeddedCards.slice(-1) } } },
  { name: 'user-latest-video', card: { ...user, latestDynamic: { ...dynamic, images: undefined, embeddedCards: embeddedCards.slice(0, 1), vote } } },
  { name: 'live-watched-area', card: { ...live, roomId: '225561', stats: [{ label: '看过', value: 85320 }, { label: '分区', value: '生活 · 户外' }] } },
  { name: 'interactive-multipart', card: { ...video, type: 'interactive_video', isInteractive: true, isCharging: true, pages } },
  { name: 'charging-multipart', card: { ...video, isCharging: true, pages } },
  ...(['bangumi', 'ep', 'media'] as const).map(type => ({ name: `${type}-season-info`, card: { ...season, type, subtitle: '中国大陆 / 奇幻',
    statusText: '每周五 20:00 更新', stats: [{ label: '评分', value: 9.7 }, ...season.stats!] } })),
  { name: 'douyin-live-photo', card: { ...douyin, type: 'douyin_live_photo', livePhotoCount: 5, images: [wide, square, tall, longPhoto, fifthPhoto],
    media: [{ type: 'live_photo', url: 'https://example.test/live.mp4', poster: wide.url }] } },
  { name: 'xhs-video', card: { ...xhs, type: 'xhs_video', cover: tall, titleRichText: [{ type: 'topic', text: '#周末徒步#' }, emoji] } },
  { name: 'subscription-sections', card: { ...subscriptions, sections } },
  { name: 'help-groups', hideTypeBadge: true, card: { type: 'help', title: 'SubX 使用帮助', id: 'help', url: '', sections: [
    { title: '链接解析', count: 1, items: [{ id: 'preview', title: '发送链接', description: '支持哔哩哔哩、抖音与小红书。' }] },
    { title: '订阅管理', count: 2, items: [{ id: 'subscribe', title: '/订阅 UID', description: '接收 UP 主的动态更新。' },
      { id: 'list', title: '/订阅列表', description: '查看本群当前订阅。' }] },
  ] } },
]
const baseCases = [...primaryCards.map(card => ({ card, name: card.type })), ...longTailCards.map(card => ({
  card: { ...card, subtitle: '内容精选' }, name: card.type,
})), ...visualCases]
const cases = [...baseCases.map(test => ({ ...test, hideTypeBadge: false })), ...parityCases]
  .flatMap(test => (['light', 'night'] as const).map(theme => ({ ...test, theme })))
const manifest = []
const thumbnails: PNG[] = []
function checkContent(png: PNG, card: CardData, night: boolean) {
  assert.equal(png.width, 1100)
  assert.ok(png.height > 180 && png.height < 6000, `${card.type}: unexpected height ${png.height}`)
  assert.equal(png.data.length, png.width * png.height * 4)
  const luminance = (x: number, y: number) => {
    const i = 4 * (y * png.width + x)
    return (png.data[i] + png.data[i + 1] + png.data[i + 2]) / 3
  }
  const surface = luminance(700, 45)
  assert.ok(night ? surface < 70 : surface > 200, `${card.type}: surface color`)
  const artworkColors = new Set([foreground.join(',')])
  for (const url of cardPictureUrls(card)) {
    const source = PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'))
    for (let offset = 0; offset < source.data.length; offset += 4) {
      artworkColors.add(source.data.subarray(offset, offset + 3).join(','))
    }
  }
  let art = 0, ink = 0
  for (let y = 140; y < png.height - 40; y += 2) {
    for (let x = 52; x < png.width - 52; x += 2) {
      const i = (y * png.width + x) * 4
      if (artworkColors.has(png.data.subarray(i, i + 3).join(','))) art++
      if (night ? luminance(x, y) > 190 : luminance(x, y) < 85) ink++
    }
  }
  assert.ok(ink > 150, `${card.type}: missing body content`)
  if (card.cover || card.images || card.media) assert.ok(art > 1000, `${card.type}: missing fixture artwork`)
}
function thumbnail(png: PNG) {
  const thumb = new PNG({ width: 275, height: Math.ceil(png.height / 4) })
  for (let y = 0; y < thumb.height; y++) {
    for (let x = 0; x < thumb.width; x++) {
      const sums = [0, 0, 0, 0]
      const rows = Math.min(4, png.height - 4 * y)
      for (let dy = 0; dy < rows; dy++) {
        for (let dx = 0; dx < 4; dx++) {
          const start = 4 * ((4 * y + dy) * png.width + 4 * x + dx)
          for (let channel = 0; channel < 4; channel++) sums[channel] += png.data[start + channel]
        }
      }
      thumb.data.set(sums.map(sum => Math.round(sum / (4 * rows))), 4 * (y * thumb.width + x))
    }
  }
  return thumb
}
for (const { card, name, theme, hideTypeBadge } of cases) {
  const buffer = await (hideTypeBadge ? hiddenBadgeRenderers : renderers)[theme].render(card)
  const png = PNG.sync.read(buffer, { checkCRC: true })
  checkContent(png, card, theme === 'night')
  const file = `${name}-${theme}.png`
  await writeFile(new URL(file, output), buffer)
  manifest.push({ file, type: card.type, theme, width: png.width, height: png.height, bytes: buffer.length })
  thumbnails.push(thumbnail(png))
}
assert.deepEqual(unexpectedRequests, [])
const columns = 4, gap = 10
const heights = thumbnails.filter((_, i) => i % columns === 0).map((_, row) => Math.max(...thumbnails.slice(row * columns, row * columns + columns).map(p => p.height)))
const sheet = new PNG({ width: columns * (275 + gap) + gap, height: heights.reduce((h, row) => h + row + gap, gap) })
sheet.data.fill(255)
let y = gap
for (const [row, h] of heights.entries()) {
  thumbnails.slice(row * columns, (row + 1) * columns).forEach((p, col) => PNG.bitblt(p, sheet, 0, 0, p.width, p.height, gap + col * (275 + gap), y))
  y += h + gap
}
await writeFile(new URL('contact-sheet.png', output), PNG.sync.write(sheet))
await writeFile(new URL('render-manifest.json', output), JSON.stringify({ cards: manifest, contactSheet: 'contact-sheet.png' }, null, 2) + '\n')
console.log(`Verified ${manifest.length} cards in ${fileURLToPath(output)}`)
