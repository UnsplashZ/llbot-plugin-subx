import { clockPattern, downloadResolutions, type Config } from '../config.js'
import type { StorageProvider } from '../types.js'
import { AtomicStore } from './storage.js'

type Rendering = Config['rendering'] & { labelConfig?: Record<string, boolean> }
export interface GroupConfig {
  cacheDuration?: number
  platforms?: Partial<Pick<Config['platforms'], 'douyin' | 'xiaohongshu'>>
  rendering?: Partial<Omit<Rendering, 'gradientColor1' | 'gradientColor2'>>
  download?: Partial<Omit<Config['download'], 'maxFileSizeMb' | 'autoDeleteSeconds'>>
  blacklistedUsers?: string[]
}
export interface EffectiveConfig extends Config {
  rendering: Rendering
  blacklistedUsers: string[]
}

interface GroupConfigSnapshot { revision: number; groups: Record<string, GroupConfig> }
type State = Omit<GroupConfigSnapshot, 'revision'> & { version: 1; revision?: number }

export class GroupConfigConflictError extends Error implements GroupConfigSnapshot {
  constructor(readonly revision: number, readonly groups: Record<string, GroupConfig>) {
    super('群配置已更新，请基于最新版本重试。')
    this.name = 'GroupConfigConflictError'
  }
}

export function isGroupScopedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\s\p{White_Space}\p{Cc}]/u.test(value)
}
type Validator = (value: unknown) => boolean
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const boolean: Validator = value => typeof value === 'boolean'
const matches = (pattern: RegExp): Validator => value => typeof value === 'string' && pattern.test(value)
const oneOf = (values: readonly string[]): Validator => value => values.some(option => option === value)
const natural = (max: number): Validator => value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
const fields = (validators: Record<string, Validator>): Validator => value => record(value)
  && Object.entries(value).every(([key, field]) => Object.hasOwn(validators, key) && validators[key](field))
const validGroup = fields({
  cacheDuration: natural(86400),
  platforms: fields({ douyin: boolean, xiaohongshu: boolean }),
  rendering: fields({ nightMode: oneOf(['on', 'off', 'timed']), nightStart: matches(clockPattern), nightEnd: matches(clockPattern),
    showId: boolean, showTypeBadge: boolean, labelConfig: value => record(value) && Object.values(value).every(boolean) }),
  download: fields({ enabled: boolean, resolution: oneOf(downloadResolutions), maxDurationSeconds: natural(Number.MAX_SAFE_INTEGER),
    douyinEnabled: boolean, xiaohongshuEnabled: boolean, subscriptionVideoEnabled: boolean }),
  blacklistedUsers: value => Array.isArray(value) && value.every(isGroupScopedId),
})
export function isValidGroupConfig(value: unknown): value is GroupConfig { return validGroup(value) }

const valid = (value: unknown): value is State => record(value) && value.version === 1
  && (value.revision === undefined || natural(Number.MAX_SAFE_INTEGER)(value.revision))
  && record(value.groups) && Object.entries(value.groups).every(([id, group]) => isGroupScopedId(id) && isValidGroupConfig(group))

export function effectiveConfig(config: Config, group?: GroupConfig): EffectiveConfig {
  return {
    ...config,
    cacheDuration: group?.cacheDuration ?? config.cacheDuration,
    platforms: { ...config.platforms, ...group?.platforms },
    rendering: { ...config.rendering, ...group?.rendering },
    download: { ...config.download, ...group?.download },
    blacklistedUsers: group?.blacklistedUsers ?? [],
  }
}

export class GroupConfigStore {
  private readonly store: AtomicStore<State>

  constructor(storage: StorageProvider) {
    this.store = new AtomicStore(storage, 'group-config.json', () => ({ version: 1, revision: 0, groups: {} }), valid)
  }

  async effective(config: Config, channelId?: string): Promise<EffectiveConfig> {
    if (!channelId) return effectiveConfig(config)
    const groups = await this.list()
    return effectiveConfig(config, Object.hasOwn(groups, channelId) ? groups[channelId] : undefined)
  }

  async list(): Promise<Record<string, GroupConfig>> {
    return (await this.snapshot()).groups
  }

  async snapshot(): Promise<GroupConfigSnapshot> {
    const { revision = 0, groups } = await this.store.get()
    return { revision, groups }
  }

  private write<T>(channelId: string, change: (state: State) => T, expectedRevision?: number): Promise<T> {
    if (!isGroupScopedId(channelId)) return Promise.reject(new Error('Invalid group ID'))
    return this.store.update(state => {
      const revision = state.revision ?? 0
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        throw new GroupConfigConflictError(revision, state.groups)
      }
      const result = change(state)
      state.revision = revision + 1
      return result
    })
  }

  replace(channelId: string, next: GroupConfig, expectedRevision?: number): Promise<void> {
    return this.write(channelId, state => {
      if (Object.keys(next).length === 0) delete state.groups[channelId]
      else Object.defineProperty(state.groups, channelId, { value: next, enumerable: true, writable: true, configurable: true })
    }, expectedRevision)
  }

  remove(channelId: string, expectedRevision?: number): Promise<boolean> {
    return this.write(channelId, state => {
      const cleared = Object.hasOwn(state.groups, channelId)
      delete state.groups[channelId]
      return cleared
    }, expectedRevision)
  }

  update(channelId: string, change: (group: GroupConfig) => void): Promise<void> {
    return this.write(channelId, state => {
      const group = Object.hasOwn(state.groups, channelId) ? state.groups[channelId] : {}
      change(group)
      Object.defineProperty(state.groups, channelId, { value: group, enumerable: true, writable: true, configurable: true })
    })
  }

  settled(): Promise<void> { return this.store.settled() }
}
