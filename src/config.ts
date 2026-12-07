import { Schema } from '@luckylillia-dev/plugin-sdk'
import type { VideoResolution } from './core/media/index.js'

export const downloadResolutions = ['360p', '480p', '720p', '1080p', '1080p+'] as const
export const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/

export interface Config {
  enabledGroups: string[]
  disabledGroups: string[]
  cacheDuration: number
  linkResolver: { probeUnknownUrls: boolean; probeMode: 'smart' | 'whitelist' | 'all'; timeoutMs: number; ignoredDomains: string[] }
  platforms: { bilibili: boolean; douyin: boolean; xiaohongshu: boolean; xiaohongshuCookie: string | null }
  bilibili: { cookie: string | null; refreshToken: string | null }
  rendering: { nightMode: 'off' | 'on' | 'timed'; nightStart: string; nightEnd: string; showId: boolean; showTypeBadge: boolean; gradientColor1: string; gradientColor2: string }
  download: {
    enabled: boolean; resolution: VideoResolution; maxDurationSeconds: number; maxFileSizeMb: number
    douyinEnabled: boolean; xiaohongshuEnabled: boolean; subscriptionVideoEnabled: boolean; autoDeleteSeconds: number
  }
  subscription: { enabled: boolean; checkIntervalSeconds: number; adminUsers: string[] }
}

const secret = () => Schema.union([Schema.string().role('secret'), Schema.const(null)]).role('secret').default('')
const groups = () => Schema.array(Schema.string()).default([])
const clock = (value: string) => Schema.string().pattern(clockPattern).default(value)
const color = (value: string) => Schema.string().pattern(/^#[0-9a-fA-F]{6}$/).default(value)

export const Config: Schema<Config> = Schema.object({
  enabledGroups: groups().description('已启用的群列表；默认全部关闭，仅列表内的群启用'),
  disabledGroups: groups().description('群黑名单（兼容旧配置，优先于已启用列表）'),
  cacheDuration: Schema.natural().max(86400).default(180).description('同机器人、同群、同链接冷却秒数；0 关闭'),
  linkResolver: Schema.object({
    probeUnknownUrls: Schema.boolean().default(true).description('探测非平台直链的公开跳转'),
    probeMode: Schema.union(['smart', 'whitelist', 'all']).default('smart').description('智能探测 / 已知短链 / 全部公开 URL'),
    timeoutMs: Schema.natural().min(500).max(15000).default(3000).description('重定向探测总超时（毫秒）'),
    ignoredDomains: groups().description('忽略的域名及其子域名'),
  }).description('链接识别与安全探测'),
  platforms: Schema.object({
    bilibili: Schema.boolean().default(true).description('解析 B 站链接'),
    douyin: Schema.boolean().default(false).description('解析抖音链接'),
    xiaohongshu: Schema.boolean().default(false).description('解析小红书链接'),
    xiaohongshuCookie: secret().description('小红书 Cookie；仅发送至小红书站点'),
  }).description('解析平台'),
  bilibili: Schema.object({
    cookie: secret().description('B站 Cookie；扫码凭据独立保存在插件数据目录，不回写配置'),
    refreshToken: secret().description('与 Cookie 配套的 refresh_token；用于自动续期'),
  }).description('B站账号（推荐私聊登录B站）'),
  rendering: Schema.object({
    nightMode: Schema.union(['off', 'on', 'timed']).default('off').description('夜间模式（关闭、开启或定时）'),
    nightStart: clock('20:00').description('定时夜间模式开始时间'),
    nightEnd: clock('07:00').description('定时夜间模式结束时间'),
    showId: Schema.boolean().default(true).description('在卡片上显示内容编号'),
    showTypeBadge: Schema.boolean().default(true).description('在卡片上显示内容类型标签'),
    gradientColor1: color('#D8C7F1').description('卡片背景渐变起始色'),
    gradientColor2: color('#BFE6E2').description('卡片背景渐变结束色'),
  }).description('卡片主题；定时夜间模式使用上海时区'),
  download: Schema.object({
    enabled: Schema.boolean().default(false).description('预览 B 站视频时自动下载并发送'),
    resolution: Schema.union([...downloadResolutions]).default('1080p').description('下载 B 站视频的目标清晰度'),
    maxDurationSeconds: Schema.natural().default(600).description('可下载视频的最长时长（秒）'),
    maxFileSizeMb: Schema.natural().default(100).description('单个下载文件的大小上限（MB）'),
    douyinEnabled: Schema.boolean().default(false).description('自动下载并发送抖音媒体'),
    xiaohongshuEnabled: Schema.boolean().default(false).description('自动下载并发送小红书视频'),
    subscriptionVideoEnabled: Schema.boolean().default(false).description('订阅推送时同时发送视频文件'),
    autoDeleteSeconds: Schema.natural().default(60).description('媒体发送完成后延迟清理的秒数'),
  }).description('媒体下载与自动清理'),
  subscription: Schema.object({
    enabled: Schema.boolean().default(true).description('启用订阅轮询和推送'),
    checkIntervalSeconds: Schema.natural().min(30).max(86400).default(60).description('订阅轮询间隔（秒）'),
    adminUsers: groups().description('订阅管理员 QQ；留空使用宿主 admin 权限，填写后仅允许名单用户'),
  }).description('订阅与推送'),
})

export function groupEnabled(config: Pick<Config, 'enabledGroups' | 'disabledGroups'>, channelId: string): boolean {
  return config.enabledGroups.includes(channelId) && !config.disabledGroups.includes(channelId)
}
