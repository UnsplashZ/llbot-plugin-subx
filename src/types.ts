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
  | 'douyin' | 'xiaohongshu' | 'subscriptionList' | 'generic'

export interface CardImage { url: string; width?: number; height?: number }
export interface CardData {
  type: CardType
  id: string
  url: string
  title: string
  description?: string
  author?: {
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
  }
  cover?: CardImage
  images?: CardImage[]
  stats?: { label: string; value: number | string }[]
  publishedAt?: number
  duration?: number
  badge?: string
  original?: CardData
  items?: { id: string; title: string; description?: string }[]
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

export interface SubscriptionEvent { key: string; cursor: string; card: CardData }
export interface SubscriptionFeed {
  events: SubscriptionEvent[]
  cursors: Record<string, string>
}
