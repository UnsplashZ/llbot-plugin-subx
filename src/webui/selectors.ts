import { createElement as h, useCallback, useState } from 'react'
import { useBots, usePluginContext } from '@luckylillia-dev/plugin-sdk/webui'
import { filterMembers, memberLabel, qqOrOpenIdPattern } from './logic.js'
import { styles } from './styles.js'
import type { BotSummary, GroupMember, GroupSummary, MemberTarget } from './types.js'
import { Button, Check, Notice, ResourceStatus, TextField, useResource } from './ui.js'

const platformNames: Record<string, string> = { ntqq: 'NTQQ', luckylillia: 'NTQQ', qq: 'QQ 官方机器人', qqguild: 'QQ 频道' }
const botStates = ['离线', '在线', '连接中', '断开中', '重连中']
const online = 1

export function botStatus(bot: BotSummary): string {
  return botStates[bot.status] ?? '状态未知'
}

export function botPlatform(bot: BotSummary): string {
  return platformNames[bot.platform] ?? bot.platform
}

export function botLabel(bot: BotSummary): string {
  return `${bot.name || bot.selfId} · ${botPlatform(bot)} · ${botStatus(bot)}`
}

export function selectSubXBot(bots: readonly BotSummary[], selected: string): BotSummary | undefined {
  if (selected) return bots.find(bot => bot.sid === selected)
  return bots.find(bot => bot.status === online && botPlatform(bot) === 'NTQQ')
    ?? bots.find(bot => bot.status === online) ?? bots[0]
}

export function useSubXBots() {
  const ctx = usePluginContext()
  const liveBots = useBots()
  const load = useCallback(() => ctx.api<{ bots: BotSummary[] }>('/api/subx/bots'), [ctx])
  const resource = useResource(load)
  const liveById = new Map(liveBots?.map(bot => [bot.sid, bot]))
  const bots = (resource.data?.bots ?? []).map(bot => {
    const live = liveById.get(bot.sid)
    return live ? { ...bot, status: live.status, name: live.name || bot.name, avatar: live.avatar || bot.avatar } : bot
  })
  return { ...resource, bots }
}

export function useBotGroups(botId: string, botStatus?: number) {
  const ctx = usePluginContext()
  const load = useCallback(() => ctx.api<{ groups: GroupSummary[]; message?: string }>(`/api/subx/bots/${encodeURIComponent(botId)}/groups`), [ctx, botId, botStatus])
  return useResource(botId ? load : null)
}

export function Avatar({ name, src }: { name: string; src?: string }) {
  const [failed, setFailed] = useState('')
  return h('span', { className: 'subx-avatar', 'aria-hidden': true }, Array.from(name)[0]?.toUpperCase(),
    src && failed !== src && h('img', { src, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onError: () => setFailed(src) }),
  )
}

export function ManualId({ label, button, onAdd, disabled }: {
  label: string; button: string; onAdd: (id: string) => void; disabled?: boolean
}) {
  const [input, setInput] = useState('')
  const [error, setError] = useState(false)
  function add() {
    const id = input.trim()
    if (disabled || !id) return
    if (!qqOrOpenIdPattern.test(id)) return setError(true)
    onAdd(id)
    setInput('')
    setError(false)
  }
  return h('div', { style: { ...styles.stack, gap: 8 } },
    h('div', { style: { ...styles.row, alignItems: 'end' } },
      h('div', { style: { flex: '1 1 170px', minWidth: 0 } }, h(TextField, {
        label, value: input, onChange: value => { setInput(value); setError(false) }, onEnter: add, disabled,
      })),
      h(Button, { onClick: add, disabled: disabled || !input.trim(), children: button }),
    ),
    error && h(Notice, { error: true, children: '请输入有效的 QQ 号或官方 OpenID，最多 128 个字符且不能含空白或控制字符。' }),
  )
}

export function SelectionTags({ ids, labelFor, onRemove, disabled }: {
  ids: readonly string[]; labelFor: (id: string) => string; onRemove: (id: string) => void; disabled?: boolean
}) {
  return ids.length > 0 && h('div', { style: styles.row }, ...ids.map(id => {
    const label = labelFor(id)
    return h('span', { key: id, className: 'subx-badge' }, label,
      h('button', { type: 'button', className: 'subx-chip-remove', disabled, 'aria-label': `移除 ${label}`, onClick: () => onRemove(id) }, '×'),
    )
  }))
}

export function MemberPicker({ ids, onChange, target, disabled = false }: {
  ids: string[]; onChange: (ids: string[]) => void; target?: MemberTarget; disabled?: boolean
}) {
  const ctx = usePluginContext()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [requested, setRequested] = useState(false)
  const [knownMembers, setKnownMembers] = useState<Record<string, string>>({})
  const path = target && `/api/subx/bots/${encodeURIComponent(target.botId)}/groups/${encodeURIComponent(target.groupId)}/members`
  const load = useCallback(() => ctx.api<{ members: GroupMember[]; message?: string }>(path!), [ctx, path])
  const resource = useResource(requested && path ? load : null)
  const members = resource.data?.members ?? []
  const memberById = new Map(members.map(member => [member.id, member]))
  const visible = filterMembers(members, search)
  const remove = (id: string) => onChange(ids.filter(current => current !== id))
  const add = (id: string) => { if (!ids.includes(id)) onChange([...ids, id]) }

  return h('div', { style: { ...styles.stack, gap: 10 } },
    h(SelectionTags, {
      ids, disabled, onRemove: remove, labelFor: id => {
        const member = memberById.get(id)
        return member ? memberLabel(member) : Object.hasOwn(knownMembers, id) ? knownMembers[id] : id
      },
    }),
    target && h('div', { style: styles.row }, h(Button, { onClick: () => { setRequested(true); setOpen(!open) }, disabled, children: open ? '收起群成员' : '选择群成员' })),
    target && open && h('div', { style: { ...styles.stack, gap: 10 } },
      h(ResourceStatus, resource),
      resource.data?.message && h(Notice, { children: resource.data.message }),
      h(TextField, { label: '搜索群成员', type: 'search', value: search, onChange: setSearch, placeholder: '群名片、昵称或 ID', disabled: disabled || !members.length }),
      visible.length > 0 && h('ul', { style: styles.list }, ...visible.map(member => h('li', { key: member.id }, h(Check, {
        value: ids.includes(member.id), disabled, children: memberLabel(member),
        onChange: selected => {
          if (!selected) return remove(member.id)
          setKnownMembers(previous => ({ ...previous, [member.id]: memberLabel(member) }))
          add(member.id)
        },
      })))),
      resource.data && !visible.length && h('p', { style: styles.muted }, search ? '没有匹配的群成员。' : '此 Bot 未返回群成员，可手动补录。'),
    ),
    h(ManualId, { label: 'QQ 号或官方 OpenID', button: '添加成员 ID', disabled, onAdd: add }),
  )
}
