import type { StorageProvider } from '../types.js'
import { isGroupScopedId } from './groupConfig.js'
import { AtomicStore } from './storage.js'

const groupLimit = 200
const memberLimit = 100

interface Entry { id: string; name?: string; avatar?: string }
interface Member extends Entry { nick?: string }
interface Group extends Entry { members: Member[] }
interface State { version: 1; bots: Record<string, Group[]> }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown, limit: number): boolean {
  return value === undefined || typeof value === 'string' && value.length <= limit
}

function isEntry(value: unknown): value is Entry & Record<string, unknown> {
  return isRecord(value) && isGroupScopedId(value.id) && isText(value.name, 128) && isText(value.avatar, 512)
}

function valid(value: unknown): value is State {
  return isRecord(value) && value.version === 1 && isRecord(value.bots)
    && Object.values(value.bots).every(groups => Array.isArray(groups) && groups.length <= groupLimit
      && groups.every(group => isEntry(group) && Array.isArray(group.members) && group.members.length <= memberLimit
        && group.members.every(member => isEntry(member) && isText(member.nick, 128))))
}

function text(value: string | undefined, limit: number): string | undefined {
  return value?.slice(0, limit) || undefined
}

function remember<T extends Entry>(entries: T[], limit: number, id: string, create: () => T) {
  const index = entries.findIndex(entry => entry.id === id)
  if (index >= 0) {
    const entry = entries[index]
    if (index < entries.length - 1) {
      entries.splice(index, 1)
      entries.push(entry)
    }
    return { entry, added: false }
  }
  const entry = create()
  entries.push(entry)
  if (entries.length > limit) entries.shift()
  return { entry, added: true }
}

export class SeenDirectory {
  private readonly store: AtomicStore<State>
  private ready?: Promise<State>
  private pending?: Promise<void>
  private dirty = false

  constructor(storage: StorageProvider) {
    this.store = new AtomicStore(storage, 'seen-directory.json', () => ({ version: 1, bots: {} }), valid)
  }

  private load(): Promise<State> {
    return this.ready ??= this.store.get().catch(error => {
      this.ready = undefined
      throw error
    })
  }

  private rememberGroup(state: State, botId: string, groupId: string) {
    if (!Object.hasOwn(state.bots, botId)) {
      Object.defineProperty(state.bots, botId, { value: [], enumerable: true })
    }
    return remember(state.bots[botId], groupLimit, groupId, (): Group => ({ id: groupId, members: [] }))
  }

  async recordGroup(botId: string, groupId: string, name?: string, avatar?: string): Promise<void> {
    if (!isGroupScopedId(groupId)) return
    const state = await this.load()
    const { entry, added } = this.rememberGroup(state, botId, groupId)
    const nextName = text(name, 128) ?? entry.name
    const changed = added || nextName !== entry.name
    entry.name = nextName
    entry.avatar = text(avatar, 512) ?? entry.avatar
    await this.save(state, changed)
  }

  async setGroupName(botId: string, groupId: string, name?: string): Promise<string | undefined> {
    if (!isGroupScopedId(groupId)) return undefined
    const state = await this.load()
    const { entry, added } = this.rememberGroup(state, botId, groupId)
    const nextName = text(name?.trim(), 128)
    const changed = added || nextName !== entry.name
    entry.name = nextName
    await this.save(state, changed)
    return nextName
  }

  async recordMember(botId: string, groupId: string, userId: string, name?: string,
    details?: { nick?: string; userName?: string; avatar?: string }): Promise<void> {
    if (!isGroupScopedId(groupId) || !isGroupScopedId(userId)) return
    const state = await this.load()
    const group = this.rememberGroup(state, botId, groupId)
    const { entry, added } = remember(group.entry.members, memberLimit, userId, (): Member => ({ id: userId }))
    const nick = text(details?.nick, 128)
    const nextNick = nick ?? entry.nick
    const nextName = text(nick ? details?.userName : details?.userName ?? name, 128) ?? entry.name
    const changed = group.added || added || nextNick !== entry.nick || nextName !== entry.name
    entry.nick = nextNick
    entry.name = nextName
    entry.avatar = text(details?.avatar, 512) ?? entry.avatar
    await this.save(state, changed)
  }

  async getGroups(botId: string): Promise<Entry[]> {
    const { bots } = await this.load()
    return Object.hasOwn(bots, botId) ? bots[botId].map(({ members: _, ...group }) => group) : []
  }

  async getAllGroups(): Promise<(Entry & { botId: string })[]> {
    const { bots } = await this.load()
    return Object.entries(bots).flatMap(([botId, groups]) => groups.map(({ members: _, ...group }) => ({ ...group, botId })))
  }

  async getMembers(botId: string, groupId: string): Promise<Member[]> {
    const { bots } = await this.load()
    const group = Object.hasOwn(bots, botId) ? bots[botId].find(entry => entry.id === groupId) : undefined
    return group?.members.map(member => ({ ...member })) ?? []
  }

  private save(state: State, changed: boolean): Promise<void> | undefined {
    this.dirty ||= changed
    if (this.dirty) return this.pending ??= this.flush(state)
    return this.pending
  }

  private async flush(state: State): Promise<void> {
    try {
      while (this.dirty) {
        await this.store.update(draft => {
          // Keep the snapshot stable while AtomicStore writes it and observations continue.
          draft.bots = structuredClone(state.bots)
          this.dirty = false
        })
      }
    } catch (error) {
      this.dirty = true
      throw error
    } finally {
      this.pending = undefined
    }
  }

  async settled(): Promise<void> {
    const state = await this.ready
    if (state) await this.save(state, false)
  }
}
