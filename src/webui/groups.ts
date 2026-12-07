import { createElement as h, useCallback, useEffect, useState } from 'react'
import { usePluginContext } from '@luckylillia-dev/plugin-sdk/webui'
import { GroupEditor } from './groupEditor.js'
import { filterGroups, groupIsEnabled, normalizeGroupConfig } from './logic.js'
import { Avatar, ManualId, SelectionTags, botPlatform, botStatus, selectSubXBot, useBotGroups, useSubXBots } from './selectors.js'
import { styles } from './styles.js'
import type { BotSummary, GroupConfig, GroupDetails, GroupSummary, Settings, SettingsProps } from './types.js'
import { Badge, Button, Card, Notice, ResourceStatus, TextField, errorMessage, useResource } from './ui.js'

type DirectoryGroup = Pick<GroupSummary, 'id' | 'name' | 'avatar' | 'hasOverride'>

function GroupName({ group }: { group: DirectoryGroup }) {
  const name = group.name || `群 ${group.id}`
  return h('span', { style: { display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 } },
    h(Avatar, { name: group.name || group.id, src: group.avatar }),
    h('span', { style: { display: 'grid', gap: 2, minWidth: 0, overflowWrap: 'anywhere' } },
      h('strong', null, name), group.name && h('span', { style: styles.muted }, group.id),
    ),
  )
}

function BotSwitcher({ bots, botId, onChange }: {
  bots: BotSummary[]; botId: string; onChange: (id: string) => void
}) {
  return h('div', { className: 'subx-bot-switcher', role: 'group', 'aria-label': '切换 Bot' }, ...bots.map(bot => {
    const name = bot.name || bot.selfId
    return h('button', {
      key: bot.sid, type: 'button', className: 'subx-button subx-bot', 'aria-pressed': bot.sid === botId, onClick: () => onChange(bot.sid),
    }, h(Avatar, { name, src: bot.avatar }), h('span', null,
      h('strong', null, name), h('small', { style: { ...styles.muted, fontSize: 11 } }, `${botPlatform(bot)} · ${botStatus(bot)}`),
    ))
  }))
}

function GroupRow({ group, enabled, selected, saving, onToggleEnabled, onSelect }: {
  group: DirectoryGroup; enabled: boolean; selected: boolean; saving: boolean
  onToggleEnabled: (nextEnabled: boolean) => void; onSelect: () => void
}) {
  const name = group.name ? `${group.name}（${group.id}）` : `群 ${group.id}`
  return h('li', { className: 'subx-choice subx-group-row', 'data-selected': selected },
    h('label', { className: 'subx-group-check' }, h('input', {
      type: 'checkbox', checked: enabled, disabled: saving, 'aria-label': `${enabled ? '禁用' : '启用'} ${name}`,
      onChange: (event: { currentTarget: HTMLInputElement }) => onToggleEnabled(event.currentTarget.checked),
    })),
    h('button', { type: 'button', className: 'subx-group-open', 'aria-pressed': selected, onClick: onSelect },
      h(GroupName, { group }),
      h('span', { className: 'subx-group-status' },
        h(Badge, { tone: enabled ? 'good' : undefined, children: enabled ? '已启用' : '已禁用' }),
        group.hasOverride && h(Badge, { children: '自定义' }),
      ),
      h('span', { className: 'subx-group-action' }, '配置'),
    ),
  )
}

function GroupOverrideForm({ groupId, source, knownOverride, applied, botId, onSaved, onReload }: {
  groupId: string; source: GroupDetails; knownOverride: boolean; applied: Settings; botId?: string
  onSaved: (override: GroupConfig | null) => void; onReload: () => void
}) {
  const ctx = usePluginContext()
  const [saved, setSaved] = useState(source)
  const [draft, setDraft] = useState<GroupConfig>(source.override ?? {})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  async function save(reset: boolean) {
    if (busy || conflict) return
    setBusy(true)
    setError('')
    const path = `/api/subx/groups/${encodeURIComponent(groupId)}`
    try {
      const response = await ctx.fetch(reset ? `${path}?revision=${encodeURIComponent(saved.revision)}` : path, reset
        ? { method: 'DELETE' }
        : { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ override: normalizeGroupConfig(draft), revision: saved.revision }) },
      )
      if (response.status === 409) {
        setConflict(true)
        return setError('群配置已在别处更新。重新加载后可编辑最新配置，当前草稿将被替换。')
      }
      const body = await response.json() as { success: true; data: GroupSnapshot } | { success: false; message?: string }
      if (!body.success) throw new Error(body.message || `群配置更新失败（HTTP ${response.status}）`)
      const updated = { revision: body.data.revision, override: groupOverride(body.data, groupId) }
      setSaved(updated)
      setDraft(updated.override ?? {})
      onSaved(updated.override)
      ctx.toast(reset ? '已恢复全局默认。' : '已保存群配置。')
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  return h('form', { style: styles.stack, onSubmit: (event: { preventDefault(): void }) => { event.preventDefault(); void save(false) } },
    h(GroupEditor, { draft, disabled: busy || conflict, onChange: setDraft, applied, target: botId ? { botId, groupId } : undefined }),
    error && h(Notice, { error: true, children: error }),
    h('div', { style: { ...styles.row, ...styles.divider } },
      h(Button, { active: true, type: 'submit', disabled: busy || conflict, children: busy ? '正在更新…' : '保存群配置' }),
      h(Button, { onClick: () => save(true), disabled: busy || conflict || !knownOverride, children: '恢复默认' }),
      conflict && h(Button, { onClick: onReload, children: '重新加载群配置' }),
    ),
  )
}

