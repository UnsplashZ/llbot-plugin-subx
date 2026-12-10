import { pathToFileURL } from 'node:url'
import { h, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { Config, downloadResolutions, groupEnabled } from './config.js'
import { messageInput } from './message.js'
import { LruCache } from './core/cache.js'
import { SafeHttpClient } from './core/http.js'
import { LinkResolver } from './core/links.js'
import { ExternalClient } from './core/external.js'
import { BiliClient } from './core/bilibili/client.js'
import { CredentialStore } from './core/bilibili/credentials.js'
import { BiliAuth } from './core/bilibili/auth.js'
import { CardRenderer, renderQr, formatText } from './core/renderer/index.js'
import { SubscriptionStore, type SubscriptionSource, type SubscriptionTarget } from './core/subscription/store.js'
import { SubscriptionScheduler } from './core/subscription/scheduler.js'
import { GroupConfigStore, isGroupScopedId, type EffectiveConfig } from './core/groupConfig.js'
import { SeenDirectory } from './core/seenDirectory.js'
import { BiliVideoDownloader, ExternalMediaDownloader, getLowerResolutions, MediaDownloadError, type CleanDownloadsResult, type VideoResolution } from './core/media/index.js'
import { registerCommands, subxCommandPattern } from './commands/index.js'
import { createWebuiHandler, onlineStatus } from './webuiServer.js'
import type { CardData, HttpClient, HttpOptions, LinkDescriptor, SubscriptionEvent } from './types.js'

export { Config }
export const name = 'subx'
export const inject = ['bots', 'commands', 'http', 'timer']

const conversationKey = (botId: string, direct: boolean, channelId: string) => JSON.stringify([botId, direct, channelId])
const sessionKey = (session: Session) => conversationKey(session.bot.sid, session.isDirect, session.channelId ?? '')
const isBvid = (id: string): boolean => /^BV[\da-z]{10}$/i.test(id)
const videoElement = (path: string) => h.video(pathToFileURL(path).href)

export function apply(ctx: Context, config: Config): void {
  const log = ctx.logger(name)
  const controller = new AbortController()
  const transport = new SafeHttpClient()
  const withSignal = (options: HttpOptions = {}): HttpOptions => ({
    ...options, signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
  })
  const http: HttpClient = {
    request: (url, options) => transport.request(url, withSignal(options)),
    json: <T>(url: string, options?: HttpOptions) => transport.json<T>(url, withSignal(options)),
    text: (url, options) => transport.text(url, withSignal(options)),
  }
  const links = new LinkResolver(http, config.linkResolver)
  const credentials = new CredentialStore(ctx.storage, config.bilibili)
  const bili = new BiliClient(http, credentials, controller.signal)
  const auth = new BiliAuth(http, credentials, controller.signal)
  const external = new ExternalClient(http, { xiaohongshuCookie: config.platforms.xiaohongshuCookie, signal: controller.signal })
  const groups = new GroupConfigStore(ctx.storage)
  const renderers = new LruCache<CardRenderer>(32, 10 * 60_000)
  const autoDeleteDelayMs = Math.min(config.download.autoDeleteSeconds * 1000, 2 ** 31 - 1)
  const maxFileSizeBytes = Math.min(config.download.maxFileSizeMb * 1024 ** 2, Number.MAX_SAFE_INTEGER)
  const downloader = new BiliVideoDownloader(http, credentials, ctx.storage, { autoDeleteDelayMs, maxFileSizeBytes })
  const externalMedia = new ExternalMediaDownloader(http, downloader.workspace, { xiaohongshuCookie: config.platforms.xiaohongshuCookie, autoDeleteDelayMs, maxFileSizeBytes })
  let mediaTasks = 0
  const store = new SubscriptionStore(ctx.storage)
  const cooldown = new LruCache<number>(5000, 86_400_000)
  const cards = new LruCache<CardData>(300, 30_000)
  const resolving = new Map<string, Promise<CardData>>()
  const sending = new Set<string>()
  const active = new Set<Promise<unknown>>()
  const seenDirectory = new SeenDirectory(ctx.storage)
  let accountSource = credentials.get().then(({ cookie }): 'qr' | 'config' | 'none' =>
    cookie ? cookie === config.bilibili.cookie ? 'config' : 'qr' : 'none')
  void accountSource.catch(() => {}) // The account endpoint reports storage failures.
  let loginTask: Promise<void> | undefined
  let refreshTask: Promise<void> | undefined

  const platforms = Object.entries(config.platforms).filter(([, enabled]) => enabled === true).map(([platform]) => platform)
  log.info(`SubX loaded; platforms: ${platforms.join(', ') || 'none'}; subscriptions: ${config.subscription.enabled ? 'enabled' : 'disabled'}; polling: ${config.subscription.checkIntervalSeconds}s`)
  void credentials.ready.catch(() => { if (!controller.signal.aborted) log.warn('SubX credential storage initialization failed') })

  async function logFailure(context: string, error: unknown): Promise<void> {
    let pair
    try { pair = await credentials.get() }
    catch { log.warn(`${context}; diagnostics unavailable while credential storage is inaccessible`); return }
    const secrets = [pair.cookie, pair.refreshToken, config.bilibili.cookie, config.bilibili.refreshToken, config.platforms.xiaohongshuCookie]
      .flatMap(value => value ? [value, ...value.split(';').map(field => field.slice(field.indexOf('=') + 1).trim()).filter(Boolean)] : [])
      .sort((left, right) => right.length - left.length)
    let message = error instanceof Error ? error.message : 'Unknown error'
    for (const secret of secrets) message = message.replaceAll(secret, '[redacted]')
    message = message.replace(/https?:\/\/[^\s)]+/g, address => address.split(/[?#]/, 1)[0])
      .replace(/((?:cookie|authorization)\s*[:=]\s*).*/gi, '$1[redacted]')
      .replace(/((?:cookie|authorization|[\w-]*token|SESSDATA|bili_jct)\s*[:=]\s*)[^\s;,]+/gi, '$1[redacted]')
      .replace(/[\r\n]/g, ' ').slice(0, 500)
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    const label = typeof code === 'number' || typeof code === 'string' && /^[A-Z_]+$/.test(code) ? `; code=${code}` : ''
    log.warn(`${context}${label}; ${message}`)
  }

  const track = <T>(task: Promise<T>): Promise<T> => {
    active.add(task)
    void task.finally(() => active.delete(task)).catch(() => {})
    return task
  }

  function subscriptionBot(botId: string) {
    const bot = ctx.bots.get(botId)
    if (bot) return bot
    const alias = /^(luckylillia|ntqq):(.+)$/.exec(botId)
    if (!alias) return
    const other = ctx.bots.get(`${alias[1] === 'ntqq' ? 'luckylillia' : 'ntqq'}:${alias[2]}`)
    if (other?.status === onlineStatus) return other
  }

  const logSeenDirectoryFailure = (error: unknown) => logFailure('SubX seen directory write failed', error)

  async function pollQr(key: string) {
    const status = await auth.pollQr(key)
    if (status === 'success') {
      accountSource = Promise.resolve('qr')
      cards.clear()
    }
    return status
  }

  function allowed(link: LinkDescriptor, { platforms }: EffectiveConfig): boolean {
    if (link.type.startsWith('douyin')) return platforms.douyin
    if (link.type.startsWith('xhs')) return platforms.xiaohongshu
    return platforms.bilibili
  }

  async function card(link: LinkDescriptor): Promise<CardData> {
    const cached = cards.get(link.key)
    if (cached) return cached
    let pending = resolving.get(link.key)
    if (!pending) {
      pending = (async () => {
        const result = link.type.startsWith('douyin') || link.type.startsWith('xhs') ? await external.resolve(link) : await bili.resolve(link)
        cards.set(link.key, result)
        return result
      })().finally(() => { resolving.delete(link.key) })
      resolving.set(link.key, pending)
    }
    return pending
  }

  async function content(data: CardData, { rendering }: EffectiveConfig): Promise<h.Fragment> {
    try {
      const key = JSON.stringify(rendering)
      let renderer = renderers.get(key)
      if (!renderer) {
        renderer = new CardRenderer(http, rendering, ctx.storage, {
          onFailure: failure => log.warn(`SubX image load failed; ${JSON.stringify(failure)}`),
        })
        renderers.set(key, renderer)
      }
      const png = await renderer.render(data)
      controller.signal.throwIfAborted()
      return [h.image(png, 'image/png'), ...(data.url ? [h.text('\n' + data.url)] : [])]
    } catch (error) {
      controller.signal.throwIfAborted()
      await logFailure('Card rendering failed; using text fallback', error)
      if (data.sections) return h.text([data.title, data.description, ...data.sections.flatMap(section => [
        `${section.title}（${section.count}）`, ...section.items.map(item => `• ${item.title}${item.description ? ` · ${item.description}` : ''}`),
      ])].filter(Boolean).join('\n'))
      return h.text(formatText(data))
    }
  }

  async function sendCard(session: Session, data: CardData, effective: EffectiveConfig): Promise<void> {
    await session.send(await content(data, effective))
  }

  function mediaTask<T>(work: () => Promise<T>): Promise<T> {
    mediaTasks++
    return track(work().finally(() => { mediaTasks-- }))
  }

  async function videoId(id: string): Promise<string | undefined> {
    if (isBvid(id)) return id
    if (!/^av\d+$/i.test(id)) return
    const { cookie } = await credentials.get()
    const result = await http.json<{ code: number; data?: { bvid?: string } }>(`https://api.bilibili.com/x/web-interface/view?aid=${id.slice(2)}`, {
      allowedHosts: ['api.bilibili.com'], followRedirects: false,
      headers: { Referer: 'https://www.bilibili.com/', ...(cookie && { Cookie: cookie }) },
    })
    if (result.code !== 0 || !result.data?.bvid || !isBvid(result.data.bvid)) throw new Error('Bilibili AV video has no BV identifier')
    return result.data.bvid
  }

  function videoOptions(effective: EffectiveConfig) {
    const { maxDurationSeconds, resolution } = effective.download
    if (!maxDurationSeconds) throw new MediaDownloadError('DURATION_LIMIT', 'The configured video duration limit is zero')
    if (!maxFileSizeBytes) throw new MediaDownloadError('FILE_SIZE_LIMIT', 'The configured media file size limit is zero')
    return { enabled: true, resolution, maxDurationSeconds, signal: controller.signal }
  }

  async function downloadPage(session: Session, page: number, effective: EffectiveConfig, hint = false): Promise<void> {
    const key = sessionKey(session), options = videoOptions(effective)
    const recent = downloader.getRecentVideo(key)
    if (!recent) throw new MediaDownloadError('INVALID_PAGE', 'There is no recent video in this conversation')
    const result = recent.pages.length ? await downloader.downloadRecent(key, page, options)
      : await downloader.download({ ...options, channelKey: key, bvid: recent.bvid, pageIndex: page - 1 })
    try {
      controller.signal.throwIfAborted()
      await session.send(hint && recent.pages.some(part => part.page === 2)
        ? [videoElement(result.filePath), h.text('\n可用 /下载 P2 下载下一分 P。')] : videoElement(result.filePath))
    } finally { result.scheduleDelete() }
  }

  async function afterSend(session: Session, data: CardData, effective: EffectiveConfig): Promise<void> {
    const { download } = effective
    if (data.type === 'video' && !data.isInteractive) {
      const bvid = await videoId(data.id)
      if (!bvid) return
      controller.signal.throwIfAborted()
      downloader.recordRecentVideo(sessionKey(session), { bvid, title: data.title, pages: data.pages ?? [] })
      if (download.enabled) await downloadPage(session, 1, effective, true)
      return
    }
    if (!(download.douyinEnabled && data.type.startsWith('douyin') || download.xiaohongshuEnabled && data.type === 'xhs_video')
      || !download.maxDurationSeconds || !maxFileSizeBytes) return
    const result = await externalMedia.download(data, { maxDurationSeconds: download.maxDurationSeconds, signal: controller.signal })
    if (!result) return
    try {
      controller.signal.throwIfAborted()
      if (result.kind !== 'video' && result.failures.length) log.warn(`External media download omitted ${result.failures.length} item(s)`)
      const outgoing = result.kind === 'video' ? videoElement(result.filePath)
        : result.kind === 'images' ? result.filePaths.map(path => h.image(pathToFileURL(path).href))
          : result.groups.flatMap(group => [h.image(pathToFileURL(group.coverPath).href), videoElement(group.videoPath)])
      await session.send(outgoing)
    } finally { result.scheduleDelete() }
  }

  async function sendSubscriptionVideo(targets: readonly SubscriptionTarget[], event: SubscriptionEvent): Promise<SubscriptionTarget[]> {
    if (!event.videoBvid || !isBvid(event.videoBvid) || !maxFileSizeBytes || event.card.isInteractive) return []
    const failed = new Set<SubscriptionTarget>()
    const pending = new Map<string, { target: SubscriptionTarget; resolution: VideoResolution; maxDurationSeconds: number }>()
    for (const target of targets) {
      const { download } = await groups.effective(config, target.channelId)
      if (!download.subscriptionVideoEnabled || !download.maxDurationSeconds || !groupEnabled(config, target.channelId)) continue
      if (!subscriptionBot(target.botId)) { failed.add(target); continue }
      pending.set(conversationKey(target.botId, false, target.channelId), { target, resolution: download.resolution, maxDurationSeconds: download.maxDurationSeconds })
    }
    const part = event.card.pages?.find(page => page.page === 1)
    let cap: VideoResolution = '1080p+'
    while (pending.size && !controller.signal.aborted) {
      const requests = [...pending.entries()].map(([channelKey, { resolution, maxDurationSeconds }]) => ({ channelKey, enabled: true,
        resolution: downloadResolutions[Math.min(downloadResolutions.indexOf(cap), downloadResolutions.indexOf(resolution))], maxDurationSeconds }))
      const requested = downloadResolutions[Math.max(...requests.map(({ resolution }) => downloadResolutions.indexOf(resolution)))]
      let next = getLowerResolutions(requested)[0]
      try {
        const result = await downloader.downloadForGroups(event.videoBvid, 0, requests, {
          cid: part?.cid, durationSeconds: part?.duration ?? (event.card.pages?.length === 1 ? event.videoDuration : undefined), signal: controller.signal,
        })
        if (!result) break
        try {
          next = getLowerResolutions(result.resolution)[0]
          for (const [key, entry] of pending) if (entry.maxDurationSeconds < result.durationSeconds) pending.delete(key)
          for (const { channelKey } of result.targets) {
            if (controller.signal.aborted) break
            const { target } = pending.get(channelKey)!
            const bot = subscriptionBot(target.botId)
            if (!bot) { failed.add(target); pending.delete(channelKey); continue }
            try {
              await bot.sendMessage(target.channelId, videoElement(result.filePath))
              pending.delete(channelKey)
            } catch (error) {
              if (!controller.signal.aborted) await logFailure('Subscription video upload failed', error)
            }
          }
        } finally { result.scheduleDelete() }
      } catch (error) {
        if (controller.signal.aborted) break
        if (error instanceof MediaDownloadError && error.code === 'DURATION_LIMIT') { pending.clear(); break }
        await logFailure('Subscription video download failed', error)
        if (!(error instanceof MediaDownloadError) || !['FILE_SIZE_LIMIT', 'NO_STREAMS', 'FFMPEG_FAILED', 'INVALID_MEDIA'].includes(error.code)) break
      }
      if (!next) break
      cap = next
    }
    return [...failed, ...[...pending.values()].map(({ target }) => target)]
  }

  const scheduler = new SubscriptionScheduler(store, bili, {
    log, signal: controller.signal,
    enabled: target => config.subscription.enabled && config.platforms.bilibili && groupEnabled(config, target.channelId),
    send: async (target, event) => {
      const bot = subscriptionBot(target.botId)
      if (!bot) throw new Error('Subscription bot unavailable')
      const outgoing = await content(event.card, await groups.effective(config, target.channelId))
      controller.signal.throwIfAborted()
      await bot.sendMessage(target.channelId, outgoing)
    },
    sendVideo: (targets, event) => mediaTask(() => sendSubscriptionVideo(targets, event)),
  })

  function pause(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const clean = () => controller.signal.removeEventListener('abort', abort)
      const cancel = ctx.timeout(() => { clean(); resolve() }, ms)
      const abort = () => { cancel(); clean(); reject(new Error('Plugin unloaded')) }
      controller.signal.addEventListener('abort', abort, { once: true })
      if (controller.signal.aborted) abort()
    })
  }

  async function login(session: Session): Promise<void> {
    if (loginTask) { await session.send(h.text('已有扫码登录正在进行，请等待完成或超时。')); return }
    loginTask = track((async () => {
      try {
        const qr = await auth.generateQr()
        const png = await renderQr(qr.url)
        controller.signal.throwIfAborted()
        await session.send([h.text('请使用 B站 App 扫码；二维码 3 分钟内有效。\n'), h.image(png, 'image/png')])
        const expires = Date.now() + 180_000
        let notified = false
        while (Date.now() < expires && !controller.signal.aborted) {
          await pause(3000)
          const status = await pollQr(qr.key)
          controller.signal.throwIfAborted()
          if (status === 'success') { await session.send(h.text('B站登录成功，凭据已安全保存到插件数据目录。')); return }
          if (status === 'expired') break
          if (status === 'scanned' && !notified) { notified = true; await session.send(h.text('已扫码，请在手机上确认登录。')) }
        }
        if (!controller.signal.aborted) await session.send(h.text('二维码已过期，请重新发送 /登录B站。'))
      } catch {
        if (!controller.signal.aborted) {
          log.warn('QR login failed; credentials unchanged unless login was confirmed')
          await session.send(h.text('登录失败，请稍后重试。'))
        }
      }
    })()).finally(() => { loginTask = undefined })
    await loginTask
  }

  const subscriptions = {
    store, resolve: (text: string) => links.resolveText(text), card,
    feed: (kind: SubscriptionSource['kind'], id: string) => kind === 'user' ? bili.userFeed(id, {}) : bili.bangumiFeed(id, {}),
  }
  const cleanup = {
    get activeTasks() { return Math.max(mediaTasks, downloader.workspace.activeTasksCount) },
    getDownloadStats: () => downloader.workspace.getDownloadStats(),
    cleanDownloads: (): Promise<CleanDownloadsResult> => mediaTasks ? Promise.resolve({ status: 'busy', activeTasksCount: mediaTasks })
      : downloader.workspace.cleanDownloads(),
  }
  registerCommands(ctx, config, {
    ...subscriptions, groups, sendCard, login, getAccountInfo: () => bili.getAccountInfo(), signal: controller.signal,
    recentVideo: session => downloader.getRecentVideo(sessionKey(session)),
    downloadPage: (session, page, effective) => mediaTask(() => downloadPage(session, page, effective)),
    downloadStats: cleanup.getDownloadStats,
    cleanDownloads: cleanup.cleanDownloads,
  })

  ctx.inject(['webuiServer'], (subCtx) => {
    const handler = createWebuiHandler(ctx, config, {
      ...subscriptions, groups, bili, cleanup, signal: controller.signal, generateQr: () => auth.generateQr(), pollQr,
      accountSource: () => accountSource, seenDirectory, subscriptionBot,
      logFailure: error => logFailure('SubX WebUI request failed', error),
    })
    subCtx.webuiServer.route('/api/subx', { fetch: request => track(handler.fetch(request)) })
  })

  const refresh = (): Promise<void> => {
    if (refreshTask) return refreshTask
    refreshTask = track(auth.refresh().catch(() => { if (!controller.signal.aborted) log.warn('Credential refresh failed; will retry later') }))
      .finally(() => { refreshTask = undefined })
    return refreshTask
  }
  const cancelRefresh = ctx.interval(() => { void refresh() }, 60 * 60 * 1000)
  const cancelPoll = ctx.interval(() => { void track(scheduler.tick()) }, config.subscription.checkIntervalSeconds * 1000)
  void refresh()

  ctx.on('bot/event', session => {
    if (session.type !== 'guild-added' || session.isDirect || controller.signal.aborted) return
    const { guild, channel } = session.event
    const groupId = guild?.id ?? channel?.id
    if (!isGroupScopedId(groupId)) return
    void seenDirectory.recordGroup(session.bot.sid, groupId, guild?.name ?? channel?.name, guild?.avatar)
      .catch(logSeenDirectoryFailure)
  })

  ctx.on('bot/message', async (session, next) => {
    const { bot: { sid: botId }, channelId, userId, isDirect, event } = session
    if (!controller.signal.aborted && !isDirect && isGroupScopedId(channelId)) {
      const user = event.user ?? event.member?.user
      const group = seenDirectory.recordGroup(botId, channelId, event.guild?.name ?? event.channel?.name, event.guild?.avatar)
      const member = userId && seenDirectory.recordMember(botId, channelId, userId, event.member?.nick ?? user?.name, {
        nick: event.member?.nick ?? user?.nick, userName: user?.name, avatar: user?.avatar,
      })
      void Promise.all([group, member]).catch(logSeenDirectoryFailure)
    }
    if (!session.isDirect && session.channelId && session.userId && subxCommandPattern.test(session.stripped.content)) {
      const effective = await groups.effective(config, session.channelId)
      if (effective.blacklistedUsers.includes(session.userId)) return
    }
    return next()
  }, { prepend: true })

  ctx.on('bot/message', async (session, next) => {
    if (!session.channelId || session.userId === session.selfId || !session.isDirect && !groupEnabled(config, session.channelId)) return next()
    const input = messageInput(session)
    if (subxCommandPattern.test(input)) return next()
    await track((async () => {
      try {
        const effective = await groups.effective(config, session.isDirect ? undefined : session.channelId)
        if (effective.blacklistedUsers.includes(session.userId ?? '')) return
        const found = (await links.resolveText(input)).filter(link => allowed(link, effective)).slice(0, 5)
        for (const link of found) {
          controller.signal.throwIfAborted()
          const key = JSON.stringify([sessionKey(session), link.key])
          if (sending.has(key) || effective.cacheDuration > 0 && Date.now() - (cooldown.get(key) ?? -Infinity) < effective.cacheDuration * 1000) continue
          sending.add(key)
          try {
            const data = await card(link).catch(async error => {
              controller.signal.throwIfAborted()
              await logFailure(`Link preview failed (${link.type})`, error)
              return undefined
            })
            controller.signal.throwIfAborted()
            if (data) await sendCard(session, data, effective)
            else await session.send(h.text(`获取信息失败，已降级为文本链接：\n${link.url}`))
            if (effective.cacheDuration > 0) cooldown.set(key, Date.now())
            if (data) void mediaTask(() => afterSend(session, data, effective)).catch(error => {
              if (!controller.signal.aborted) void logFailure('Preview media delivery failed', error)
            })
          } catch (error) {
            if (!controller.signal.aborted) await logFailure(`Link preview failed (${link.type}); no cooldown applied`, error)
          } finally { sending.delete(key) }
        }
      } catch (error) {
        if (!controller.signal.aborted) await logFailure('Message link resolution failed', error)
      }
    })())
    return next()
  })

  ctx.effect(() => async () => {
    controller.abort()
    cancelRefresh()
    cancelPoll()
    await scheduler.stop()
    await Promise.allSettled([...active])
    await downloader.stop()
    await credentials.settled()
    await groups.settled()
    await seenDirectory.settled().catch(logSeenDirectoryFailure)
    cooldown.clear()
    cards.clear()
    renderers.clear()
    resolving.clear()
    sending.clear()
  })
}
