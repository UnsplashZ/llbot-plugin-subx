import { createElement as h, useRef, useState } from 'react'
import { Icon, usePluginConfig, usePluginStatus, type PluginState, type WebUIPlugin } from '@luckylillia-dev/plugin-sdk/webui'
import { GroupsPage } from './groups.js'
import { AccountsPage, ParsingPage } from './maintenance.js'
import { styles, stylesheet } from './styles.js'
import { SubscriptionsPage } from './subscriptions.js'
import type { Settings, SettingsProps } from './types.js'
import { Badge, Notice } from './ui.js'

const tabs = [
  { id: 'groups', label: '群管理', icon: 'users', component: GroupsPage },
  { id: 'subscriptions', label: '订阅', icon: 'repeat', component: SubscriptionsPage },
  { id: 'parsing', label: '解析与下载', icon: 'settings', component: ParsingPage },
  { id: 'accounts', label: '平台账号', icon: 'globe', component: AccountsPage },
] as const
const pluginStates: Record<PluginState, string> = {
  active: '运行中', pending: '等待依赖', loading: '加载中', failed: '运行失败', incompatible: '版本不兼容', missing: '文件缺失', disposed: '未启用',
}
type Tab = typeof tabs[number]['id']

function SubXSettingsPage() {
  const [tab, setTab] = useState<Tab>('groups')
  const [visited, setVisited] = useState<Tab[]>(['groups'])
  const config = usePluginConfig<Settings>()
  const status = usePluginStatus()
  const edit = useRef<{ draft: Settings; applied: Settings } | null>(null)
  const value = config.value
  // The SDK returns a fresh loaded value after success or conflict, and keeps the same draft after validation errors.
  const applied = value === edit.current?.draft ? edit.current.applied : value
  const settings: SettingsProps | null = value && applied && config.schema && !config.error ? {
    config: { ...config, value, setValue: next => { edit.current = { draft: next, applied }; config.setValue(next) } }, applied,
  } : null

  function selectTab(id: Tab) {
    setTab(id)
    if (!visited.includes(id)) setVisited([...visited, id])
  }

  return h('div', { className: 'subx', style: styles.page },
    h('style', null, stylesheet),
    h('header', { style: styles.between },
      h('div', { style: styles.row }, h(Icon, { name: 'sparkles', size: 25 }), h('h1', { style: styles.heading }, 'SubX 设置')),
      status && h(Badge, { tone: !status.disabled && status.state === 'active' ? 'good' : 'warning',
        children: status.disabled ? '插件已停用' : pluginStates[status.state] }),
    ),
    h('nav', { 'aria-label': 'SubX 设置分类', style: styles.tabs }, ...tabs.map(({ id, label, icon }) => h('button', {
      key: id, type: 'button', 'aria-pressed': tab === id, onClick: () => selectTab(id), className: 'subx-button subx-tab',
    }, h(Icon, { name: icon, size: 16 }), label))),
    config.error && h(Notice, { error: true, children: config.error }),
    config.errors[''] && h(Notice, { error: true, children: config.errors[''] }),
    !config.error && !value && h(Notice, { children: '正在加载插件配置…' }),
    settings && tabs.filter(({ id }) => visited.includes(id)).map(({ id, component }) => h('div', { key: id, hidden: tab !== id },
      h(component, { ...settings, active: tab === id }),
    )),
  )
}

const register: WebUIPlugin = ctx => {
  ctx.page({ id: 'settings', title: 'SubX 设置', icon: 'sparkles', settings: true, order: 45, component: SubXSettingsPage })
}

export default register
