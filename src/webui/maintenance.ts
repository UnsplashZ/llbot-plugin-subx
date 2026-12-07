import { createElement as h, useCallback, useEffect, useState } from 'react'
import { usePluginContext } from '@luckylillia-dev/plugin-sdk/webui'
import { formatBytes } from './logic.js'
import { styles } from './styles.js'
import { CardTheme } from './theme.js'
import type { Account, CleanResult, DownloadStats, LoginQr, QrStatus, Settings, SettingsProps } from './types.js'
import { Badge, Button, Card, GlobalSave, Notice, ResourceStatus, SelectField, TextField, ToggleRow, errorMessage, useResource } from './ui.js'

const qrMessages: Record<QrStatus, string> = {
  pending: '等待扫码', scanned: '已扫码，请在 B 站 App 确认登录', success: '登录成功', expired: '二维码已过期，请重新生成',
}
const accountSources: Record<Account['source'], string> = { qr: '扫码', config: '手动配置', none: '匿名' }
const platformNames = { bilibili: 'B 站', douyin: '抖音', xiaohongshu: '小红书' } as const
const probeOptions: readonly { value: Settings['linkResolver']['probeMode']; label: string }[] = [
  { value: 'smart', label: '智能探测（smart）' },
  { value: 'whitelist', label: '仅已知短链（whitelist）' },
  { value: 'all', label: '全部公开 URL（all）' },
]
const resolutionOptions: readonly { value: Settings['download']['resolution']; label: string }[] = [
  { value: '360p', label: '360p' },
  { value: '480p', label: '480p' },
  { value: '720p', label: '720p' },
  { value: '1080p', label: '1080p' },
  { value: '1080p+', label: '1080p+' },
]

