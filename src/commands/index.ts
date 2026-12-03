import { h, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import type { Config } from '../config.js'
import { groupEnabled } from '../config.js'
import type { CardData, LinkDescriptor } from '../types.js'
import type { SubscriptionFeed } from '../types.js'
import { SubscriptionStore, type SubscriptionTarget } from '../core/subscription/store.js'

interface CommandDependencies {
  store: SubscriptionStore
  resolve(text: string): Promise<LinkDescriptor[]>
  card(link: LinkDescriptor): Promise<CardData>
  feed(kind: 'user' | 'bangumi', id: string): Promise<SubscriptionFeed>
  sendCard(session: Session, card: CardData): Promise<void>
  login(session: Session): Promise<void>
  isLoggedIn(): Promise<boolean>
  signal: AbortSignal
}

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
  const authority = config.subscription.adminUsers.length ? 'everyone' : 'admin'
  const management = (name: string, description: string, action: (session: Session, value: string) => Promise<void>) => {
    ctx.command(name, description, { authority }).action(async ({ session }, value?: string) => {
      try {
        commandTarget(session, config)
        await action(session, value ?? '')
      } catch (error) {
        if (!deps.signal.aborted) await session.send(h.text(error instanceof Error && /^(请|本群|订阅功能|你不在|无法确定)/.test(error.message) ? error.message : '订阅操作失败，请稍后重试；现有订阅保持不变。'))
      }
    })
  }

  for (const kind of ['user', 'bangumi'] as const) {
    management(kind === 'user' ? '订阅用户 <target:text>' : '订阅番剧 <target:text>', kind === 'user' ? '订阅UP主动态、投稿和开播' : '订阅番剧更新', async (session, value) => {
      const target = commandTarget(session, config)
      const source = await parseSubscription(value, kind, deps)
      const baseline = await deps.feed(kind, source.id)
      deps.signal.throwIfAborted()
      const added = await deps.store.add(target, { kind, ...source }, baseline)
      await session.send(h.text(added ? `已订阅 ${source.label}（${source.id}）；从当前水位开始，不推送历史内容。` : '本群已经订阅该对象。'))
    })
    management(kind === 'user' ? '取消订阅 <uid:string>' : '取消订阅番剧 <season:string>', '取消本群的订阅', async (session, value) => {
      const trimmed = value.trim()
      const direct = kind === 'bangumi' ? trimmed.replace(/^ss/, '') : trimmed
      const links = /^https?:\/\//i.test(trimmed) ? await deps.resolve(trimmed) : []
      const link = links.find(item => item.type === (kind === 'user' ? 'user' : 'bangumi'))
      const id = link?.id ?? direct
      if (!/^\d{1,20}$/.test(id)) throw new Error('请输入有效数字 ID。')
      const removed = await deps.store.remove(commandTarget(session, config), { kind, id })
      await session.send(h.text(removed ? '已取消订阅。' : '本群没有该订阅。'))
    })
  }

  management('订阅列表', '查看本群订阅卡片', async session => {
    const rows = await deps.store.list(commandTarget(session, config))
    await deps.sendCard(session, {
      type: 'subscriptionList', id: session.channelId!, url: '', title: '本群订阅',
      description: rows.length ? `共 ${rows.length} 项 · ${config.subscription.checkIntervalSeconds} 秒轮询` : '暂无订阅，使用 /订阅用户 或 /订阅番剧 添加。',
      items: rows.map(row => ({ id: row.source.id, title: row.source.label, description: `${row.source.kind === 'user' ? 'UP主' : '番剧'} · ${row.source.id}${row.pending.length ? ` · ${row.pending.length} 条待重试` : ''}` })),
    })
  })

  ctx.command('登录B站', '私聊扫码登录B站，仅宿主管理员', { authority: 'owner', cooldown: 5000 }).action(async ({ session }) => {
    if (!session.isDirect) return h.text('为保护账号安全，请私聊机器人使用 /登录B站。')
    await deps.login(session)
  })
  ctx.command('subx状态', '查看 SubX 运行状态', { authority: 'everyone' }).alias('subx_status').action(async ({ session }) => {
    if (!session.isDirect && (!session.channelId || !groupEnabled(config, session.channelId))) return
    const platforms = [config.platforms.bilibili && 'B站', config.platforms.douyin && '抖音', config.platforms.xiaohongshu && '小红书'].filter(Boolean)
    const subscriptions = session.isDirect ? '私聊不适用' : String((await deps.store.list({ botId: session.bot.sid, channelId: session.channelId! })).length)
    const login = await deps.isLoggedIn().then(loggedIn => loggedIn ? '已登录' : '匿名', () => '暂时无法确认')
    return h.text([
      'SubX 状态',
      `启用平台：${platforms.join('、') || '无'}`,
      `B站账号：${login}`,
      `本群订阅：${subscriptions}`,
      `订阅轮询：${config.subscription.enabled ? '已启用' : '已关闭'} · ${config.subscription.checkIntervalSeconds} 秒`,
    ].join('\n'))
  })
  ctx.command('subx帮助', '显示 SubX 命令帮助').action(() => h.text([
    'SubX · 链接预览与订阅',
    '/订阅用户 <UID|空间链接>：动态、投稿、开播',
    '/取消订阅 <UID|空间链接>',
    '/订阅番剧 <ss|md|ep|链接|短链>',
    '/取消订阅番剧 <season_id|ss|番剧链接>',
    '/订阅列表',
    '/subx状态：平台、登录与轮询状态',
    '/登录B站：仅宿主管理员私聊扫码',
    '群订阅管理遵循宿主权限与插件管理员名单。',
  ].join('\n')))
}
