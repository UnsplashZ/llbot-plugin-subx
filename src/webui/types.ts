import type { BotInfo, PluginConfigState } from '@luckylillia-dev/plugin-sdk/webui'

export const labelTypes = ['video', 'dynamic', 'live', 'article', 'bangumi', 'user', 'douyin', 'xiaohongshu'] as const
export const resolutions = ['360p', '480p', '720p', '1080p', '1080p+'] as const

export interface GroupScope {
  enabledGroups: string[]
  disabledGroups: string[]
}

export interface Settings extends GroupScope {
  cacheDuration: number
  linkResolver: { probeUnknownUrls: boolean; probeMode: 'smart' | 'whitelist' | 'all'; timeoutMs: number; ignoredDomains: string[] }
  platforms: { bilibili: boolean; douyin: boolean; xiaohongshu: boolean; xiaohongshuCookie: string | null }
  bilibili: { cookie: string | null; refreshToken: string | null }
  rendering: {
    nightMode: 'off' | 'on' | 'timed'; nightStart: string; nightEnd: string; showId: boolean; showTypeBadge: boolean
    gradientColor1: string; gradientColor2: string
  }
  download: {
    enabled: boolean; resolution: typeof resolutions[number]; maxDurationSeconds: number; maxFileSizeMb: number
    douyinEnabled: boolean; xiaohongshuEnabled: boolean; subscriptionVideoEnabled: boolean; autoDeleteSeconds: number
  }
  subscription: { enabled: boolean; checkIntervalSeconds: number; adminUsers: string[] }
}

export interface SettingsProps {
  config: PluginConfigState<Settings> & { value: Settings }
  applied: Settings
}

export interface GroupConfig {
  cacheDuration?: number
  platforms?: Partial<Pick<Settings['platforms'], 'douyin' | 'xiaohongshu'>>
  rendering?: Partial<Omit<Settings['rendering'], 'gradientColor1' | 'gradientColor2'>> & { labelConfig?: Record<string, boolean> }
  download?: Partial<Omit<Settings['download'], 'maxFileSizeMb' | 'autoDeleteSeconds'>>
  blacklistedUsers?: string[]
}

export interface GroupSummary {
  id: string
  name?: string
  avatar?: string
  enabled: boolean
  hasOverride: boolean
  subscriptionCount: number
}

export interface GroupDetails { override: GroupConfig | null; revision: number }
export type BotSummary = BotInfo
export interface GroupMember { id: string; name?: string; nick?: string }
export interface MemberTarget { botId: string; groupId: string }

export interface DownloadStats { fileCount: number; totalBytes: number; activeTasks: number }
export interface Account {
  loggedIn: boolean
  uid?: string
  name?: string
  error?: boolean
  source: 'qr' | 'config' | 'none'
}

export type SubscriptionKind = 'user' | 'bangumi'
export interface Subscription {
  botId: string
  channelId: string
  kind: SubscriptionKind
  id: string
  label: string
  pendingCount: number
  pendingVideoCount: number
  pausedReason: string | null
}

export interface LoginQr { key: string; qrDataUrl: string }
export type QrStatus = 'pending' | 'scanned' | 'success' | 'expired'
export type CleanResult = { cleaned: true; deletedFiles: number; freedBytes: number } | { cleaned: false; reason: 'busy' }
