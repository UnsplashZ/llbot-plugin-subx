import { internalOf, type Bot, type Context } from '@luckylillia-dev/plugin-sdk'
import { groupEnabled, type Config } from './config.js'
import { parseSubscription } from './commands/index.js'
import type { BiliAuth } from './core/bilibili/auth.js'
import type { BiliClient } from './core/bilibili/client.js'
import { effectiveConfig, GroupConfigConflictError, isGroupScopedId, isValidGroupConfig, type GroupConfigStore } from './core/groupConfig.js'
import type { CleanDownloadsResult, DownloadStats } from './core/media/index.js'
import { renderQr } from './core/renderer/index.js'
import type { SeenDirectory } from './core/seenDirectory.js'
import type { SubscriptionSource, SubscriptionStore } from './core/subscription/store.js'
import type { SubscriptionFeed } from './types.js'

type Dependencies = Parameters<typeof parseSubscription>[2] & {
  groups: GroupConfigStore
  store: SubscriptionStore
  bili: Pick<BiliClient, 'getAccountInfo'>
  generateQr: BiliAuth['generateQr']
  pollQr: BiliAuth['pollQr']
  accountSource(): Promise<'qr' | 'config' | 'none'>
  seenDirectory: SeenDirectory
  subscriptionBot(botId: string): Bot | undefined
  cleanup: {
    readonly activeTasks: number
    getDownloadStats(): Promise<DownloadStats>
    cleanDownloads(): Promise<CleanDownloadsResult>
  }
  feed(kind: SubscriptionSource['kind'], id: string): Promise<SubscriptionFeed>
  signal: AbortSignal
  logFailure(error: unknown): Promise<void>
}

export const onlineStatus = 1 // Satori Status.ONLINE
const hasFullGroupDirectory = (bot: Bot) => bot.status === onlineStatus && (bot.platform === 'ntqq' || bot.platform === 'luckylillia')
const qqEmptyDirectoryMessage = 'QQ 官方平台不提供普通群枚举接口；在群内 @机器人 互动一次后会自动记录并显示在此处，也可手动输入群 OpenID。'
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const numericId = (value: unknown): value is string => typeof value === 'string' && /^\d{1,20}$/.test(value)
const isKind = (value: unknown): value is SubscriptionSource['kind'] => value === 'user' || value === 'bangumi'
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

type Result = { success: true; data: unknown } | { success: false; message: string; data?: unknown }
const json = (body: Result, status: number) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const ok = (data: unknown) => json({ success: true, data }, 200)
const fail = (status: number, message: string) => json({ success: false, message }, status)

interface DirectoryEntry { id: string; name?: string; avatar?: string }
interface Member extends DirectoryEntry { nick?: string; role?: string }
type Group = DirectoryEntry & { botId?: string; source: 'live' | 'seen' | 'config' }

function directoryId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (isGroupScopedId(value)) return value
}

function directoryEntry(id: unknown, name: unknown, avatar: unknown): DirectoryEntry | undefined {
  const key = directoryId(id)
  if (key) return { id: key, ...(nonEmpty(name) && { name }), ...(nonEmpty(avatar) && { avatar }) }
}

function groupEntry(row: unknown, oneBot: boolean): DirectoryEntry | undefined {
  if (!isRecord(row)) return
  return oneBot ? directoryEntry(row.group_id, row.group_name, row.avatar_url) : directoryEntry(row.id, row.name, row.avatar)
}

function memberEntry(row: unknown, oneBot: boolean): Member | undefined {
  if (!isRecord(row)) return
  const user = isRecord(row.user) ? row.user : undefined
  const entry = oneBot ? directoryEntry(row.user_id, row.nickname, row.avatar_url)
    : directoryEntry(directoryId(user?.id) ?? row.id, user?.name, user?.avatar)
  if (!entry) return
  const nick = oneBot ? row.card : row.nick
  return { ...entry, ...(nonEmpty(nick) && { nick }), ...(oneBot && nonEmpty(row.role) && { role: row.role }) }
}

function decodeSegment(value: string): string | undefined {
  try { return decodeURIComponent(value) }
  catch { return undefined }
}

