import { createElement as h, useCallback, useState } from 'react'
import { usePluginContext } from '@luckylillia-dev/plugin-sdk/webui'
import { qqOrOpenIdPattern } from './logic.js'
import { MemberPicker, botLabel, selectSubXBot, useBotGroups, useSubXBots } from './selectors.js'
import { styles } from './styles.js'
import type { MemberTarget, Settings, SettingsProps, Subscription, SubscriptionKind } from './types.js'
import { Badge, Button, Card, GlobalSave, Notice, ResourceStatus, SelectField, TextField, ToggleRow, errorMessage, useResource } from './ui.js'

const subscriptionKinds = [{ value: 'user', label: 'UP 主' }, { value: 'bangumi', label: '番剧' }] as const
const manualOption = Symbol('manual group')
const adminModes = [{ value: 'host', label: '沿用宿主管理员（空名单）' }, { value: 'custom', label: '指定管理员名单' }] as const
const pauseLabels: Record<string, string> = {
  '订阅轮询已关闭': '轮询关闭', '该群已禁用 SubX': '群已停用', '机器人离线': 'Bot 离线', 'B 站解析已关闭': 'B 站解析关闭',
}

function PollingSettings({ config, applied, memberTarget }: SettingsProps & { memberTarget?: MemberTarget }) {
  const [customSince, setCustomSince] = useState<Settings | null>(null)
  const { subscription } = config.value
  const custom = Boolean(subscription.adminUsers.length) || customSince === applied
  const update = (next: Partial<typeof subscription>) => config.setValue({ ...config.value, subscription: { ...subscription, ...next } })

  return h(Card, { title: '轮询与聊天指令权限' },
    h(ToggleRow, { label: '启用订阅轮询', value: subscription.enabled, disabled: config.saving, onChange: enabled => update({ enabled }) }),
    h('div', { style: { ...styles.fields, alignItems: 'start' } },
      h(TextField, { label: '轮询间隔（秒）', type: 'number', min: 30, max: 86400, disabled: config.saving,
        hint: '30–86400 秒', value: subscription.checkIntervalSeconds ? String(subscription.checkIntervalSeconds) : '',
        onChange: next => update({ checkIntervalSeconds: Number(next) }) }),
      h(SelectField<typeof adminModes[number]['value']>, {
        label: '聊天指令管理员', value: custom ? 'custom' : 'host', options: adminModes, disabled: config.saving,
        onChange: mode => { setCustomSince(mode === 'custom' ? applied : null); if (mode === 'host') update({ adminUsers: [] }) },
      }),
    ),
    custom && h(MemberPicker, {
      target: memberTarget, ids: subscription.adminUsers, disabled: config.saving,
      onChange: adminUsers => { setCustomSince(applied); update({ adminUsers }) },
    }),
    custom && !memberTarget && h('p', { style: styles.muted }, '在添加订阅区选群后，可从该群挑选管理员。'),
    custom && !subscription.adminUsers.length && h(Notice, { children: '名单为空时，保存后将沿用宿主管理员。' }),
    config.errors['subscription.checkIntervalSeconds'] && h(Notice, { error: true, children: config.errors['subscription.checkIntervalSeconds'] }),
    h(GlobalSave, { config }),
  )
}

