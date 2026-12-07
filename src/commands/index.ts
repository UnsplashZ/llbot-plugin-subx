import { h, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { clockPattern, downloadResolutions, groupEnabled, type Config } from '../config.js'
import type { CardData, CardListSection, LinkDescriptor, SubscriptionFeed } from '../types.js'
import type { EffectiveConfig, GroupConfigStore } from '../core/groupConfig.js'
import { MediaDownloadError, type CleanDownloadsResult, type DownloadStats, type RecentVideo } from '../core/media/index.js'
import { SubscriptionStore, type SubscriptionTarget } from '../core/subscription/store.js'

interface CommandDependencies {
  store: SubscriptionStore
  groups: GroupConfigStore
  resolve(text: string): Promise<LinkDescriptor[]>
  card(link: LinkDescriptor): Promise<CardData>
  feed(kind: 'user' | 'bangumi', id: string): Promise<SubscriptionFeed>
  sendCard(session: Session, card: CardData, config: EffectiveConfig): Promise<void>
  login(session: Session): Promise<void>
  getAccountInfo(): Promise<{ loggedIn: boolean; uid?: string; name?: string }>
  recentVideo(session: Session): RecentVideo | undefined
  downloadPage(session: Session, page: number, config: EffectiveConfig): Promise<void>
  downloadStats(): Promise<DownloadStats>
  cleanDownloads(): Promise<CleanDownloadsResult>
  signal: AbortSignal
}

export const subxCommandPattern = /^\s*\/?(?:登录B站|订阅用户|取消订阅番剧|取消订阅|订阅番剧|订阅列表|subx帮助|subx状态|subx_status|下载|下载状态|清理下载|subx设置)(?:\s|$)/i

export function commandTarget(session: Session, config: Config): SubscriptionTarget {
  if (session.isDirect || !session.channelId) throw new Error('请在群聊中管理订阅。')
  if (!groupEnabled(config, session.channelId)) throw new Error('本群未启用 SubX。')
  if (!config.subscription.enabled) throw new Error('订阅功能已关闭。')
  if (!config.platforms.bilibili) throw new Error('订阅功能需要启用 B站解析。')
  if (config.subscription.adminUsers.length && (!session.userId || !config.subscription.adminUsers.includes(session.userId))) throw new Error('你不在订阅管理员名单中。')
  return { botId: session.bot.sid, channelId: session.channelId }
}

export async function parseSubscription(text: string, kind: 'user' | 'bangumi', deps: Pick<CommandDependencies, 'resolve' | 'card'>): Promise<{ id: string; label: string }> {
  const trimmed = text.trim()
  const input = /^\d{1,20}$/.test(trimmed) ? kind === 'user' ? `https://space.bilibili.com/${trimmed}` : `https://www.bilibili.com/bangumi/play/ss${trimmed}`
    : /^(?:ss|md|ep)\d+$/.test(trimmed) ? `https://www.bilibili.com/${trimmed.startsWith('md') ? 'bangumi/media' : 'bangumi/play'}/${trimmed}` : trimmed
  const links = await deps.resolve(input)
  const link = links.find(item => kind === 'user' ? item.type === 'user' : ['bangumi', 'ep', 'media'].includes(item.type))
  if (!link) throw new Error(kind === 'user' ? '请输入有效 UID 或用户空间链接。' : '请输入有效 ss/md/ep、番剧链接或短链。')
  const card = await deps.card(link)
  const id = kind === 'user' ? link.id : card.seasonId || (link.type === 'bangumi' ? link.id : '')
  if (!/^\d{1,20}$/.test(id)) throw new Error('无法确定订阅对象，请检查链接。')
  return { id, label: card.title }
}

export function registerCommands(ctx: Context, config: Config, deps: CommandDependencies): void {
  const guarded = (action: (session: Session, config: EffectiveConfig, ...args: string[]) => h.Fragment | void | Promise<h.Fragment | void>, checkGroup = true) =>
    async ({ session }: { session: Session }, ...args: string[]) => {
      if (deps.signal.aborted || checkGroup && !session.isDirect && (!session.channelId || !groupEnabled(config, session.channelId))) return
      const effective = await deps.groups.effective(config, session.isDirect ? undefined : session.channelId)
      if (deps.signal.aborted || effective.blacklistedUsers.includes(session.userId ?? '')) return
      return action(session, effective, ...args)
    }
  const authority = config.subscription.adminUsers.length ? 'everyone' : 'admin'
  const management = (name: string, description: string, action: (session: Session, target: SubscriptionTarget, effective: EffectiveConfig, value: string) => Promise<void>) => {
    ctx.command(name, description, { authority }).action(guarded(async (session, effective, value = '') => {
      try {
        await action(session, commandTarget(session, effective), effective, value)
      } catch (error) {
        if (!deps.signal.aborted) await session.send(h.text(error instanceof Error && /^(请|本群|订阅功能|你不在|无法确定)/.test(error.message) ? error.message : '订阅操作失败，请稍后重试；现有订阅保持不变。'))
      }
    }, false))
  }

  for (const kind of ['user', 'bangumi'] as const) {
    management(kind === 'user' ? '订阅用户 <target:text>' : '订阅番剧 <target:text>', kind === 'user' ? '订阅UP主动态、投稿和开播' : '订阅番剧更新', async (session, target, _effective, value) => {
      const source = await parseSubscription(value, kind, deps)
      const baseline = await deps.feed(kind, source.id)
      deps.signal.throwIfAborted()
      const added = await deps.store.add(target, { kind, ...source }, baseline)
      await session.send(h.text(added ? `已订阅 ${source.label}（${source.id}）；从当前水位开始，不推送历史内容。` : '本群已经订阅该对象。'))
    })
    management(kind === 'user' ? '取消订阅 <target:text>' : '取消订阅番剧 <target:text>', '取消本群的订阅', async (session, target, _effective, value) => {
      const trimmed = value.trim()
      const direct = kind === 'bangumi' ? trimmed.replace(/^ss/, '') : trimmed
      let id = /^\d{1,20}$/.test(direct) ? direct : undefined
      if (!id && (/^https?:\/\//i.test(trimmed) || kind === 'bangumi' && /^(?:ep|md)\d+$/.test(trimmed))) {
        const input = /^(?:ep|md)\d+$/.test(trimmed)
          ? `https://www.bilibili.com/bangumi/${trimmed.startsWith('md') ? 'media' : 'play'}/${trimmed}` : trimmed
        const link = (await deps.resolve(input)).find(item => kind === 'user' ? item.type === 'user' : ['bangumi', 'media', 'ep'].includes(item.type))
        if (link) id = link.type === 'ep' || link.type === 'media' ? (await deps.card(link)).seasonId : link.id
      } else if (!id && kind === 'user' && trimmed) {
        const matches = (await deps.store.list(target)).filter(row => row.source.kind === kind && row.source.label === trimmed)
        if (matches.length > 1) throw new Error('本群存在同名 UP 主，请使用 UID 取消订阅。')
        id = matches[0]?.source.id
      }
      if (!id || !/^\d{1,20}$/.test(id)) throw new Error('请输入有效数字 ID。')
      const removed = await deps.store.remove(target, { kind, id })
      await session.send(h.text(removed ? '已取消订阅。' : '本群没有该订阅。'))
    })
  }

  management('订阅列表', '查看本群订阅卡片', async (session, target, effective) => {
    const rows = await deps.store.list(target)
    const sections = [section('UP 主', rows.filter(row => row.source.kind === 'user').map(row => ({
      id: row.source.id, title: row.source.label, description: `UID ${row.source.id}${row.pending.length ? ` · ${row.pending.length} 条待重试` : ''}`,
    }))), section('番剧', rows.filter(row => row.source.kind === 'bangumi').map(row => ({
      id: row.source.id, title: row.source.label, description: `ss${row.source.id}${row.pending.length ? ` · ${row.pending.length} 条待重试` : ''}`,
    })))]
    await deps.sendCard(session, {
      type: 'subscriptionList', id: session.channelId!, url: '', title: '本群订阅',
      description: rows.length ? `共 ${rows.length} 项 · ${config.subscription.checkIntervalSeconds} 秒轮询` : '暂无订阅，使用 /订阅用户 或 /订阅番剧 添加。',
      sections,
    }, effective)
  })

  ctx.command('登录B站', '私聊扫码登录B站，仅宿主管理员', { authority: 'owner', cooldown: 5000 }).action(guarded(async session => {
    if (!session.isDirect) return h.text('为保护账号安全，请私聊机器人使用 /登录B站。')
    await deps.login(session)
  }))
  ctx.command('subx状态', '查看 SubX 运行状态', { authority: 'everyone' }).alias('subx_status').action(guarded(async (session, effective) => {
    const { platforms: enabled, rendering, download, cacheDuration, blacklistedUsers, subscription } = effective
    const platforms = [enabled.bilibili && 'B站', enabled.douyin && '抖音', enabled.xiaohongshu && '小红书'].filter(Boolean)
    const subscriptions = session.isDirect ? '私聊不适用' : String((await deps.store.list({ botId: session.bot.sid, channelId: session.channelId! })).length)
    const login = await deps.getAccountInfo().then(({ loggedIn, uid, name }) => {
      if (!loggedIn) return '匿名'
      const account = Array.from((name ?? '').replace(/\s+/g, ' ').trim()).slice(0, 24).join('')
      const masked = uid ? ` · UID ${uid.length > 4 ? `****${uid.slice(-4)}` : '****'}` : ''
      return `已登录${account ? ` · ${account}` : ''}${masked}`
    }, () => '暂时无法确认')
    return h.text([
      'SubX 状态',
      `启用平台：${platforms.join('、') || '无'}`,
      `B站账号：${login}`,
      `本群订阅：${subscriptions}`,
      `订阅轮询：${subscription.enabled ? '已启用' : '已关闭'} · ${subscription.checkIntervalSeconds} 秒`,
      `预览：冷却 ${cacheDuration} 秒 · 深色 ${rendering.nightMode === 'timed' ? `${rendering.nightStart}-${rendering.nightEnd}` : toggle(rendering.nightMode === 'on')} · UID ${toggle(rendering.showId)} · 标签 ${toggle(rendering.showTypeBadge)}`,
      `下载：B站 ${toggle(download.enabled)} · ${download.resolution} · ${download.maxDurationSeconds} 秒 · 抖音 ${toggle(download.douyinEnabled)} · 小红书 ${toggle(download.xiaohongshuEnabled)} · 订阅视频 ${toggle(download.subscriptionVideoEnabled)}`,
      ...(!session.isDirect ? [`黑名单：${blacklistedUsers.length} 人`] : []),
    ].join('\n'))
  }))
  ctx.command('subx帮助', '显示 SubX 命令帮助').action(guarded((session, effective) => deps.sendCard(session, help, effective)))

  ctx.command('下载 <part:string>', '下载本会话最近视频的指定分 P').action(guarded(async (session, effective, value) => {
    const part = Number(/^p?(\d+)$/i.exec(value)?.[1])
    if (!Number.isSafeInteger(part) || part < 1) return h.text('请输入有效分 P，例如 /下载 P2。')
    if (!effective.download.enabled || !effective.platforms.bilibili) return h.text('当前会话未启用 B站视频下载。')
    const video = deps.recentVideo(session)
    if (!video) return h.text('本会话暂无可下载的视频，请先发送 B站视频链接。')
    const pages = video.pages.length ? video.pages.map(page => page.page) : [1]
    if (!pages.includes(part)) return h.text(`该视频没有 P${part}，可用分 P：${pages.map(page => `P${page}`).join('、')}。`)
    try { await deps.downloadPage(session, part, effective) }
    catch (error) {
      if (deps.signal.aborted) return
      if (error instanceof MediaDownloadError && error.code === 'DUPLICATE') return h.text(`P${part} 正在下载，请稍候。`)
      if (error instanceof MediaDownloadError && error.code === 'DURATION_LIMIT') return h.text(`P${part} 超出当前视频时长限制。`)
      return h.text(`P${part} 下载或发送失败，请稍后重试。`)
    }
  }))
  ctx.command('下载状态', '查看下载目录文件数与占用', { authority: 'admin' }).action(guarded(async () => {
    const { fileCount, totalBytes } = await deps.downloadStats()
    return h.text(`下载目录：${fileCount} 个文件 · ${size(totalBytes)}`)
  }))
  ctx.command('清理下载', '清空插件下载目录', { authority: 'admin' }).action(guarded(async () => {
    const result = await deps.cleanDownloads()
    return h.text(result.status === 'busy' ? `有 ${result.activeTasksCount} 个下载或投递任务正在运行，请稍后再清理。`
      : `已清理 ${result.removed.fileCount} 个文件，释放 ${size(result.removed.totalBytes)}。`)
  }))
  ctx.command('subx设置 <item:string> [args:text]', '修改本群 SubX 设置', { authority: 'admin' }).action(guarded(async (session, effective, item, args = '') => {
    if (session.isDirect || !session.channelId) return h.text('请在目标群聊使用 /subx设置。')
    return h.text(await updateGroup(deps.groups, session.channelId, effective, item, args.trim() ? args.trim().split(/\s+/) : []))
  }))
}

const toggle = (value: boolean) => value ? '开' : '关'
const size = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(2)} MiB`
const section = (title: string, items: CardListSection['items']): CardListSection => ({ title, count: items.length, items })
const help: CardData = {
  type: 'help', id: 'subx', title: 'SubX · 链接预览与订阅', url: '',
  sections: [
    section('订阅', [
      { id: 'add-user', title: '/订阅用户 <UID|空间链接>', description: '动态、视频、专栏和开播' },
      { id: 'remove-user', title: '/取消订阅 <UID|空间链接|用户名>' },
      { id: 'add-season', title: '/订阅番剧 <ss|md|ep|链接>' },
      { id: 'remove-season', title: '/取消订阅番剧 <ss|md|ep|链接>' },
      { id: 'list', title: '/订阅列表' },
    ]), section('下载与设置', [
      { id: 'download', title: '/下载 P2', description: '下载最近预览的视频分 P' },
      { id: 'files', title: '/下载状态 · /清理下载', description: '管理员查看占用、清理文件' },
      { id: 'settings', title: '/subx设置 <项目> [参数]', description: '管理员设置深色模式、冷却、显示UID、标签、功能、下载、黑名单' },
      { id: 'status', title: '/subx状态' },
      { id: 'login', title: '/登录B站', description: '宿主所有者私聊扫码' },
    ]),
  ],
}

const switches = new Map([['开', true], ['关', false]])
const platformNames = new Map<string, 'douyin' | 'xiaohongshu'>([['抖音', 'douyin'], ['小红书', 'xiaohongshu']])
const downloadFlags = new Map<string, 'douyinEnabled' | 'xiaohongshuEnabled' | 'subscriptionVideoEnabled'>([
  ['抖音', 'douyinEnabled'], ['小红书', 'xiaohongshuEnabled'], ['订阅视频', 'subscriptionVideoEnabled'],
])
const labelTypes = new Map(Object.entries({ 视频: 'video', 互动视频: 'interactive_video', 番剧: 'bangumi', 动态: 'dynamic',
  专栏: 'article', 直播: 'live', 用户: 'user', 抖音: 'douyin_video', 抖音图集: 'douyin_note', 小红书: 'xhs_note', 小红书视频: 'xhs_video' }))

async function updateGroup(groups: GroupConfigStore, channelId: string, effective: EffectiveConfig, item: string, args: string[]): Promise<string> {
  const [first, second] = args
  const flag = switches.get(first), value = switches.get(second)
  const platform = platformNames.get(first)
  const downloadFlag = downloadFlags.get(first)
  const integer = (input: string) => /^\d+$/.test(input) && Number.isSafeInteger(Number(input)) ? Number(input) : undefined
  const number = integer(first), duration = integer(second)
  const resolution = downloadResolutions.find(option => option === second?.toLowerCase())
  const label = labelTypes.get(first) ?? first
  const times = second?.split('-')
  const validTime = !times || times.length === 2 && times.every(time => clockPattern.test(time))
  if (item === '黑名单' && first === '列表' && args.length === 1) return effective.blacklistedUsers.length
    ? `本群黑名单：${effective.blacklistedUsers.join('、')}` : '本群黑名单为空。'
  if (item === '黑名单' && ['添加', '移除'].includes(first) && args.length === 2 && /^\d{1,20}$/.test(second)) {
    await groups.update(channelId, group => {
      const users = new Set(group.blacklistedUsers)
      if (first === '添加') users.add(second)
      else users.delete(second)
      group.blacklistedUsers = [...users]
    })
    return first === '添加' ? `已将 ${second} 加入本群黑名单。` : `已从本群黑名单移除 ${second}。`
  }

  if (item === '深色模式' && (args.length === 1 && flag !== undefined || first === '定时' && args.length <= 2 && validTime)) {
    await groups.update(channelId, group => {
      group.rendering = { ...group.rendering, nightMode: first === '定时' ? 'timed' : flag ? 'on' : 'off',
        ...(times && { nightStart: times[0], nightEnd: times[1] }) }
    })
  } else if (item === '冷却' && args.length === 1 && number !== undefined && number <= 86400) {
    await groups.update(channelId, group => { group.cacheDuration = number })
  } else if (item === '显示UID' && args.length === 1 && flag !== undefined) {
    await groups.update(channelId, group => { group.rendering = { ...group.rendering, showId: flag } })
  } else if (item === '标签' && args.length === 1 && flag !== undefined) {
    await groups.update(channelId, group => { group.rendering = { ...group.rendering, showTypeBadge: flag } })
  } else if (item === '标签' && args.length === 2 && value !== undefined && /^[a-z][a-zA-Z0-9_]*$/.test(label)) {
    await groups.update(channelId, group => {
      group.rendering = { ...group.rendering, labelConfig: { ...group.rendering?.labelConfig, [label]: value } }
    })
  } else if (item === '功能' && args.length === 2 && platform && value !== undefined) {
    await groups.update(channelId, group => { group.platforms = { ...group.platforms, [platform]: value } })
  } else if (item === '下载') {
    const patch = args.length === 1 && flag !== undefined ? { enabled: flag }
      : args.length === 2 && first === '清晰度' && resolution ? { resolution }
      : args.length === 2 && first === '时长' && duration !== undefined ? { maxDurationSeconds: duration }
      : args.length === 2 && downloadFlag && value !== undefined ? { [downloadFlag]: value } : undefined
    if (!patch) return '用法：/subx设置 下载 <开|关|清晰度|时长|抖音|小红书|订阅视频> [值]。'
    await groups.update(channelId, group => { group.download = { ...group.download, ...patch } })
  } else return '设置项或参数无效，请查看 /subx帮助。'
  return `已更新本群设置：${item} ${args.join(' ')}。`
}