interface GroupSnapshot { groups: Record<string, GroupConfig>; revision: number }

function groupOverride(snapshot: GroupSnapshot, id: string): GroupConfig | null {
  return Object.hasOwn(snapshot.groups, id) ? snapshot.groups[id] : null
}

function SelectedGroup({ groupId, name, botId, applied, refreshDirectory, onOverride }: {
  groupId: string; name?: string; botId?: string; applied: Settings; refreshDirectory: () => void
  onOverride: (id: string, hasOverride: boolean) => void
}) {
  const ctx = usePluginContext()
  const load = useCallback(() => ctx.api<GroupSnapshot>('/api/subx/groups'), [ctx])
  const resource = useResource(load)
  const [localOverride, setLocalOverride] = useState<boolean | null>(null)
  const [remark, setRemark] = useState(name ?? '')
  const [savingRemark, setSavingRemark] = useState(false)
  const override = resource.data && groupOverride(resource.data, groupId)
  const hasOverride = localOverride ?? Boolean(override)
  useEffect(() => {
    setRemark(name ?? '')
  }, [groupId, name])
  useEffect(() => {
    if (resource.data) onOverride(groupId, Boolean(override))
  }, [resource.data, override, groupId, onOverride])

  async function saveRemark() {
    if (!botId || savingRemark) return
    setSavingRemark(true)
    try {
      await ctx.api(`/api/subx/bots/${encodeURIComponent(botId)}/groups/${encodeURIComponent(groupId)}`, {
        method: 'PATCH', body: { name: remark.trim() },
      })
      ctx.toast(remark.trim() ? '已保存群备注名。' : '已清除群备注名。')
      refreshDirectory()
    } catch (reason) {
      ctx.toast(`保存群备注名失败：${errorMessage(reason)}`, 'error')
    } finally {
      setSavingRemark(false)
    }
  }

  return h(Card, { title: '分群精细覆盖' },
    h('div', { style: styles.row }, h('strong', null, name || `群 ${groupId}`), name && h(Badge, { children: groupId }),
      resource.data && h(Badge, { children: hasOverride ? '已自定义' : '继承全局' })),
    botId && h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 8, alignItems: 'end' } },
      h(TextField, { label: '群备注名（便于识别官方 OpenID）', value: remark, onChange: setRemark, placeholder: '例如：测试群', disabled: savingRemark }),
      h(Button, { disabled: savingRemark || remark.trim() === (name ?? '').trim(), onClick: saveRemark, children: savingRemark ? '保存中…' : '保存备注' }),
    ),
    h(ResourceStatus, resource),
    resource.data && h(GroupOverrideForm, {
      groupId, botId, source: { override, revision: resource.data.revision }, knownOverride: hasOverride, applied,
      onSaved: value => { setLocalOverride(Boolean(value)); onOverride(groupId, Boolean(value)); refreshDirectory() },
      onReload: () => { setLocalOverride(null); resource.reload(); refreshDirectory() },
    }),
  )
}

