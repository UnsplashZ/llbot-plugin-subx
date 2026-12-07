import { readdirSync, readFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WebUIContext } from '@luckylillia-dev/plugin-sdk/webui'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { Config } from '../../../src/config.js'
import { GroupsPage } from '../../../src/webui/groups.js'
import register from '../../../src/webui/index.js'
import { filterGroups, filterMembers, formatBytes, groupIsEnabled, memberLabel, normalizeGroupConfig, qqOrOpenIdPattern, updateGroupScope } from '../../../src/webui/logic.js'
import { selectSubXBot } from '../../../src/webui/selectors.js'
import { CardTheme } from '../../../src/webui/theme.js'
import { SelectField } from '../../../src/webui/ui.js'

interface Element {
  type: string | Function
  props: Record<string, any>
  children: (Element | string)[]
}

const hooks = vi.hoisted(() => ({
  useState: vi.fn(), useRef: vi.fn(), useCallback: vi.fn((callback: unknown) => callback), useEffect: vi.fn(),
  usePluginConfig: vi.fn(), usePluginStatus: vi.fn(), useBotGroups: vi.fn(), useSubXBots: vi.fn(),
}))
vi.mock('react', () => ({
  ...hooks,
  createElement: (type: Element['type'], props: Element['props'], ...children: Element['children']): Element => ({ type, props, children }),
}))
vi.mock('@luckylillia-dev/plugin-sdk/webui', () => ({
  Icon: vi.fn(), usePluginConfig: hooks.usePluginConfig, usePluginStatus: hooks.usePluginStatus,
}))
vi.mock('../../../src/webui/selectors.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/webui/selectors.js')>(),
  useBotGroups: hooks.useBotGroups, useSubXBots: hooks.useSubXBots,
}))

const root = fileURLToPath(new URL('../../../', import.meta.url))
const webui = join(root, 'src/webui')

function expectBrowserImports(path: string, source: string, siblingFiles: Set<string>) {
  const imports = ts.preProcessFile(source, true, true).importedFiles
  for (const { fileName } of imports) {
    const browserModule = fileName === 'react' || fileName === '@luckylillia-dev/plugin-sdk/webui'
    const sibling = /^\.\/[^/]+\.js$/.test(fileName) && siblingFiles.has(fileName.slice(2))
    expect(browserModule || sibling, `${path} imports ${fileName}`).toBe(true)
  }
}

