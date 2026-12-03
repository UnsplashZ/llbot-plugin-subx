import { PNG } from 'pngjs'
import type { CardData, CardType, HttpClient } from '../../src/types.js'
import type { RendererOptions } from '../../src/core/renderer/theme.js'

export const options: RendererOptions = { nightMode: 'off', nightStart: '20:00', nightEnd: '07:00', showId: true, gradientColor1: '#D8C7F1', gradientColor2: '#BFE6E2' }
export const offlineHttp: HttpClient = {
  async request(url) { throw new Error(`Unexpected HTTP request: ${url}`) },
  async json(url) { throw new Error(`Unexpected JSON request: ${url}`) },
  async text(url) { throw new Error(`Unexpected text request: ${url}`) },
}

// Flat foreground colors let the smoke test locate artwork in the decoded card.
export const foreground = [33, 97, 104] as const

// Encoded with libwebp WASM; the expected pixels also verify alpha and channel order.
export const webpFixtures = [
  {
    name: 'VP8L lossless',
    base64: 'UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAAAfQksZ3qv+BiOh/AAA=',
    rgba: [241, 37, 83, 255],
  },
  {
    name: 'VP8 lossy',
    base64: 'UklGRkAAAABXRUJQVlA4IDQAAADwAQCdASoCAAIAAAAAJaACdLoB+AAETAAA/v1Xs//PzO7cX9Vv/+awf+awf+awf/5pwAAA',
    rgba: [241, 38, 83, 255],
  },
  {
    name: 'VP8X with alpha',
    base64: 'UklGRmAAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAAgICAgABWUDggNAAAAPABAJ0BKgIAAgAAAAAloAJ0ugH4AARMAAD+/Vez/8/M7txf1W//5rB/5rB/5rB//mnAAAA=',
    rgba: [241, 38, 83, 128],
  },
].map(fixture => ({
  ...fixture,
  width: 2,
  height: 2,
  url: `data:image/webp;base64,${fixture.base64}`,
}))

