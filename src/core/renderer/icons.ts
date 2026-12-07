import type { CardRichNode, CardType } from '../../types.js'

export const MATERIAL_PATHS = {
  view: 'M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z',
  like: 'M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-1.91l-.01-.01L23 10z',
  comment: 'M21.99 4c0-1.1-.89-2-1.99-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14l4 4-.01-18zM18 14H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z',
  feed: 'M8 8H6v12c0 1.1.9 2 2 2h12v-2H8V8zm12-6H4c-1.1 0-2 .9-2 2v12h2V4h16V2zm2 4H12c-1.1 0-2 .9-2 2v8c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 10H12v-6h10v6z',
  fire: 'M13.5.67s.74 2.65.74 4.8c0 2.06-1.35 3.73-3.41 3.73-2.07 0-3.63-1.67-3.63-3.73l.03-.36C5.21 7.51 4 10.62 4 14c0 4.42 3.58 8 8 8s8-3.58 8-8C20 8.61 17.41 3.8 13.5.67zM11.71 19c-1.78 0-3.22-1.4-3.22-3.14 0-1.62 1.05-2.76 2.81-3.12 1.77-.36 3.6-1.21 4.62-2.58.39 1.29.59 2.65.59 4.04 0 2.65-2.15 4.8-4.8 4.8z',
  star: 'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
  heart: 'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z',
  share: 'M18 16.1c-.8 0-1.4.3-1.9.8l-7.1-4.2c.1-.2.1-.5.1-.7s0-.5-.1-.7L16.1 7.1c.5.5 1.1.8 1.9.8 1.7 0 3-1.3 3-3s-1.3-3-3-3-3 1.3-3 3c0 .2 0 .5.1.7L8 9.8C7.5 9.3 6.8 9 6 9c-1.7 0-3 1.3-3 3s1.3 3 3 3c.8 0 1.5-.3 1.9-.8l7.1 4.2c-.1.2-.1.4-.1.6 0 1.6 1.3 2.9 2.9 2.9s2.9-1.3 2.9-2.9-1.3-2.9-2.9-2.9z',
  play: 'M8 5v14l11-7z',
  movie: 'M18 4l2 4h-3l-2-4h-3l2 4h-3L9 4H6l2 4H5L3 4H2v16h20V4h-4zM4 10h16v8H4z',
  person: 'M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
  document: 'M6 2h9l5 5v15H4V2h2zm8 2v5h4l-4-5zM7 12v2h10v-2H7zm0 4v2h10v-2H7z',
  music: 'M12 3v12.55A4 4 0 1 0 14 19V7h6V3h-8z',
  live: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM5.64 5.64l1.42 1.42a7 7 0 0 0 0 9.88l-1.42 1.42a9 9 0 0 1 0-12.72zm12.72 0a9 9 0 0 1 0 12.72l-1.42-1.42a7 7 0 0 0 0-9.88l1.42-1.42zM2.81 2.81l1.42 1.42a11 11 0 0 0 0 15.54l-1.42 1.42a13 13 0 0 1 0-18.38zm18.38 0a13 13 0 0 1 0 18.38l-1.42-1.42a11 11 0 0 0 0-15.54l1.42-1.42z',
  topic: 'M9 2h2L9 22H7L9 2zm6 0h2l-2 20h-2l2-20zM3 8h18v2H3V8zm-1 6h18v2H2v-2z',
  link: 'M3.9 12a3.1 3.1 0 0 1 3.1-3.1h4V7H7a5 5 0 0 0 0 10h4v-1.9H7A3.1 3.1 0 0 1 3.9 12zM8 11h8v2H8zm9-4h-4v1.9h4a3.1 3.1 0 1 1 0 6.2h-4V17h4a5 5 0 0 0 0-10z',
  vote: 'M3 7h2v2H3zm4 0h14v2H7zm-4 4h2v2H3zm4 0h14v2H7zm-4 4h2v2H3zm4 0h14v2H7z',
  lottery: 'M20 6h-3.2A3 3 0 0 0 12 2.8 3 3 0 0 0 7.2 6H4a2 2 0 0 0-2 2v4h2v9h16v-9h2V8a2 2 0 0 0-2-2zM9 4a1 1 0 0 1 2 0v2H9a1 1 0 0 1 0-2zm5 0a1 1 0 1 1 1 2h-2V4zm-3 15H6v-7h5zm0-9H4V8h7zm7 9h-5v-7h5zm2-9h-7V8h7z',
  goods: 'M7 6V5a5 5 0 0 1 10 0v1h4l1 16H2L3 6zm2 0h6V5a3 3 0 0 0-6 0zm-4 2-.75 12h15.5L19 8h-2v3h-2V8H9v3H7V8z',
} as const

export type IconName = keyof typeof MATERIAL_PATHS

export const RICH_TEXT_ICONS: Partial<Record<CardRichNode['type'], IconName>> = {
  link: 'link', bv: 'play', vote: 'vote', lottery: 'lottery', goods: 'goods',
}

const TYPE_ICONS: Partial<Record<CardType, IconName>> = {
  video: 'play', interactive_video: 'play', xhs_video: 'play', live: 'live', bangumi: 'movie', ep: 'movie',
  media: 'movie', dynamic: 'feed', opus: 'feed',
  user: 'person', favorite_list: 'star', audio: 'music', audio_list: 'music', topic: 'topic',
  douyin: 'music', douyin_video: 'music', douyin_note: 'music', douyin_live_photo: 'live',
}

export function svgDataUri(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
}

export function iconUri(name: IconName, color: string): string {
  return svgDataUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="${color}" d="${MATERIAL_PATHS[name]}"/></svg>`)
}

export function typeIconUri(type: CardType): string {
  return iconUri(TYPE_ICONS[type] ?? 'document', '#FFFFFF')
}

const verifyPath = 'M474.112 763.950545a33.28 33.28 0 0 1-14.056727 4.049455 21.038545 21.038545 0 0 1-21.317818-20.805818 19.549091 19.549091 0 0 1 1.210181-5.864727l40.494546-187.438546-167.656727 0.325818a21.224727 21.224727 0 0 1-21.876364-20.805818 20.433455 20.433455 0 0 1 9.495273-16.849454l250.181818-255.767273c4.608-2.792727 9.541818-4.747636 14.661818-4.794182a21.131636 21.131636 0 0 1 21.364364 20.852364 19.968 19.968 0 0 1-2.792728 9.774545l-40.215272 184.32h167.842909a21.178182 21.178182 0 0 1 21.643636 20.852364 20.293818 20.293818 0 0 1-9.495273 16.942545l-249.483636 255.208727z'

export function verifyIconUri(type: 0 | 1): string {
  return svgDataUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><circle cx="512" cy="512" r="512" fill="#FFFFFF"/><circle cx="512" cy="512" r="418.909091" fill="${type === 0 ? '#FFC62E' : '#4AC7FF'}"/><path d="${verifyPath}" fill="#FFFFFF"/></svg>`)
}
