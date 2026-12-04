import { h, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { Config, groupEnabled } from './config.js'
import { messageInput } from './message.js'
import { LruCache } from './core/cache.js'
import { SafeHttpClient } from './core/http.js'
import { LinkResolver } from './core/links.js'
import { ExternalClient } from './core/external.js'
import { BiliClient } from './core/bilibili/client.js'
import { CredentialStore } from './core/bilibili/credentials.js'
import { BiliAuth } from './core/bilibili/auth.js'
import { CardRenderer, renderQr, formatText } from './core/renderer/index.js'
import { SubscriptionStore } from './core/subscription/store.js'
import { SubscriptionScheduler } from './core/subscription/scheduler.js'
import { registerCommands } from './commands/index.js'
import type { CardData, HttpClient, HttpOptions, LinkDescriptor } from './types.js'

export { Config }
export const name = 'subx'
export const inject = ['bots', 'commands', 'http', 'timer']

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
  const renderer = new CardRenderer(http, config.rendering, ctx.storage)
  const store = new SubscriptionStore(ctx.storage)
  const cooldown = new LruCache<boolean>(5000, config.cacheDuration * 1000)
  const cards = new LruCache<CardData>(300, 30_000)
  const resolving = new Map<string, Promise<CardData>>()
  const sending = new Set<string>()
  const active = new Set<Promise<unknown>>()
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

  function allowed(link: LinkDescriptor): boolean {
    if (link.type.startsWith('douyin')) return config.platforms.douyin
    if (link.type.startsWith('xhs')) return config.platforms.xiaohongshu
    return config.platforms.bilibili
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

  async function content(data: CardData): Promise<h.Fragment> {
    try {
      const png = await renderer.render(data)
      controller.signal.throwIfAborted()
      return [h.image(png, 'image/png'), ...(data.url ? [h.text('\n' + data.url)] : [])]
    } catch {
      controller.signal.throwIfAborted()
      log.warn('Card rendering failed; using text fallback')
      return h.text(formatText(data))
    }
  }

  async function sendCard(session: Session, data: CardData): Promise<void> {
    await session.send(await content(data))
  }

  const scheduler = new SubscriptionScheduler(store, bili, {
    log, signal: controller.signal,
    enabled: target => config.subscription.enabled && config.platforms.bilibili && groupEnabled(config, target.channelId),
    send: async (target, event) => {
      const bot = ctx.bots.get(target.botId)
      if (!bot) throw new Error('Subscription bot unavailable')
      const outgoing = await content(event.card)
      controller.signal.throwIfAborted()
      await bot.sendMessage(target.channelId, outgoing)
    },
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
          const status = await auth.pollQr(qr.key)
          controller.signal.throwIfAborted()
          if (status === 'success') { cards.clear(); await session.send(h.text('B站登录成功，凭据已安全保存到插件数据目录。')); return }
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

  registerCommands(ctx, config, {
    store, resolve: text => links.resolveText(text), card, sendCard, login, isLoggedIn: () => bili.isLoggedIn(), signal: controller.signal,
    feed: (kind, id) => kind === 'user' ? bili.userFeed(id, {}) : bili.bangumiFeed(id, {}),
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

  ctx.on('bot/message', async (session, next) => {
    if (!session.channelId || session.userId === session.selfId || !session.isDirect && !groupEnabled(config, session.channelId)) return next()
    const input = messageInput(session)
    if (/^\s*\/?(?:登录B站|订阅用户|取消订阅番剧|取消订阅|订阅番剧|订阅列表|subx帮助|subx状态|subx_status)(?:\s|$)/.test(input)) return next()
    await track((async () => {
      try {
        const found = (await links.resolveText(input)).filter(allowed).slice(0, 5)
        for (const link of found) {
          controller.signal.throwIfAborted()
          const key = JSON.stringify([session.bot.sid, session.isDirect, session.channelId, link.key])
          if (sending.has(key) || config.cacheDuration > 0 && cooldown.get(key)) continue
          sending.add(key)
          try {
            await sendCard(session, await card(link))
            if (config.cacheDuration > 0) cooldown.set(key, true)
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
    await credentials.settled()
    cooldown.clear()
    cards.clear()
    resolving.clear()
    sending.clear()
  })
}