function parseIntInRange(raw: string, fallback: number, min: number, max: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

function DownloadCache({ active }: { active: boolean }) {
  const ctx = usePluginContext()
  const load = useCallback(() => ctx.api<DownloadStats>('/api/subx/downloads'), [ctx])
  const resource = useResource(active ? load : null)
  const [cleaning, setCleaning] = useState(false)
  const stats = resource.data

  async function clean() {
    if (cleaning || !stats || stats.activeTasks > 0) return
    setCleaning(true)
    try {
      const result = await ctx.api<CleanResult>('/api/subx/downloads/clean', { method: 'POST' })
      if (result.cleaned) ctx.toast(`已清理 ${result.deletedFiles} 个文件，释放 ${formatBytes(result.freedBytes)}。`)
      else ctx.toast('有下载任务正在运行，请稍后再试。', 'warning')
      resource.reload()
    } catch (reason) {
      ctx.toast(`清理下载缓存失败：${errorMessage(reason)}`, 'error')
    } finally {
      setCleaning(false)
    }
  }

  return h('div', { style: { ...styles.stack, ...styles.divider, gap: 10 } },
    h(ResourceStatus, resource),
    stats && h('dl', { style: { ...styles.fields, margin: 0 } },
      ...[
        ['磁盘占用', formatBytes(stats.totalBytes)], ['缓存文件', `${stats.fileCount} 个`], ['进行中下载', `${stats.activeTasks} 个`],
      ].map(([label, value]) => h('div', { key: label, className: 'subx-metric' }, h('dt', null, label), h('dd', null, value))),
    ),
    h('div', { style: styles.row },
      h(Button, { disabled: cleaning || !stats || stats.activeTasks > 0, onClick: clean, children: cleaning ? '正在清理…' : '清理下载缓存' }),
      !resource.error && h(Button, { disabled: resource.loading || cleaning, onClick: resource.reload, children: '刷新缓存状态' }),
      stats && stats.activeTasks > 0 && h(Badge, { tone: 'warning', children: '下载进行中，暂不可清理' }),
    ),
  )
}

export function ParsingPage({ config, applied, active }: SettingsProps & { active: boolean }) {
  const { value, saving, setValue } = config
  const [domainInput, setDomainInput] = useState('')
  const { linkResolver, download } = value

  function setPlatform(platform: keyof typeof platformNames, enabled: boolean) {
    setValue({ ...value, platforms: { ...value.platforms, [platform]: enabled } })
  }
  function setResolver(patch: Partial<Settings['linkResolver']>) {
    setValue({ ...value, linkResolver: { ...linkResolver, ...patch } })
  }
  function setDownload(patch: Partial<Settings['download']>) {
    setValue({ ...value, download: { ...download, ...patch } })
  }
  function addIgnoredDomain() {
    const domain = domainInput.trim().toLowerCase()
    if (!domain) return
    if (!linkResolver.ignoredDomains.includes(domain)) {
      setResolver({ ignoredDomains: [...linkResolver.ignoredDomains, domain] })
    }
    setDomainInput('')
  }

  return h('div', { style: styles.stack },
    h(Card, { title: '链接与平台' },
      h('fieldset', { disabled: saving, style: { ...styles.fieldset, ...styles.stack } },
        h('div', { style: styles.fields }, ...(['bilibili', 'douyin', 'xiaohongshu'] as const).map(platform => h(ToggleRow, {
          key: platform, label: platformNames[platform], value: value.platforms[platform], onChange: enabled => setPlatform(platform, enabled),
        }))),
        h('div', { style: styles.fields },
          h(TextField, {
            label: '同链接冷却秒数（0 关闭）', type: 'number', value: String(value.cacheDuration),
            onChange: raw => setValue({ ...value, cacheDuration: parseIntInRange(raw, value.cacheDuration, 0, 86400) }),
          }),
          h(SelectField<Settings['linkResolver']['probeMode']>, {
            label: '短链探测模式', value: linkResolver.probeMode, options: probeOptions,
            disabled: saving, onChange: probeMode => setResolver({ probeMode }),
          }),
          h(TextField, {
            label: '重定向探测超时（毫秒）', type: 'number', value: String(linkResolver.timeoutMs),
            onChange: raw => setResolver({ timeoutMs: parseIntInRange(raw, linkResolver.timeoutMs, 500, 15000) }),
          }),
        ),
        h(ToggleRow, {
          label: '探测非平台直链的公开跳转', value: linkResolver.probeUnknownUrls,
          onChange: probeUnknownUrls => setResolver({ probeUnknownUrls }),
        }),
        h('div', { style: { ...styles.stack, gap: 8 } },
          h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 8, alignItems: 'end' } },
            h(TextField, {
              label: '忽略域名（含子域名）', value: domainInput, onChange: setDomainInput, placeholder: '例如 example.com',
            }),
            h(Button, { disabled: saving || !domainInput.trim(), onClick: addIgnoredDomain, children: '添加域名' }),
          ),
          linkResolver.ignoredDomains.length > 0 && h('div', { style: styles.row },
            ...linkResolver.ignoredDomains.map(domain => h('span', { key: domain, className: 'subx-badge' },
              domain,
              h('button', {
                type: 'button', className: 'subx-chip-remove', 'aria-label': `移除 ${domain}`, disabled: saving,
                onClick: () => setResolver({ ignoredDomains: linkResolver.ignoredDomains.filter(item => item !== domain) }),
              }, '×'),
            )),
          ),
        ),
      ),
    ),
    h(CardTheme, { config, applied }),
    h(Card, { title: '媒体下载与缓存维护' },
      h('fieldset', { disabled: saving, style: { ...styles.fieldset, ...styles.stack } },
        h('div', { style: styles.fields },
          h(ToggleRow, {
            label: '预览 B 站视频自动下载', value: download.enabled,
            onChange: enabled => setDownload({ enabled }),
          }),
          h(ToggleRow, {
            label: '自动下载抖音媒体', value: download.douyinEnabled,
            onChange: douyinEnabled => setDownload({ douyinEnabled }),
          }),
          h(ToggleRow, {
            label: '自动下载小红书视频', value: download.xiaohongshuEnabled,
            onChange: xiaohongshuEnabled => setDownload({ xiaohongshuEnabled }),
          }),
          h(ToggleRow, {
            label: '订阅推送同时发视频', value: download.subscriptionVideoEnabled,
            onChange: subscriptionVideoEnabled => setDownload({ subscriptionVideoEnabled }),
          }),
        ),
        h('div', { style: styles.fields },
          h(SelectField<Settings['download']['resolution']>, {
            label: '目标清晰度', value: download.resolution, options: resolutionOptions,
            disabled: saving, onChange: resolution => setDownload({ resolution }),
          }),
          h(TextField, {
            label: '最长时长（秒）', type: 'number', value: String(download.maxDurationSeconds),
            onChange: raw => setDownload({ maxDurationSeconds: parseIntInRange(raw, download.maxDurationSeconds, 0, 86400) }),
          }),
          h(TextField, {
            label: '单文件上限（MB）', type: 'number', value: String(download.maxFileSizeMb),
            onChange: raw => setDownload({ maxFileSizeMb: parseIntInRange(raw, download.maxFileSizeMb, 1, 2048) }),
          }),
          h(TextField, {
            label: '发送后延迟清理（秒）', type: 'number', value: String(download.autoDeleteSeconds),
            onChange: raw => setDownload({ autoDeleteSeconds: parseIntInRange(raw, download.autoDeleteSeconds, 0, 86400) }),
          }),
        ),
      ),
      h(DownloadCache, { active }),
      h(GlobalSave, { config }),
    ),
  )
}