function publicEffectiveConfig(config: Config, override: Parameters<typeof effectiveConfig>[1]) {
  const { cacheDuration, platforms, rendering, download, blacklistedUsers } = effectiveConfig(config, override)
  const { bilibili, douyin, xiaohongshu } = platforms
  const { nightMode, nightStart, nightEnd, showId, showTypeBadge, gradientColor1, gradientColor2, labelConfig } = rendering
  const { enabled, resolution, maxDurationSeconds, maxFileSizeMb, douyinEnabled, xiaohongshuEnabled, subscriptionVideoEnabled, autoDeleteSeconds } = download
  return {
    cacheDuration, platforms: { bilibili, douyin, xiaohongshu }, blacklistedUsers,
    rendering: { nightMode, nightStart, nightEnd, showId, showTypeBadge, gradientColor1, gradientColor2, labelConfig },
    download: { enabled, resolution, maxDurationSeconds, maxFileSizeMb, douyinEnabled, xiaohongshuEnabled, subscriptionVideoEnabled, autoDeleteSeconds },
  }
}

export function createWebuiHandler(ctx: Pick<Context, 'bots'>, config: Config, deps: Dependencies) {
  const { groups, store, cleanup, seenDirectory } = deps
  const botSummary = ({ sid, platform, selfId, user }: Bot) => ({
    sid, platform, selfId, name: nonEmpty(user?.name) ? user.name : undefined,
  })

  async function liveDirectory<T extends DirectoryEntry>(
    bot: Bot, standard: ((next?: string) => Promise<unknown>) | undefined, oneBot: () => Promise<unknown> | undefined,
    parse: (row: unknown, oneBot: boolean) => T | undefined, limit: number,
  ) {
    const entries = new Map<string, T>()
    const collect = (rows: unknown, fallback: boolean) => {
      if (!Array.isArray(rows)) return
      for (const row of rows) {
        const entry = parse(row, fallback)
        if (entry && !entries.has(entry.id)) entries.set(entry.id, entry)
      }
    }
    if (bot.status !== onlineStatus) return { entries, complete: false }

    if (standard) {
      try {
        const cursors = new Set<string>()
        let next: string | undefined
        for (let page = 0; page < limit; page++) {
          const result = await standard(next)
          if (!isRecord(result) || !Array.isArray(result.data)) break
          collect(result.data, false)
          if (!nonEmpty(result.next)) {
            if (entries.size) return { entries, complete: true }
            break
          }
          if (cursors.has(result.next)) break
          cursors.add(result.next)
          next = result.next
        }
        if (entries.size) return { entries, complete: false }
      } catch (error) { await deps.logFailure(error) }
    }

    try {
      const list = await oneBot()
      collect(list, true)
      return { entries, complete: Array.isArray(list) }
    } catch (error) {
      await deps.logFailure(error)
      return { entries, complete: false }
    }
  }

  function directoryStatus(bot: Bot, complete: boolean, count: number) {
    if (bot.status !== onlineStatus) return { status: 'offline', message: '机器人离线，当前仅显示已记录的数据。' }
    if (complete) return { status: 'ok' }
    if (count) return { status: 'partial', message: '当前仅能获取部分目录数据。' }
    return { status: 'unavailable', message: '当前平台未提供可用的目录数据。' }
  }

  const groupKey = (botId: string | undefined, id: string) => JSON.stringify([botId, id])
  const compareGroupIds = (left: Group, right: Group) => left.id.localeCompare(right.id, 'en', { numeric: true })

  function summarizeGroups(directory: Iterable<Group>, overrides: Awaited<ReturnType<GroupConfigStore['list']>>, counts: Map<string, number>) {
    return [...directory].sort(compareGroupIds).map(group => ({
      ...group, enabled: groupEnabled(config, group.id), hasOverride: Object.hasOwn(overrides, group.id),
      subscriptionCount: counts.get(groupKey(group.botId, group.id)) ?? 0,
    }))
  }

  function subscriptionCounts(subscriptions: Awaited<ReturnType<SubscriptionStore['list']>>) {
    const counts = new Map<string, number>()
    for (const { target: { botId, channelId } } of subscriptions) {
      const key = groupKey(botId, channelId)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }

  function recordedGroups(subscriptions: Awaited<ReturnType<SubscriptionStore['list']>>, seen: (DirectoryEntry & { botId: string })[]) {
    const recorded = new Map<string, Group>()
    for (const { target: { botId, channelId: id } } of subscriptions) {
      recorded.set(groupKey(botId, id), { botId, id, source: 'config' })
    }
    for (const group of seen) {
      recorded.set(groupKey(group.botId, group.id), { ...group, source: 'seen' })
    }
    return recorded
  }

  async function discoverGroups(bot: Bot) {
    return liveDirectory(bot, bot.getGuildList?.bind(bot), () =>
      (internalOf(bot, 'luckylillia') ?? bot.internal)?.getGroupList?.(), groupEntry, 10)
  }

  function mergeLiveGroups(directory: Map<string, Group>, botId: string, entries: Iterable<DirectoryEntry>) {
    for (const entry of entries) {
      const key = groupKey(botId, entry.id)
      directory.set(key, { ...directory.get(key), ...entry, botId, source: 'live' })
    }
  }

  async function enrichUnnamedGroups(bot: Bot, directory: Map<string, Group>) {
    if (bot.status !== onlineStatus || !bot.getGuild) return
    const unnamed = [...directory.values()].filter(group => group.botId === bot.sid && !group.name).slice(0, 5)
    await Promise.all(unnamed.map(async group => {
      try {
        const info = await bot.getGuild!(group.id)
        const name = isRecord(info) && nonEmpty(info.name) ? info.name.trim() : undefined
        const avatar = isRecord(info) && nonEmpty(info.avatar) ? info.avatar.trim() : undefined
        if (name || avatar) {
          group.name = name ?? group.name
          group.avatar = avatar ?? group.avatar
          await seenDirectory.recordGroup(bot.sid, group.id, name, avatar)
        }
      } catch {
        // QQ Official Bot getGroupInfo is whitelisted; ignore permission errors silently.
      }
    }))
  }

  async function groupDirectory(bot: Bot) {
    const [live, subscriptions, overrides, seen] = await Promise.all([
      discoverGroups(bot), store.list(), groups.list(), recover(seenDirectory.getGroups(bot.sid), []),
    ])
    const directory = recordedGroups(subscriptions, seen.map(group => ({ ...group, botId: bot.sid })))
    mergeLiveGroups(directory, bot.sid, live.entries.values())
    await enrichUnnamedGroups(bot, directory)
    const rows = summarizeGroups([...directory.values()].filter(group => group.botId === bot.sid), overrides, subscriptionCounts(subscriptions))
    const status = bot.platform === 'qq' && rows.length === 0
      ? { status: bot.status === onlineStatus ? 'unavailable' : 'offline', message: qqEmptyDirectoryMessage }
      : directoryStatus(bot, live.complete, rows.length)
    return ok({ botId: bot.sid, ...status, groups: rows })
  }

  async function memberDirectory(bot: Bot, groupId: string) {
    const standard = bot.getGuildMemberList?.bind(bot, groupId)
    const [live, seen] = await Promise.all([
      liveDirectory(bot, standard, () =>
        (internalOf(bot, 'luckylillia') ?? bot.internal)?.getGroupMemberList?.({ group_id: groupId }), memberEntry, 5),
      recover(seenDirectory.getMembers(bot.sid, groupId), []),
    ])
    const members = new Map<string, Member & { source: 'live' | 'seen' }>()
    for (const member of seen) members.set(member.id, { ...member, source: 'seen' })
    for (const member of live.entries.values()) members.set(member.id, { ...members.get(member.id), ...member, source: 'live' })
    return ok({ botId: bot.sid, groupId, ...directoryStatus(bot, live.complete, members.size), members: [...members.values()] })
  }

  function pausedReason(botId: string, channelId: string): string | null {
    if (!config.subscription.enabled) return '订阅轮询已关闭'
    if (!config.platforms.bilibili) return 'B 站解析已关闭'
    if (!groupEnabled(config, channelId)) return '该群已禁用 SubX'
    if (deps.subscriptionBot(botId)?.status !== onlineStatus) return '机器人离线'
    return null
  }

  async function recover<T, F>(read: Promise<T>, fallback: F): Promise<T | F> {
    try { return await read }
    catch (error) { await deps.logFailure(error); return fallback }
  }

  async function accountInfo() {
    const [account, source] = await Promise.all([
      recover(deps.bili.getAccountInfo(), { loggedIn: false, error: true as const }),
      recover(deps.accountSource(), 'none' as const),
    ])
    return { ...account, source }
  }

  async function downloads() {
    return { ...await cleanup.getDownloadStats(), activeTasks: cleanup.activeTasks }
  }

  async function overview() {
    const bots = Array.from(ctx.bots)
    const [account, stats, overrides, subscriptions, groupLists, seen] = await Promise.all([
      recover(deps.bili.getAccountInfo(), { loggedIn: false, error: true }),
      recover(downloads(), { fileCount: 0, totalBytes: 0, activeTasks: cleanup.activeTasks, error: true }),
      recover(groups.list(), {}),
      recover(store.list(), []),
      Promise.all(bots.map(discoverGroups)),
      recover(seenDirectory.getAllGroups(), []),
    ])
    const directory = recordedGroups(subscriptions, seen)
    groupLists.forEach(({ entries }, index) => mergeLiveGroups(directory, bots[index].sid, entries.values()))
    const attributed = new Set([...directory.values()].map(group => group.id))
    for (const id of new Set([...Object.keys(overrides), ...config.enabledGroups, ...config.disabledGroups])) {
      if (!attributed.has(id)) directory.set(groupKey(undefined, id), { id, source: 'config' })
    }
    return ok({
      account, downloads: stats,
      polling: { enabled: config.subscription.enabled, checkIntervalSeconds: config.subscription.checkIntervalSeconds },
      bots: bots.map(botSummary), groups: summarizeGroups(directory.values(), overrides, subscriptionCounts(subscriptions)),
    })
  }

  async function handle(request: Request): Promise<Response> {
    deps.signal.throwIfAborted()
    const { pathname, searchParams } = new URL(request.url)
    switch (`${request.method} ${pathname}`) {
      case 'GET /api/subx/overview': return overview()
      case 'GET /api/subx/bots': return ok({ bots: Array.from(ctx.bots)
        .sort((left, right) => Number(hasFullGroupDirectory(right)) - Number(hasFullGroupDirectory(left)))
        .map(bot => ({
          ...botSummary(bot), status: bot.status, online: bot.status === onlineStatus,
          avatar: nonEmpty(bot.user?.avatar) ? bot.user.avatar : undefined,
        })) })
      case 'GET /api/subx/groups': return ok(await groups.snapshot())
      case 'GET /api/subx/account': return ok(await accountInfo())
      case 'GET /api/subx/downloads': return ok(await downloads())
      case 'GET /api/subx/subscriptions': {
        const botId = searchParams.get('botId'), channelId = searchParams.get('channelId')
        if ((botId !== null && !nonEmpty(botId)) || (channelId !== null && !isGroupScopedId(channelId))) {
          return fail(400, '请输入有效的 botId 与 channelId。')
        }
        const rows = await store.list()
        const items = rows.filter(({ target }) => (botId === null || target.botId === botId) && (channelId === null || target.channelId === channelId))
          .map(({ target, source, pending, pendingVideos }) => ({
            ...target, ...source, pendingCount: pending.length, pendingVideoCount: pendingVideos?.length ?? 0,
            pausedReason: pausedReason(target.botId, target.channelId),
          }))
        return ok({ items })
      }
      case 'POST /api/subx/subscriptions': {
        const body: unknown = await request.json().catch(() => null)
        if (!isRecord(body) || !isGroupScopedId(body.channelId) || !isKind(body.kind) || !nonEmpty(body.target)) {
          return fail(400, '请输入有效的 channelId、kind 与 target。')
        }
        let { botId } = body
        const { channelId, kind, target } = body
        if (botId === undefined) {
          const bots = Array.from(ctx.bots).filter(bot => bot.status === onlineStatus)
          if (bots.length === 1) botId = bots[0].sid
        }
        if (!nonEmpty(botId) || !ctx.bots.get(botId)) return fail(400, '请指定已注册的 botId。')
        let source: Pick<SubscriptionSource, 'id' | 'label'>
        try { source = await parseSubscription(target, kind, deps) }
        catch (error) {
          if (error instanceof Error && /^(请输入有效|无法确定订阅对象)/.test(error.message)) return fail(400, error.message)
          throw error
        }
        const baseline = await deps.feed(kind, source.id)
        deps.signal.throwIfAborted()
        const added = await store.add({ botId, channelId }, { kind, ...source }, baseline)
        return ok({ added, ...source, pausedReason: pausedReason(botId, channelId) })
      }
      case 'DELETE /api/subx/subscriptions': {
        const body: unknown = await request.json().catch(() => null)
        if (!isRecord(body) || !nonEmpty(body.botId) || !isGroupScopedId(body.channelId) || !isKind(body.kind) || !numericId(body.id)) {
          return fail(400, '请输入有效的 botId、channelId、kind 与 id。')
        }
        const { botId, channelId, kind, id } = body
        deps.signal.throwIfAborted()
        return ok({ removed: await store.remove({ botId, channelId }, { kind, id }) })
      }
      case 'POST /api/subx/bilibili/qr': {
        const qr = await deps.generateQr()
        const png = await renderQr(qr.url)
        return ok({ ...qr, qrDataUrl: `data:image/png;base64,${png.toString('base64')}` })
      }
      case 'GET /api/subx/bilibili/qr/poll':
      case 'POST /api/subx/bilibili/qr/poll': {
        const body: unknown = request.method === 'POST' ? await request.json().catch(() => null) : null
        const key = request.method === 'GET' ? searchParams.get('key') : isRecord(body) ? body.key : undefined
        if (!nonEmpty(key)) return fail(400, '请提供有效的二维码 key。')
        const status = await deps.pollQr(key)
        return ok({ status: status === 'waiting' ? 'pending' : status })
      }
      case 'POST /api/subx/downloads/clean': {
        const result = await cleanup.cleanDownloads()
        return ok(result.status === 'busy' ? { cleaned: false, deletedFiles: 0, freedBytes: 0, reason: 'busy' }
          : { cleaned: true, deletedFiles: result.removed.fileCount, freedBytes: result.removed.totalBytes })
      }
    }

    const renameMatch = /^\/api\/subx\/bots\/([^/]*)\/groups\/([^/]*)$/.exec(pathname)
    if (request.method === 'PATCH' && renameMatch) {
      const sid = decodeSegment(renameMatch[1])
      const groupId = decodeSegment(renameMatch[2])
      if (!nonEmpty(sid)) return fail(400, '请输入有效的机器人 ID。')
      if (!isGroupScopedId(groupId)) return fail(400, '请输入有效的群 ID。')
      const body: unknown = await request.json().catch(() => null)
      if (!isRecord(body) || (body.name !== undefined && body.name !== null && typeof body.name !== 'string')) {
        return fail(400, '请输入有效的群备注名。')
      }
      const nextName = typeof body.name === 'string' ? body.name.trim() : ''
      if (nextName.length > 128) return fail(400, '群备注名不能超过 128 个字符。')
      const saved = await seenDirectory.setGroupName(sid, groupId, nextName || undefined)
      return ok({ botId: sid, groupId, name: saved ?? null })
    }

    const directory = /^\/api\/subx\/bots\/([^/]*)\/groups(?:\/([^/]*)\/members)?$/.exec(pathname)
    if (request.method === 'GET' && directory) {
      const sid = decodeSegment(directory[1])
      if (!nonEmpty(sid)) return fail(400, '请输入有效的机器人 ID。')
      const bot = ctx.bots.get(sid)
      if (!bot) return fail(404, '机器人不存在。')
      if (directory[2] === undefined) return groupDirectory(bot)
      const groupId = decodeSegment(directory[2])
      if (!isGroupScopedId(groupId)) return fail(400, '请输入有效的群 ID。')
      return memberDirectory(bot, groupId)
    }

    const match = /^\/api\/subx\/groups\/([^/]*)$/.exec(pathname)
    if (match && (request.method === 'PUT' || request.method === 'DELETE')) {
      const groupId = decodeSegment(match[1])
      if (!isGroupScopedId(groupId)) return fail(400, '群 ID 必须为 1 到 128 个字符，且不能含空白或控制字符。')
      if (request.method === 'DELETE') {
        const query = searchParams.get('revision')
        const revision = query === null ? undefined : /^\d+$/.test(query) ? Number(query) : NaN
        if (revision !== undefined && !isRevision(revision)) return fail(400, '请输入有效的配置版本。')
        const cleared = await groups.remove(groupId, revision)
        return ok({ groupId, cleared, ...await groups.snapshot() })
      }

      const body: unknown = await request.json().catch(() => null)
      let override = body, revision: number | undefined
      if (isRecord(body) && Object.hasOwn(body, 'override')) {
        if (Object.keys(body).some(key => key !== 'override' && key !== 'revision')) return fail(400, '群配置包含无效的字段。')
        if (body.revision !== undefined && !isRevision(body.revision)) return fail(400, '请输入有效的配置版本。')
        override = body.override
        revision = body.revision
      }
      if (!isValidGroupConfig(override)) return fail(400, '群配置包含无效的字段或值。')
      deps.signal.throwIfAborted()
      await groups.replace(groupId, override, revision)
      const snapshot = await groups.snapshot()
      const current = Object.hasOwn(snapshot.groups, groupId) ? snapshot.groups[groupId] : undefined
      return ok({ groupId, override: current ?? null, effective: publicEffectiveConfig(config, current), ...snapshot })
    }
    return fail(404, '接口不存在。')
  }

  return {
    async fetch(request: Request): Promise<Response> {
      try { return await handle(request) }
      catch (error) {
        if (error instanceof GroupConfigConflictError) {
          return json({ success: false, message: error.message, data: { revision: error.revision, groups: error.groups } }, 409)
        }
        if (!deps.signal.aborted) await deps.logFailure(error)
        return fail(500, 'SubX 操作失败，请稍后重试。')
      }
    },
  }
}
