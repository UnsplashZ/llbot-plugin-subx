import { Schema } from '@luckylillia-dev/plugin-sdk'

export interface Config {
  enabledGroups: string[]
  disabledGroups: string[]
  cacheDuration: number
  linkResolver: { probeUnknownUrls: boolean; probeMode: 'smart' | 'whitelist' | 'all'; timeoutMs: number; ignoredDomains: string[] }
  platforms: { bilibili: boolean; douyin: boolean; xiaohongshu: boolean; xiaohongshuCookie: string | null }
  bilibili: { cookie: string | null; refreshToken: string | null }
  rendering: { nightMode: 'off' | 'on' | 'timed'; nightStart: string; nightEnd: string; showId: boolean; gradientColor1: string; gradientColor2: string }
  subscription: { enabled: boolean; checkIntervalSeconds: number; adminUsers: string[] }
}

const secret = () => Schema.union([Schema.string().role('secret'), Schema.const(null)]).role('secret').default('')
const groups = () => Schema.array(Schema.string()).default([])
const clock = (value: string) => Schema.string().pattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/).default(value)
const color = (value: string) => Schema.string().pattern(/^#[0-9a-fA-F]{6}$/).default(value)

export const Config: Schema<Config> = Schema.object({
  enabledGroups: groups().description('群白名单；留空表示全部群启用'),
  disabledGroups: groups().description('群黑名单；优先于白名单'),
  cacheDuration: Schema.natural().max(86400).default(180).description('同机器人、同群、同链接冷却秒数；0 关闭'),
  linkResolver: Schema.object({
    probeUnknownUrls: Schema.boolean().default(true).description('探测非平台直链的公开跳转'),
    probeMode: Schema.union(['smart', 'whitelist', 'all']).default('smart').description('智能探测 / 已知短链 / 全部公开 URL'),
    timeoutMs: Schema.natural().min(500).max(15000).default(3000).description('重定向探测总超时（毫秒）'),
    ignoredDomains: groups().description('忽略的域名及其子域名'),
  }).description('链接识别与安全探测'),
  platforms: Schema.object({
    bilibili: Schema.boolean().default(true),
    douyin: Schema.boolean().default(false),
    xiaohongshu: Schema.boolean().default(false),
    xiaohongshuCookie: secret().description('小红书 Cookie；仅发送至小红书站点'),
  }).description('解析平台'),
  bilibili: Schema.object({
    cookie: secret().description('B站 Cookie；扫码凭据独立保存在插件数据目录，不回写配置'),
    refreshToken: secret().description('与 Cookie 配套的 refresh_token；用于自动续期'),
  }).description('B站账号（推荐私聊登录B站）'),
  rendering: Schema.object({
    nightMode: Schema.union(['off', 'on', 'timed']).default('off'),
    nightStart: clock('20:00'),
    nightEnd: clock('07:00'),
    showId: Schema.boolean().default(true),
    gradientColor1: color('#D8C7F1'),
    gradientColor2: color('#BFE6E2'),
  }).description('卡片主题；定时夜间模式使用上海时区'),
  subscription: Schema.object({
    enabled: Schema.boolean().default(true),
    checkIntervalSeconds: Schema.natural().min(30).max(86400).default(60),
    adminUsers: groups().description('订阅管理员 QQ；留空使用宿主 admin 权限，填写后仅允许名单用户'),
  }).description('订阅与推送'),
})

export function groupEnabled(config: Pick<Config, 'enabledGroups' | 'disabledGroups'>, channelId: string): boolean {
  return !config.disabledGroups.includes(channelId) && (!config.enabledGroups.length || config.enabledGroups.includes(channelId))
}
