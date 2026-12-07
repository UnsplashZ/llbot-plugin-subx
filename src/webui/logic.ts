import type { GroupConfig, GroupMember, GroupScope } from './types.js'

export const qqOrOpenIdPattern = /^(?!\.{1,2}$)[^\s\p{White_Space}\p{Cc}]{1,128}$/u

export type GroupScopeMode = 'exclude' | 'only'

export function groupIsEnabled(scope: GroupScope, id: string): boolean {
  return scope.enabledGroups.includes(id) && !scope.disabledGroups.includes(id)
}

export function updateGroupScope(mode: GroupScopeMode, ids: readonly string[]): GroupScope {
  const selected = [...new Set(ids)]
  return mode === 'only' ? { enabledGroups: selected, disabledGroups: [] } : { enabledGroups: [], disabledGroups: selected }
}

function matches(query: string, ...values: (string | undefined)[]): boolean {
  return values.some(value => value?.toLowerCase().includes(query))
}

export function filterGroups<T extends { id: string; name?: string }>(groups: readonly T[], query: string): T[] {
  const search = query.trim().toLowerCase()
  return groups.filter(group => matches(search, group.id, group.name))
}

export function filterMembers(members: readonly GroupMember[], query: string): GroupMember[] {
  const search = query.trim().toLowerCase()
  return members.filter(member => matches(search, member.id, member.nick, member.name))
}

export function memberLabel(member: GroupMember): string {
  const name = [member.nick, member.name].filter(Boolean)
  return [...new Set(name), member.id].join(' · ')
}

export function normalizeGroupConfig(draft: GroupConfig): GroupConfig {
  const result: GroupConfig = { ...draft }
  if (draft.rendering?.labelConfig && Object.keys(draft.rendering.labelConfig).length === 0) {
    result.rendering = { ...draft.rendering }
    delete result.rendering.labelConfig
  }

  for (const key of ['platforms', 'rendering', 'download'] as const) {
    const section = result[key]
    if (!section) continue
    const fields = Object.entries(section).filter(([, value]) => value !== undefined && value !== '')
    if (fields.length) result[key] = Object.fromEntries(fields)
    else delete result[key]
  }
  if (result.cacheDuration === undefined) delete result.cacheDuration
  if (draft.blacklistedUsers?.length) result.blacklistedUsers = [...new Set(draft.blacklistedUsers)]
  else delete result.blacklistedUsers
  return result
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  const unit = Math.min(Math.floor(Math.log2(bytes) / 10), units.length - 1)
  const amount = Math.round(bytes / 1024 ** unit * 10) / 10
  return `${amount} ${units[unit]}`
}
