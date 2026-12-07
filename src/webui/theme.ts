import { createElement as h } from 'react'
import { styles } from './styles.js'
import type { Settings, SettingsProps } from './types.js'
import { Card, Notice, SelectField, TextField, ToggleRow } from './ui.js'

const nightModes = [{ value: 'off', label: '关闭' }, { value: 'on', label: '开启' }, { value: 'timed', label: '定时' }] as const
const presets = [
  { label: '默认柔紫青', colors: ['#D8C7F1', '#BFE6E2'] },
  { label: '樱花粉蓝', colors: ['#FBC2EB', '#A6C1EE'] },
  { label: '日落暖杏', colors: ['#FAD0C4', '#F6D365'] },
  { label: '森系薄荷', colors: ['#D4FC79', '#96E6A1'] },
  { label: '冰川天蓝', colors: ['#C2E9FB', '#A1C4FD'] },
] as const
const hexColor = /^#[0-9a-f]{6}$/i

function ColorField({ label, value, color, error, onChange }: {
  label: string; value: string; color: string; error?: string; onChange: (value: string) => void
}) {
  const message = !hexColor.test(value) ? '请输入 6 位 #HEX 色值。' : error
  return h('div', { style: styles.field },
    h('span', null, label),
    h('div', { className: 'subx-color-inputs' },
      h('input', {
        type: 'color', value: color, className: 'subx-color-picker', 'aria-label': `选择${label}`,
        onChange: (event: { currentTarget: HTMLInputElement }) => onChange(event.currentTarget.value.toUpperCase()),
      }),
      h('input', {
        type: 'text', className: 'subx-input subx-hex', value, 'aria-label': `${label} #HEX`, 'aria-invalid': Boolean(message),
        autoComplete: 'off', spellCheck: false,
        onChange: (event: { currentTarget: HTMLInputElement }) => onChange(event.currentTarget.value),
      }),
    ),
    message && h(Notice, { error: true, children: message }),
  )
}

export function CardTheme({ config, applied }: SettingsProps) {
  const { rendering } = config.value
  const { errors } = config
  const update = (next: Partial<Settings['rendering']>) => config.setValue({ ...config.value, rendering: { ...rendering, ...next } })
  const startValid = hexColor.test(rendering.gradientColor1)
  const endValid = hexColor.test(rendering.gradientColor2)
  const color1 = startValid ? rendering.gradientColor1 : applied.rendering.gradientColor1
  const color2 = endValid ? rendering.gradientColor2 : applied.rendering.gradientColor2

  return h(Card, { title: '卡片主题' },
    h('fieldset', { disabled: config.saving, style: { ...styles.fieldset, ...styles.stack } },
      h('div', { style: styles.fields },
        h(SelectField<Settings['rendering']['nightMode']>, {
          label: '深色模式', value: rendering.nightMode, options: nightModes, onChange: nightMode => update({ nightMode }),
        }),
        h(TextField, { label: '定时开始', type: 'time', value: rendering.nightStart, required: true, onChange: nightStart => update({ nightStart }) }),
        h(TextField, { label: '定时结束', type: 'time', value: rendering.nightEnd, required: true, onChange: nightEnd => update({ nightEnd }) }),
      ),
      rendering.nightMode === 'timed' && h('p', { style: styles.muted }, '定时使用北京时间（UTC+8）。'),
      h('div', { style: styles.fields },
        h(ToggleRow, { label: '显示内容 ID', value: rendering.showId, onChange: showId => update({ showId }) }),
        h(ToggleRow, { label: '显示内容类型标签', value: rendering.showTypeBadge, onChange: showTypeBadge => update({ showTypeBadge }) }),
      ),
      ...['rendering', 'rendering.nightMode', 'rendering.nightStart', 'rendering.nightEnd', 'rendering.showId', 'rendering.showTypeBadge']
        .filter(path => errors[path]).map(path => h(Notice, { key: path, error: true, children: errors[path] })),
      h('div', { style: { ...styles.stack, ...styles.divider, gap: 12 } },
        h('h3', { style: { margin: 0, fontSize: 14, fontWeight: 650 } }, '背景渐变色'),
        h('div', {
          className: 'subx-gradient-preview', role: 'img', 'aria-label': `渐变预览 ${color1} 至 ${color2}`,
          style: { background: `linear-gradient(135deg, ${color1}, ${color2})` },
        }, h('span', { className: 'subx-gradient-sample', 'aria-hidden': true }, '卡片预览')),
        h('div', { className: 'subx-colors' },
          h(ColorField, { label: '起始色', value: rendering.gradientColor1, color: color1, error: errors['rendering.gradientColor1'],
            onChange: gradientColor1 => update({ gradientColor1 }) }),
          h(ColorField, { label: '结束色', value: rendering.gradientColor2, color: color2, error: errors['rendering.gradientColor2'],
            onChange: gradientColor2 => update({ gradientColor2 }) }),
        ),
        h('div', { style: styles.row, role: 'group', 'aria-label': '预设配色' }, ...presets.map(({ label, colors: [gradientColor1, gradientColor2] }) =>
          h('button', {
            key: label, type: 'button', className: 'subx-button subx-preset',
            'aria-pressed': startValid && endValid && color1.toUpperCase() === gradientColor1 && color2.toUpperCase() === gradientColor2,
            onClick: () => update({ gradientColor1, gradientColor2 }),
          }, h('span', { 'aria-hidden': true, className: 'subx-preset-swatch', style: { background: `linear-gradient(135deg, ${gradientColor1}, ${gradientColor2})` } }), label),
        )),
      ),
    ),
  )
}