function landscape(width: number, height: number, variant = 0) {
  const png = new PNG({ width, height })
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = x / width, v = y / height
      const far = 0.48 + 0.12 * Math.cos(u * 10 + variant)
      const near = 0.72 + 0.10 * Math.sin(u * 8 + variant)
      const sun = Math.hypot(x - width * 0.72, y - height * 0.28) < Math.min(width, height) * 0.105
      const rgb = v > near ? foreground : v > far ? [90, 148, 146] : sun ? [255, 228, 160] : [232 - 40 * v, 190 + variant * 6, 177 + 26 * v]
      png.data.set([...rgb, 255], (y * width + x) * 4)
    }
  }
  return { width, height, url: `data:image/png;base64,${PNG.sync.write(png).toString('base64')}` }
}
const wide = landscape(384, 216), tall = landscape(160, 256, 2), square = landscape(128, 128, 4)
const frame = new PNG({ width: 160, height: 160 })
for (let row = 0; row < frame.height; row++) {
  for (let column = 0; column < frame.width; column++) {
    const distance = Math.hypot(column - 79.5, row - 79.5)
    if (distance >= 52 && distance <= 76) frame.data.set(distance >= 56 && distance <= 72 ? [91, 164, 182, 255] : [222, 239, 238, 255], (row * frame.width + column) * 4)
  }
}
const pendant = `data:image/png;base64,${PNG.sync.write(frame).toString('base64')}`
const author = { name: '林间观察员', avatar: square.url, verified: true, verifyType: 0 as const, level: 6, label: '自然摄影师' }
const items = [{ id: '1001', title: '晨光抵达山脊', description: '关注山野影像更新' }, { id: '1002', title: '海岸线手记', description: '潮间带的四季记录' }]
function fixture(type: CardType, title: string, data: Partial<CardData> = {}): CardData {
  return { type, id: `${type}-123`, title, url: `https://example.test/${type}/123`, ...data }
}
const stats = [{ label: '播放', value: 128430 }, { label: '点赞', value: 3296 }, { label: '收藏', value: 782 }]
export const primaryCards = [
  fixture('video', '在山脊上等第一束光', { cover: wide, author, stats, description: '凌晨五点，云海从谷底升起。', duration: 318, publishedAt: 1750000000 }),
  fixture('bangumi', '山海之间 · 雾中的来信', { cover: tall, description: '一个关于山间邮局的夏日故事。', items, stats: [{ label: '追番', value: 42810 }] }),
  fixture('dynamic', '', { description: '#原神# #妮露#\n#生日快乐# 今天的山路开满了花。', author, images: [wide, square, tall], original: fixture('opus', '溪谷的清晨', { author: { name: '山野记录', avatar: square.url, verifyType: 1 }, description: '鸟鸣穿过薄雾。', images: [wide] }), stats: [{ label: '转发', value: 34 }, { label: '评论', value: 128 }, { label: '点赞', value: 960 }] }),
  fixture('article', '从山顶到海岸的光线笔记', { cover: wide, author, description: '记录一天里光线的方向，以及颜色随海拔变化的瞬间。' }),
  fixture('live', '一起看山谷日落', { liveStatus: 1, cover: wide, author, stats: [{ label: '人气', value: 87654 }] }),
  fixture('user', author.name, { author: { ...author, vipLabel: '年度大会员' }, description: '拍山，也拍海。', stats: [{ label: '粉丝', value: 34000 }, { label: '关注', value: 37 }, { label: '获赞', value: 87500 }] }),
  fixture('douyin', '三十秒看见云海', { author, media: [{ type: 'video', url: 'https://example.test/movie.mp4', poster: tall.url }], duration: 30, stats }),
  fixture('xiaohongshu', '周末徒步路线手记', { cover: tall, author, description: '沿旧驿道上山，看一场完整的日出。', stats: [{ label: '收藏', value: 1280 }] }),
  fixture('subscriptionList', '本群订阅', { url: '', items }),
]
const tails = { favorite_list: '我的山野收藏', audio: '雨落山窗', audio_list: '山林声音选集', topic: '山中日常', channel_series: '沿海旅行合集', article_list: '步道文集', note: '日出观测笔记', cheese_video: '自然摄影课堂' } as const
export const longTailCards = Object.entries(tails).map(([type, title]) => fixture(type as keyof typeof tails, title, { author, cover: wide, description: '本期记录沿途的光影变化。', items, stats }))

export const visualCases = [
  { name: 'dynamic-single-portrait', card: fixture('dynamic', '', { author, description: '#生日快乐#\n单图完整展示', images: [tall] }) },
  { name: 'dynamic-long', card: fixture('dynamic', '', { author, images: [landscape(180, 540)], description: '长图预览' }) },
  ...[2, 4, 9].map(count => ({ name: `dynamic-grid-${count}`, card: fixture('dynamic', '', { author,
    description: `${count} 张图片`, images: Array.from({ length: count }, (_, index) => landscape(120, 180, index)) }) })),
  { name: 'external-album', card: fixture('xhs_note', '山间笔记', { author, description: '沿着山路慢慢走。',
    images: Array.from({ length: 7 }, (_, index) => landscape(120, 180, index)) }) },
  { name: 'framed-author', card: fixture('dynamic', '', { author: { ...author, pendant, decorationCard: wide.url, fanNumber: '00123', fanColor: '#CC6633' }, description: '头像框与装扮卡' }) },
  { name: 'framed-profile', card: fixture('user', author.name, { author: { ...author, pendant, vipLabel: '年度大会员' }, description: '个人主页头像框' }) },
  { name: 'rainbow-level', card: fixture('dynamic', '', { author: { ...author, level: 7 }, description: '第一段\n\n第二段', stats: [{ label: '点赞', value: 123 }] }) },
]