export function SubscriptionsPage({ config, applied }: SettingsProps) {
  const ctx = usePluginContext()
  const bots = useSubXBots()
  const [bot, setBot] = useState('')
  const [group, setGroup] = useState<string | typeof manualOption>('')
  const [manualGroup, setManualGroup] = useState('')
  const [botFilter, setBotFilter] = useState('')
  const [groupFilter, setGroupFilter] = useState('')
  const [kind, setKind] = useState<SubscriptionKind>('user')
  const [target, setTarget] = useState('')
  const [action, setAction] = useState('')
  const [error, setError] = useState('')
  const currentBot = selectSubXBot(bots.bots, bot)
  const botId = currentBot?.sid ?? ''
  const directory = useBotGroups(botId, currentBot?.status)
  const groups = directory.data?.groups ?? []
  const groupNames = new Map(groups.map(({ id, name }) => [id, name || id]))
  const botNames = new Map(bots.bots.map(item => [item.sid, botLabel(item)]))
  const groupOptions = [...groupNames].map(([value, label]) => ({ value, label: label === value ? value : `${label}（${value}）` }))
  const channelId = group === manualOption ? manualGroup.trim() : groupNames.has(group) ? group : ''
  const statusKey = JSON.stringify(bots.bots.map(({ sid, status }) => [sid, status]))
  const load = useCallback(() => ctx.api<{ items: Subscription[] }>('/api/subx/subscriptions'), [ctx, statusKey, applied])
  const resource = useResource(load)
  const items = resource.data?.items ?? []
  const botOptions = [...new Set([...botNames.keys(), ...items.map(item => item.botId), ...[botFilter].filter(Boolean)])]
  const filtered = items.filter(item => !botFilter || item.botId === botFilter)
  const filterGroups = [...new Set([...filtered.map(item => item.channelId), ...[groupFilter].filter(Boolean)])]
  const visible = filtered.filter(item => !groupFilter || item.channelId === groupFilter)
  const disabled = Boolean(action)
  const memberTarget = botId && typeof group === 'string' && channelId ? { botId, groupId: channelId } : undefined

  function selectBot(value: string) {
    setBot(value)
    setGroup('')
    setManualGroup('')
    setError('')
  }

  async function add(event: { preventDefault(): void }) {
    event.preventDefault()
    if (disabled || !botId || !channelId || !target.trim()) return
    if (group === manualOption && !qqOrOpenIdPattern.test(channelId)) return setError('请输入有效的群号或官方 OpenID。')
    setAction('add')
    setError('')
    try {
      const result = await ctx.api<{ added: boolean; label: string }>('/api/subx/subscriptions', {
        method: 'POST', body: { botId, channelId, kind, target: target.trim() },
      })
      ctx.toast(result.added ? `已订阅 ${result.label}。` : '该群已订阅此对象。', result.added ? 'success' : 'warning')
      if (result.added) setTarget('')
      setBotFilter(botId)
      setGroupFilter(channelId)
      resource.reload()
      directory.reload()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setAction('')
    }
  }

  async function remove(item: Subscription, key: string) {
    setAction(key)
    const { botId, channelId, kind, id } = item
    try {
      const result = await ctx.api<{ removed: boolean }>('/api/subx/subscriptions', {
        method: 'DELETE', body: { botId, channelId, kind, id },
      })
      ctx.toast(result.removed ? `已取消订阅 ${item.label}。` : '该订阅已不存在。', result.removed ? 'success' : 'warning')
      resource.reload()
    } catch (reason) {
      ctx.toast(`取消订阅失败：${errorMessage(reason)}`, 'error')
    } finally {
      setAction('')
    }
  }

  return h('div', { style: styles.stack },
    h(Card, { title: '添加订阅' },
      h('form', { onSubmit: add, style: styles.stack },
        h(ResourceStatus, bots),
        h('div', { style: styles.fields },
          h(SelectField<string>, { label: 'Bot', value: botId, options: bots.bots.map(item => ({ value: item.sid, label: botLabel(item) })),
            placeholder: bots.bots.length ? '选择 Bot' : '没有可选 Bot', disabled, onChange: selectBot }),
          h(SelectField<string | typeof manualOption>, { label: 'QQ群', value: group,
            options: botId ? [...groupOptions, { value: manualOption, label: '手动输入群号/OpenID' }] : [],
            disabled: disabled || directory.loading, onChange: value => { setBot(botId); setGroup(value); setError('') },
            placeholder: directory.loading ? '正在加载群…' : '选择群' }),
          group === manualOption && h(TextField, { label: '群号或官方 OpenID', value: manualGroup,
            onChange: value => { setManualGroup(value); setError('') }, disabled, required: true }),
          h(SelectField<SubscriptionKind>, { label: '订阅类型', value: kind, options: subscriptionKinds, onChange: setKind, disabled }),
        ),
        h(ResourceStatus, directory),
        directory.data?.message && h(Notice, { children: directory.data.message }),
        h(TextField, { label: '订阅对象', value: target, onChange: setTarget, disabled, required: true,
          placeholder: kind === 'user' ? 'UID、B 站空间链接或短链' : 'ss / md / ep、番剧链接或短链' }),
        error && h(Notice, { error: true, children: error }),
        h('div', { style: styles.row }, h(Button, { active: true, type: 'submit', disabled: disabled || !botId || !channelId || !target.trim(),
          children: action === 'add' ? '正在添加…' : '添加订阅' })),
      ),
    ),
    h(Card, { title: '订阅列表' },
      h('div', { style: styles.fields },
        h(SelectField<string>, { label: '按 Bot 筛选', value: botFilter, options: [{ value: '', label: '全部 Bot' },
          ...botOptions.map(value => ({ value, label: botNames.get(value) ?? value }))],
          onChange: value => { setBotFilter(value); setGroupFilter('') } }),
        h(SelectField<string>, { label: '按群筛选', value: groupFilter, options: [{ value: '', label: '全部群' },
          ...filterGroups.map(value => ({ value, label: botFilter === botId ? groupNames.get(value) ?? value : value }))],
          disabled: !filterGroups.length, onChange: setGroupFilter }),
      ),
      h(ResourceStatus, resource),
      resource.data && h('span', { style: styles.muted }, `${visible.length} 条订阅`),
      visible.length > 0 && h('ul', { style: { ...styles.stack, gap: 12, listStyle: 'none', padding: 0, margin: 0 } },
        ...visible.map(item => {
          const key = JSON.stringify([item.botId, item.channelId, item.kind, item.id])
          return h('li', { key, style: { ...styles.between, ...styles.divider } },
            h('div', { style: { ...styles.stack, gap: 5, overflowWrap: 'anywhere' } },
              h('div', { style: styles.row },
                h(Badge, { children: item.kind === 'user' ? 'UP 主' : '番剧' }),
                h('strong', null, item.label || item.id),
                h('span', { style: styles.muted }, `${item.kind === 'user' ? 'UID' : 'ss'} ${item.id}`),
                item.pausedReason && h(Badge, { tone: 'warning', children: pauseLabels[item.pausedReason] ?? item.pausedReason }),
              ),
              h('span', { style: styles.muted }, `Bot ${botNames.get(item.botId) ?? item.botId} · 群 ${item.botId === botId ? groupNames.get(item.channelId) ?? item.channelId : item.channelId}`),
              h('span', { style: styles.muted }, `待重试：卡片 ${item.pendingCount} 条，视频 ${item.pendingVideoCount} 条`),
            ),
            h(Button, { disabled, onClick: () => remove(item, key), label: `取消订阅 ${item.label || item.id}`,
              children: action === key ? '正在取消…' : '取消订阅' }),
          )
        }),
      ),
      resource.data && !visible.length && h('p', { style: styles.muted }, '当前范围没有订阅。'),
    ),
    h(PollingSettings, { config, applied, memberTarget }),
  )
}