function mockState() {
  const states: unknown[] = []
  let cursor = 0
  hooks.useState.mockImplementation(initial => {
    const index = cursor++
    if (!(index in states)) states[index] = initial
    return [states[index], (next: unknown) => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
  })
  return () => { cursor = 0 }
}

function descendants(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(descendants)
  if (!node || typeof node !== 'object' || !('type' in node)) return []
  return [node as Element, ...descendants((node as Element).children)]
}

function findElement(node: unknown, predicate: (entry: Element) => boolean): Element {
  const entry = descendants(node).find(predicate)
  expect(entry).toBeDefined()
  return entry!
}

describe('SubX WebUI', () => {
  it('registers the native settings page', () => {
    const page = vi.fn()
    register({ page } as unknown as WebUIContext)
    expect(page).toHaveBeenCalledExactlyOnceWith({
      id: 'settings', title: 'SubX 设置', icon: 'sparkles', settings: true, order: 45, component: expect.any(Function),
    })
  })

  it('opens group management and shares unapplied settings across the four ordered tabs', () => {
    const page = vi.fn()
    register({ page } as unknown as WebUIContext)
    const renderPage = page.mock.calls[0][0].component as () => Element
    const persisted = Config({})
    let value = persisted
    const save = vi.fn()
    hooks.usePluginConfig.mockImplementation(() => ({ value, schema: {}, errors: {}, save, setValue: next => { value = next } }))
    hooks.usePluginStatus.mockReturnValue({ state: 'active' })
    const resetStateCursor = mockState()
    const ref = { current: null }
    hooks.useRef.mockReturnValue(ref)

    function render() {
      resetStateCursor()
      const { children } = renderPage()
      const nav = children.find(child => typeof child === 'object' && child.type === 'nav') as Element
      const panels = children.at(-1) as unknown as Element[]
      return { buttons: nav.children as Element[], panel: panels.find(panel => !panel.props.hidden)!.children[0] as Element }
    }

    const initial = render()
    expect(initial.buttons.map(button => button.children.at(-1))).toEqual(['群管理', '订阅', '解析与下载', '平台账号'])
    expect(initial.buttons.map(button => button.props['aria-pressed'])).toEqual([true, false, false, false])
    expect(initial.panel.type).toHaveProperty('name', 'GroupsPage')
    const edited = { ...persisted, cacheDuration: 123 }
    initial.panel.props.config.setValue(edited)
    initial.buttons[2].props.onClick()
    const parsing = render()
    expect(parsing.panel.type).toHaveProperty('name', 'ParsingPage')
    expect(parsing.panel.props.config.value).toBe(edited)
    expect(parsing.panel.props.applied).toBe(persisted)
    expect(parsing.panel.props.config.save).toBe(save)
    expect(hooks.usePluginConfig).toHaveBeenCalledTimes(2)
    expect(hooks.usePluginStatus).toHaveBeenCalledTimes(2)
  })

  it('updates the scope draft from the single group list and keeps manual entry available for official bots', () => {
    const resetStateCursor = mockState()
    const official = { sid: 'official', platform: 'qq', selfId: '1', status: 1 }
    const online = { sid: 'local', platform: 'luckylillia', selfId: '2', status: 1 }
    const offline = { sid: 'offline', platform: 'ntqq', selfId: '3', status: 0 }
    const bots = [official, offline, online]
    expect(selectSubXBot(bots, '')).toBe(online)
    expect(selectSubXBot(bots, offline.sid)).toBe(offline)
    const resource = { loading: false, error: '', reload: vi.fn() }
    const directoryGroup = { id: '1234', name: 'SubX 讨论', hasOverride: true }
    hooks.useSubXBots.mockReturnValue({ ...resource, bots })
    hooks.useBotGroups.mockImplementation(id => ({ ...resource, data: { groups: id === online.sid ? [directoryGroup] : [], message: '目录不可用' } }))
    const applied = Config({})
    let value = applied
    const save = vi.fn()
    const setValue = (next: typeof value) => { value = next }
    function render() {
      resetStateCursor()
      return GroupsPage({ active: true, applied, config: { value, schema: null, errors: {}, saving: false, error: '', setValue, save, clearSecret: vi.fn() } })
    }
    const first = render()
    expect(hooks.useBotGroups).toHaveBeenLastCalledWith(online.sid, 1)
    const row = (tree: unknown, id: string) => findElement(tree, entry => entry.props?.group?.id === id)
    expect(row(first, '1234').props).toMatchObject({ enabled: false })
    row(first, '1234').props.onToggleEnabled(true)
    expect(value.enabledGroups).toEqual(['1234'])
    const edited = render()
    expect(row(edited, '1234').props).toMatchObject({ enabled: true })
    row(edited, '1234').props.onSelect()
    const selected = render()
    expect(findElement(selected, entry => entry.props?.groupId === '1234').props.botId).toBe(online.sid)
    findElement(selected, entry => entry.props?.children === '保存启用名单').props.onClick()
    expect(save).toHaveBeenCalledOnce()
    findElement(selected, entry => entry.props?.bots === bots && entry.props?.botId === online.sid).props.onChange(official.sid)
    const manual = render()
    expect(hooks.useBotGroups).toHaveBeenLastCalledWith(official.sid, 1)
    expect(descendants(manual).some(entry => entry.children.includes('QQ 官方机器人受平台限制无法主动拉取群列表；在群内 @机器人 发一次消息后会自动出现在此处，也可手动添加 OpenID。'))).toBe(true)
    findElement(manual, entry => entry.props?.button === '添加到清单').props.onAdd('GroupOpenId_ABC')
    const added = render()
    expect(row(added, 'GroupOpenId_ABC').props.enabled).toBe(false)
    row(added, 'GroupOpenId_ABC').props.onToggleEnabled(true)
    expect(value.enabledGroups).toEqual(['1234', 'GroupOpenId_ABC'])
  })

  it('updates the gradient preview from color inputs and sets both colors from a preset', () => {
    const applied = Config({})
    let value = applied
    const setValue = (next: typeof value) => { value = next }
    const render = () => CardTheme({ applied, config: { value, schema: null, errors: {}, saving: false, error: '', setValue, save: vi.fn(), clearSecret: vi.fn() } })
    const findByClass = (tree: unknown, name: string) => findElement(tree, entry => entry.props?.className === name)
    const initial = render()
    const colorField = (tree: unknown, index: number) => {
      const field = findByClass(tree, 'subx-colors').children[index] as Element
      return (field.type as Function)(field.props)
    }
    const start = colorField(initial, 0)
    findElement(start, entry => entry.props?.type === 'color').props.onChange({ currentTarget: { value: '#0a0b0c' } })
    expect(findElement(colorField(render(), 0), entry => entry.props?.type === 'text').props.value).toBe('#0A0B0C')
    findElement(colorField(render(), 1), entry => entry.props?.type === 'text').props.onChange({ currentTarget: { value: '#123456' } })
    const edited = render()
    expect(findByClass(edited, 'subx-gradient-preview').props.style.background).toBe('linear-gradient(135deg, #0A0B0C, #123456)')
    const presetButtons = descendants(edited).filter(entry => entry.props?.className === 'subx-button subx-preset')
    expect(presetButtons).toHaveLength(5)
    presetButtons[1].props.onClick()
    expect(value.rendering).toMatchObject({ gradientColor1: '#FBC2EB', gradientColor2: '#A6C1EE' })
    expect(findByClass(render(), 'subx-gradient-preview').props.style.background).toBe('linear-gradient(135deg, #FBC2EB, #A6C1EE)')
  })

  it('disables a native select with no candidates', () => {
    const onChange = vi.fn()
    const field = SelectField({ label: 'Bot', value: '', options: [], onChange }) as unknown as Element
    const select = field.children[1] as Element
    expect(select.type).toBe('select')
    expect(select.props.disabled).toBe(true)
    select.props.onChange({ currentTarget: { value: '' } })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('emits the manifest entry and keeps source and output inside the browser import map', () => {
    const configPath = join(root, 'tsconfig.json')
    const config = ts.readConfigFile(configPath, ts.sys.readFile)
    expect(config.error).toBeUndefined()
    const project = ts.parseJsonConfigFileContent(config.config, ts.sys, root)
    const sources = readdirSync(webui).filter(file => extname(file) === '.ts')
    const program = ts.createProgram(project.fileNames.filter(file => dirname(file) === webui), project.options)
    const emitted = new Map<string, string>()
    const result = program.emit(undefined, (path, text) => emitted.set(path, text))
    const diagnostics = [...project.errors, ...ts.getPreEmitDiagnostics(program), ...result.diagnostics]
    expect(diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))).toEqual([])
    expect(result.emitSkipped).toBe(false)

    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    expect(manifest.llbot.webui).toBe('lib/webui/index.js')
    expect(manifest.llbot.service.optional).toContain('webuiServer')
    const entry = emitted.get(join(root, manifest.llbot.webui))
    expect(entry).toMatch(/export default /)

    const modules = new Set(sources.filter(file => !file.endsWith('.d.ts')).map(file => file.replace(/\.ts$/, '.js')))
    for (const file of sources) expectBrowserImports(file, readFileSync(join(webui, file), 'utf8'), modules)
    for (const [path, text] of emitted) {
      if (path.endsWith('.js')) expectBrowserImports(path, text, modules)
    }
  })

  it('drops inherited overrides and keeps explicit false and zero values', () => {
    const draft = {
      cacheDuration: 0,
      platforms: { douyin: false, xiaohongshu: undefined },
      rendering: { showTypeBadge: false, labelConfig: {} },
      download: { enabled: undefined },
      blacklistedUsers: ['00101', '00101', '102'],
    }
    expect(normalizeGroupConfig(draft)).toStrictEqual({
      cacheDuration: 0, platforms: { douyin: false }, rendering: { showTypeBadge: false }, blacklistedUsers: ['00101', '102'],
    })
    expect(draft.rendering.labelConfig).toEqual({})
    expect(normalizeGroupConfig({ rendering: { labelConfig: { video: false, live: true } } })).toEqual({
      rendering: { labelConfig: { video: false, live: true } },
    })
    expect(normalizeGroupConfig({ cacheDuration: undefined, platforms: {}, blacklistedUsers: [] })).toStrictEqual({})
  })

  it('applies opt-in enabled groups with denylist precedence for legacy configs', () => {
    const openId = 'QQOfficialGroupOpenId_ABC123'
    expect(groupIsEnabled({ enabledGroups: [], disabledGroups: [] }, openId)).toBe(false)
    expect(groupIsEnabled({ enabledGroups: [], disabledGroups: [] }, '1234')).toBe(false)
    const only = updateGroupScope('only', ['1234'])
    expect(only).toEqual({ enabledGroups: ['1234'], disabledGroups: [] })
    expect(groupIsEnabled(only, '1234')).toBe(true)
    expect(groupIsEnabled(only, openId)).toBe(false)
    expect(groupIsEnabled({ ...only, disabledGroups: ['1234'] }, '1234')).toBe(false)
    expect(groupIsEnabled(updateGroupScope('only', []), openId)).toBe(false)
    expect(qqOrOpenIdPattern.test(openId)).toBe(true)
    expect(qqOrOpenIdPattern.test('one two')).toBe(false)
  })

  it('filters groups by name or QQ number', () => {
    const groups = [{ id: '1234', name: 'SubX 讨论' }, { id: '5678' }, { id: '9876', name: '订阅群' }]
    expect(filterGroups(groups, ' SUBx ')).toEqual([groups[0]])
    expect(filterGroups(groups, '567')).toEqual([groups[1]])
    expect(filterGroups(groups, '订阅')).toEqual([groups[2]])
    expect(filterGroups(groups, ' ')).toEqual(groups)
    expect(filterGroups(groups, '不存在')).toEqual([])
  })

  it('finds members by group card, nickname and opaque ID', () => {
    const members = [{ id: '00123', name: 'Alice', nick: '测试群名片' }, { id: 'OPEN_ABC' }, { id: '321', nick: '管理员' }]
    expect(filterMembers(members, ' 群名片 ')).toEqual([members[0]])
    expect(filterMembers(members, 'ALICE')).toEqual([members[0]])
    expect(filterMembers(members, 'open_a')).toEqual([members[1]])
    expect(filterMembers(members, ' ')).toEqual(members)
    expect(filterMembers(members, '不存在')).toEqual([])
    expect(memberLabel(members[0])).toBe('测试群名片 · Alice · 00123')
    expect(memberLabel(members[1])).toBe('OPEN_ABC')
  })

  it.each([[0, '0 B'], [1023, '1023 B'], [1024, '1 KiB'], [1536, '1.5 KiB'], [1024 ** 3, '1 GiB']])(
    'formats %i bytes as %s', (bytes, expected) => expect(formatBytes(bytes)).toBe(expected),
  )
})