export function GroupsPage({ config, applied, active }: SettingsProps & { active: boolean }) {
  const bots = useSubXBots()
  const [bot, setBot] = useState('')
  const [search, setSearch] = useState('')
  const [selection, setSelection] = useState<{ botId: string; id: string } | null>(null)
  const [manualIds, setManualIds] = useState<Record<string, string[]>>({})
  const [knownOverrides, setKnownOverrides] = useState<Record<string, boolean>>({})
  const currentBot = selectSubXBot(bots.bots, bot)
  const botId = currentBot?.sid ?? ''
  const selected = selection?.botId === botId ? selection.id : undefined
  const directory = useBotGroups(active ? botId : '', currentBot?.status)
  const manual = Object.hasOwn(manualIds, botId) ? manualIds[botId] : []
  const groups = new Map<string, DirectoryGroup>(directory.data?.groups.map(group => [group.id, group]))
  for (const id of manual) {
    if (!groups.has(id)) groups.set(id, { id, hasOverride: Object.hasOwn(knownOverrides, id) && knownOverrides[id] })
  }
  const { value, saving } = config
  const { enabledGroups, disabledGroups } = value
  const activeEnabled = enabledGroups.filter(id => !disabledGroups.includes(id))
  const matchesCurrentPlatform = (id: string) => {
    if (!currentBot) return true
    if (currentBot.platform === 'qq') return !/^\d{1,20}$/.test(id)
    if (currentBot.platform === 'ntqq' || currentBot.platform === 'luckylillia') return /^\d{1,20}$/.test(id)
    return true
  }
  const outside = activeEnabled.filter(id => !groups.has(id) && matchesCurrentPlatform(id))
  const visible = filterGroups([...groups.values()], search)
  const selectedGroup = selected ? groups.get(selected) : undefined
  const onOverride = useCallback((id: string, hasOverride: boolean) => {
    setKnownOverrides(previous => previous[id] === hasOverride ? previous : { ...previous, [id]: hasOverride })
  }, [])

  function setEnabledIds(next: string[]) {
    const unique = [...new Set(next.map(id => id.trim()).filter(Boolean))]
    config.setValue({ ...value, enabledGroups: unique, disabledGroups: [] })
  }

  function selectGroup(id: string) {
    setBot(botId)
    setSelection({ botId, id })
  }

  function addManualGroup(id: string) {
    if (!groups.has(id)) setManualIds({ ...manualIds, [botId]: [...manual, id] })
    setSearch('')
    selectGroup(id)
  }

  function chooseBot(id: string) {
    setBot(id)
    if (id !== botId) {
      setSelection(null)
      setSearch('')
    }
  }

  const emptyMessage = currentBot?.platform === 'qq'
    ? 'QQ 官方机器人受平台限制无法主动拉取群列表；在群内 @机器人 发一次消息后会自动出现在此处，也可手动添加 OpenID。'
    : directory.data?.message || '当前没有可用群，可手动添加群号或 OpenID。'

  return h('div', { style: styles.stack },
    h('section', { 'aria-label': '群管理工具栏', style: styles.card, className: 'subx-group-toolbar' },
      h(ResourceStatus, bots),
      bots.bots.length > 0 && h(BotSwitcher, { bots: bots.bots, botId, onChange: chooseBot }),
      h('div', { className: 'subx-group-controls' },
        h(TextField, { label: '搜索群', type: 'search', value: search, onChange: setSearch, placeholder: '群名、群号或 OpenID' }),
        h(Button, { active: true, disabled: saving, onClick: () => config.save(), children: saving ? '正在保存…' : '保存启用名单' }),
      ),
      h('p', { style: styles.muted }, '默认所有群均关闭，仅勾选的群启用 SubX；保存时会一并应用其他全局设置草稿。'),
    ),
    h('div', { className: 'subx-group-layout' },
      h(Card, { title: '可用群清单' },
        h(ResourceStatus, directory),
        groups.size > 0 && directory.data?.message && h('p', { style: styles.muted }, directory.data.message),
        visible.length > 0 && h('ul', { style: { ...styles.list, maxHeight: 460 } }, ...visible.map(group => {
          const enabled = groupIsEnabled(value, group.id)
          return h(GroupRow, {
            key: group.id, group, saving, enabled, selected: selected === group.id,
            onToggleEnabled: nextEnabled => setEnabledIds(nextEnabled ? [...activeEnabled, group.id] : activeEnabled.filter(id => id !== group.id)),
            onSelect: () => selectGroup(group.id),
          })
        })),
        !visible.length && !directory.loading && !directory.error && !bots.loading && h('p', { style: styles.muted },
          search.trim() && groups.size ? '没有匹配的群。' : emptyMessage),
        h('details', { key: botId, style: styles.divider },
          h('summary', null, '+ 手动添加群号 / 官方 OpenID'),
          h('div', { style: { paddingTop: 10 } }, h(ManualId, { label: '群号或官方 OpenID', button: '添加到清单', onAdd: addManualGroup })),
        ),
        outside.length > 0 && !directory.loading && h('details', null,
          h('summary', null, `其他已启用群（${outside.length}）`),
          h('div', { style: { paddingTop: 10 } }, h(SelectionTags, { ids: outside, labelFor: id => id, disabled: saving,
            onRemove: id => setEnabledIds(activeEnabled.filter(item => item !== id)) })),
        ),
      ),
      selected ? h(SelectedGroup, {
        key: JSON.stringify([botId, selected]), groupId: selected, botId: botId || undefined, name: selectedGroup?.name, applied,
        refreshDirectory: directory.reload, onOverride,
      }) : h(Card, { title: '分群精细覆盖' }, h('p', { style: styles.muted }, '从清单选择一个群进行配置。')),
    ),
  )
}
