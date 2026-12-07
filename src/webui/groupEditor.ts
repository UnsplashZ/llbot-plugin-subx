import { createElement as h, type ReactNode } from 'react'
import { MemberPicker } from './selectors.js'
import { styles } from './styles.js'
import { labelTypes, resolutions, type GroupConfig, type MemberTarget, type Settings } from './types.js'
import { SelectField, TextField } from './ui.js'

const nightModes = { off: '关闭', on: '开启', timed: '定时' } as const
const labels: Record<typeof labelTypes[number], string> = {
  video: '视频', dynamic: '动态', live: '直播', article: '专栏', bangumi: '番剧', user: '用户', douyin: '抖音', xiaohongshu: '小红书',
}

function inherited(value: string) { return `继承全局（当前：${value}）` }

function Fields({ title, children, grid = true }: { title: string; children?: ReactNode; grid?: boolean }) {
  return h('fieldset', { style: styles.fieldset },
    h('legend', { style: { fontSize: 14, fontWeight: 650, marginBottom: 10, padding: 0 } }, title),
    h('div', { style: grid ? styles.fields : styles.stack }, children),
  )
}

function Toggle({ label, value, global, onChange, disabled }: {
  label: string; value?: boolean; global: boolean; onChange: (value?: boolean) => void; disabled: boolean
}) {
  return h(SelectField<boolean | undefined>, { label, value, options: [
    { value: undefined, label: inherited(global ? '开启' : '关闭') }, { value: true, label: '开启' }, { value: false, label: '关闭' },
  ], onChange, disabled })
}

function SecondsField({ label, value, global, onChange, max = Number.MAX_SAFE_INTEGER, disabled }: {
  label: string; value?: number; global: number; onChange: (value?: number) => void; max?: number; disabled: boolean
}) {
  return h(TextField, {
    label, type: 'number', value: value === undefined ? '' : String(value), hint: inherited(`${global}秒`), max, disabled,
    onChange: next => onChange(next === '' ? undefined : Number(next)),
  })
}

export function GroupEditor({ draft, onChange, disabled, applied, target }: {
  draft: GroupConfig; onChange: (value: GroupConfig) => void; disabled: boolean; applied: Settings; target?: MemberTarget
}) {
  const { platforms, rendering, download, blacklistedUsers = [] } = draft

  function setLabel(type: typeof labelTypes[number], value?: boolean) {
    const labelConfig = { ...rendering?.labelConfig }
    if (value === undefined) delete labelConfig[type]
    else labelConfig[type] = value
    onChange({ ...draft, rendering: { ...rendering, labelConfig } })
  }

  return h('div', { style: styles.stack },
    h(Fields, { title: '预览与平台' },
      h(SecondsField, { label: '冷却时间（秒）', value: draft.cacheDuration, global: applied.cacheDuration, max: 86400, disabled,
        onChange: cacheDuration => onChange({ ...draft, cacheDuration }) }),
      h(Toggle, { label: '抖音', value: platforms?.douyin, global: applied.platforms.douyin, disabled,
        onChange: douyin => onChange({ ...draft, platforms: { ...platforms, douyin } }) }),
      h(Toggle, { label: '小红书', value: platforms?.xiaohongshu, global: applied.platforms.xiaohongshu, disabled,
        onChange: xiaohongshu => onChange({ ...draft, platforms: { ...platforms, xiaohongshu } }) }),
    ),
    h(Fields, { title: '卡片渲染' },
      h(SelectField<Settings['rendering']['nightMode'] | undefined>, {
        label: '深色模式', value: rendering?.nightMode, disabled,
        options: [{ value: undefined, label: inherited(nightModes[applied.rendering.nightMode]) },
          ...(['off', 'on', 'timed'] as const).map(value => ({ value, label: nightModes[value] }))],
        onChange: nightMode => onChange({ ...draft, rendering: { ...rendering, nightMode } }),
      }),
      h(TextField, { label: '定时开始', type: 'time', value: rendering?.nightStart ?? '', hint: inherited(applied.rendering.nightStart), disabled,
        onChange: nightStart => onChange({ ...draft, rendering: { ...rendering, nightStart: nightStart || undefined } }) }),
      h(TextField, { label: '定时结束', type: 'time', value: rendering?.nightEnd ?? '', hint: inherited(applied.rendering.nightEnd), disabled,
        onChange: nightEnd => onChange({ ...draft, rendering: { ...rendering, nightEnd: nightEnd || undefined } }) }),
      h(Toggle, { label: '显示 UID', value: rendering?.showId, global: applied.rendering.showId, disabled,
        onChange: showId => onChange({ ...draft, rendering: { ...rendering, showId } }) }),
      h(Toggle, { label: '显示类型标签', value: rendering?.showTypeBadge, global: applied.rendering.showTypeBadge, disabled,
        onChange: showTypeBadge => onChange({ ...draft, rendering: { ...rendering, showTypeBadge } }) }),
    ),
    h(Fields, { title: '分类型标签' }, ...labelTypes.map(type => h(Toggle, {
      key: type, label: labels[type], value: rendering?.labelConfig?.[type], global: applied.rendering.showTypeBadge,
      disabled, onChange: value => setLabel(type, value),
    }))),
    h(Fields, { title: '媒体下载' },
      h(Toggle, { label: 'B 站自动下载', value: download?.enabled, global: applied.download.enabled, disabled,
        onChange: enabled => onChange({ ...draft, download: { ...download, enabled } }) }),
      h(SelectField<Settings['download']['resolution'] | undefined>, {
        label: '清晰度', value: download?.resolution, disabled,
        options: [{ value: undefined, label: inherited(applied.download.resolution) }, ...resolutions.map(value => ({ value, label: value }))],
        onChange: resolution => onChange({ ...draft, download: { ...download, resolution } }),
      }),
      h(SecondsField, { label: '最大时长（秒）', value: download?.maxDurationSeconds, global: applied.download.maxDurationSeconds, disabled,
        onChange: maxDurationSeconds => onChange({ ...draft, download: { ...download, maxDurationSeconds } }) }),
      h(Toggle, { label: '抖音下载', value: download?.douyinEnabled, global: applied.download.douyinEnabled, disabled,
        onChange: douyinEnabled => onChange({ ...draft, download: { ...download, douyinEnabled } }) }),
      h(Toggle, { label: '小红书下载', value: download?.xiaohongshuEnabled, global: applied.download.xiaohongshuEnabled, disabled,
        onChange: xiaohongshuEnabled => onChange({ ...draft, download: { ...download, xiaohongshuEnabled } }) }),
      h(Toggle, { label: '订阅视频下载', value: download?.subscriptionVideoEnabled, global: applied.download.subscriptionVideoEnabled, disabled,
        onChange: subscriptionVideoEnabled => onChange({ ...draft, download: { ...download, subscriptionVideoEnabled } }) }),
    ),
    h(Fields, { title: '屏蔽 SubX 响应', grid: false },
      h(MemberPicker, { key: target?.botId, ids: blacklistedUsers, disabled, target,
        onChange: ids => onChange({ ...draft, blacklistedUsers: ids }) }),
    ),
  )
}