function BilibiliLogin({ active, applied }: { active: boolean; applied: Settings['bilibili'] }) {
  const ctx = usePluginContext()
  const load = useCallback(() => ctx.api<Account>('/api/subx/account'), [ctx, applied])
  const resource = useResource(active ? load : null)
  const { data: account, reload } = resource
  const [qr, setQr] = useState<LoginQr | null>(null)
  const [status, setStatus] = useState<QrStatus>('pending')
  const [creating, setCreating] = useState(false)
  const [creationError, setCreationError] = useState('')
  const [pollError, setPollError] = useState('')
  const awaitingScan = status === 'pending' || status === 'scanned'

  useEffect(() => {
    if (!active || !qr || !awaitingScan || pollError || creating) return
    let current = true
    let timer = window.setTimeout(poll, 3000)

    async function poll() {
      try {
        const result = await ctx.api<{ status: QrStatus }>('/api/subx/bilibili/qr/poll', { method: 'POST', body: { key: qr!.key } })
        if (!current) return
        setStatus(result.status)
        if (result.status === 'success') reload()
        if (result.status === 'pending' || result.status === 'scanned') timer = window.setTimeout(poll, 3000)
      } catch (reason) {
        if (current) setPollError(`读取扫码状态失败：${errorMessage(reason)}`)
      }
    }

    return () => { current = false; window.clearTimeout(timer) }
  }, [active, ctx, qr, awaitingScan, creating, pollError, reload])

  async function generate() {
    setCreating(true)
    setCreationError('')
    try {
      const next = await ctx.api<LoginQr>('/api/subx/bilibili/qr', { method: 'POST' })
      setStatus('pending')
      setPollError('')
      setQr(next)
    } catch (reason) {
      setCreationError(`生成二维码失败：${errorMessage(reason)}`)
    } finally {
      setCreating(false)
    }
  }

  return h(Card, { title: 'B 站账号' },
    h(ResourceStatus, resource),
    account && h('div', { style: styles.row },
      h(Badge, { tone: account.loggedIn ? 'good' : 'warning', children: account.error ? '登录状态读取失败' : account.loggedIn ? '已登录' : '未登录' }),
      account.name && h('strong', { style: { overflowWrap: 'anywhere' } }, account.name),
      account.uid && h(Badge, { children: `UID ${account.uid}` }),
      h(Badge, { children: `凭据来源：${accountSources[account.source]}` }),
    ),
    h('div', { style: styles.row },
      h(Button, { active: true, disabled: creating, onClick: generate, children: creating ? '正在生成…' : '生成登录二维码' }),
      !resource.error && h(Button, { disabled: resource.loading, onClick: reload, children: '刷新账号状态' }),
    ),
    creationError && h(Notice, { error: true, children: creationError }),
    qr && h(Notice, { children: qrMessages[status] }),
    qr && awaitingScan && h('div', { style: styles.stack },
      h('img', { src: qr.qrDataUrl, width: 184, height: 184, alt: '用 B 站 App 扫码并确认登录',
        style: { maxWidth: '100%', height: 'auto', background: '#fff', borderRadius: 12 } }),
      h('p', { style: styles.muted }, '使用 B 站 App 扫码并在手机上确认。'),
    ),
    pollError && h('div', { style: styles.row }, h(Notice, { error: true, children: pollError }),
      h(Button, { onClick: () => setPollError(''), disabled: creating, children: '重试读取扫码状态' })),
  )
}

export function AccountsPage({ config, applied, active }: SettingsProps & { active: boolean }) {
  const cookie = config.value.platforms.xiaohongshuCookie ?? ''
  const stored = Boolean(applied.platforms.xiaohongshuCookie)
  const [clearRequestedFrom, setClearRequestedFrom] = useState<Settings | null>(null)
  const clearing = !cookie && clearRequestedFrom === applied
  const updateCookie = (value: string) => config.setValue({ ...config.value, platforms: { ...config.value.platforms, xiaohongshuCookie: value } })
  function clearCookie() {
    config.clearSecret('platforms.xiaohongshuCookie')
    setClearRequestedFrom(applied)
    updateCookie('')
  }

  return h('div', { style: styles.stack },
    h(BilibiliLogin, { active, applied: applied.bilibili }),
    h(Card, { title: '小红书登录态（Cookie）' },
      h('div', { style: styles.row }, h(Badge, { tone: stored ? 'good' : undefined, children: stored ? '已配置' : '未配置' }),
        clearing && h(Badge, { tone: 'warning', children: '保存后清除 Cookie' })),
      h(TextField, { label: '小红书 Cookie', type: 'password', value: cookie === '********' ? '' : cookie, autoComplete: 'off', disabled: config.saving,
        placeholder: stored ? '输入新 Cookie 后保存' : '粘贴 Cookie', onChange: updateCookie }),
      config.errors['platforms.xiaohongshuCookie'] && h(Notice, { error: true, children: config.errors['platforms.xiaohongshuCookie'] }),
      h('div', { style: styles.row }, h(Button, { disabled: config.saving || clearing || (!stored && !cookie), onClick: clearCookie, children: '清除 Cookie' })),
      h(GlobalSave, { config }),
    ),
  )
}
