export type LinkType = 'video' | 'bangumi' | 'dynamic' | 'article' | 'live' | 'opus' | 'ep' | 'media' | 'user'
  | 'favorite_list' | 'audio' | 'audio_list' | 'topic' | 'channel_series' | 'article_list' | 'note' | 'cheese_video'
  | 'douyin_video' | 'douyin_note' | 'douyin_short' | 'xhs_note' | 'xhs_short' | 'short' | 'unknown'

export interface LinkDescriptor {
  type: LinkType
  id: string
  url: string
  key: string
  meta: Record<string, string>
}

export type CardType = Exclude<LinkType, 'short' | 'unknown' | 'douyin_short' | 'xhs_short'>
  | 'interactive_video' | 'douyin' | 'douyin_live_photo' | 'xiaohongshu' | 'xhs_video'
  | 'subscriptionList' | 'help' | 'generic'

export interface CardImage { url: string; width?: number; height?: number }

export interface CardRichNode {
  type: 'text' | 'emoji' | 'topic' | 'at' | 'link' | 'bv' | 'vote' | 'lottery' | 'goods'
  text: string
  url?: string
  emojiUrl?: string
}

export interface CardVoteOption {
  desc: string
  count?: number
  image?: string
}

export interface CardVote {
  voteId?: string
  title?: string
  desc?: string
  joinNum?: number
  choiceCnt?: number
  options: CardVoteOption[]
}

export interface CardEmbeddedResource {
  kind: 'video' | 'bangumi' | 'live' | 'article' | 'common' | 'link_card' | 'generic'
  title: string
  subtitle?: string
  desc?: string
  cover?: string
  url?: string
  badge?: string
  stats?: { label: string; value: number | string }[]
}

export interface CardVideoPage {
  page: number
  cid: number
  part: string
  duration?: number
}

export interface CardListSection {
  title: string
  count: number
  items: {
    id: string
    title: string
    description?: string
    avatar?: string
    verifyType?: 0 | 1
    badge?: string
  }[]
}

export interface CardAuthor {
  uid?: string
  name: string
  avatar?: string
  verified?: boolean
  label?: string
  verifyType?: 0 | 1
  level?: number
  pendant?: string
  decorationCard?: string
  fanNumber?: string
  fanColor?: string
  vipLabel?: string
  medalName?: string
  medalLevel?: number
  nameplate?: string
  cardFocusColor?: string
}

export interface CardData {
  type: CardType
  id: string
  url: string
  canonicalUrl?: string
  title: string
  subtitle?: string
  description?: string
  richText?: CardRichNode[]
  titleRichText?: CardRichNode[]
  author?: CardAuthor
  cover?: CardImage
  images?: CardImage[]
  stats?: { label: string; value: number | string }[]
  publishedAt?: number
  duration?: number
  badge?: string
  original?: CardData
  isArticleOrig?: boolean
  vote?: CardVote
  embeddedCards?: CardEmbeddedResource[]
  latestDynamic?: CardData
  pages?: CardVideoPage[]
  isInteractive?: boolean
  isCharging?: boolean
  roomId?: string
  livePhotoCount?: number
  items?: { id: string; title: string; description?: string }[]
  sections?: CardListSection[]
  media?: { type: 'video' | 'image' | 'live_photo'; url: string; poster?: string }[]
  seasonId?: string
  liveStatus?: number
  statusText?: string
}

export interface HttpOptions {
  method?: 'GET' | 'HEAD' | 'POST'
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
  timeoutMs?: number
  maxBytes?: number
  allowedHosts?: string[]
  followRedirects?: boolean
}

export interface HttpResult {
  url: string
  status: number
  headers: Headers
  body: Buffer
}

export interface HttpClient {
  request(url: string, options?: HttpOptions): Promise<HttpResult>
  json<T>(url: string, options?: HttpOptions): Promise<T>
  text(url: string, options?: HttpOptions): Promise<string>
}

export interface StorageProvider { dir(): Promise<string> }
export interface Log { info(message: string, ...args: unknown[]): void; warn(message: string, ...args: unknown[]): void }

export interface SubscriptionEvent {
  key: string
  cursor: string
  card: CardData
  kind?: 'video' | 'dynamic' | 'article' | 'live' | 'ep'
  videoBvid?: string
  videoDuration?: number
}
export interface SubscriptionFeed {
  events: SubscriptionEvent[]
  cursors: Record<string, string>
}
