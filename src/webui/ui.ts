import { createElement as h, useCallback, useEffect, useState, type ReactNode } from 'react'
import { SchemaForm } from '@luckylillia-dev/plugin-sdk/webui'
import type { Settings, SettingsProps } from './types.js'
import { styles } from './styles.js'

export function Button({ children, onClick, active, disabled, type = 'button', label }: {
  children?: ReactNode; onClick?: () => void; active?: boolean; disabled?: boolean
  type?: 'button' | 'submit'; label?: string
}) {
  return h('button', { type, onClick, disabled, 'aria-label': label, className: `subx-button${active ? ' subx-primary' : ''}` }, children)
}

export function Card({ title, children }: { title: string; children?: ReactNode }) {
  return h('section', { style: { ...styles.card, ...styles.stack } }, h('h2', { style: styles.title }, title), children)
}

export function Badge({ children, tone }: { children: ReactNode; tone?: 'good' | 'warning' }) {
  return h('span', { className: 'subx-badge', 'data-tone': tone }, children)
}

export function SelectField<T>({ label, value, options, onChange, placeholder = '请选择', disabled }: {
  label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void
  placeholder?: string; disabled?: boolean
}) {
  const selected = options.findIndex(option => option.value === value)
  return h('label', { style: styles.field }, label, h('select', {
    className: 'subx-input', value: selected < 0 ? '' : String(selected), disabled: disabled || !options.length,
    onChange: (event: { currentTarget: HTMLSelectElement }) => {
      const index = event.currentTarget.value
      const option = index === '' ? undefined : options[Number(index)]
      if (option) onChange(option.value)
    },
  }, selected < 0 && h('option', { value: '', disabled: true }, placeholder),
  ...options.map((option, index) => h('option', { key: index, value: String(index) }, option.label))))
}

export function TextField({ label, value, onChange, type = 'text', placeholder, disabled, min = 0, max, required, autoComplete, onEnter, hint }: {
  label: string; value: string; onChange: (value: string) => void; type?: 'text' | 'number' | 'time' | 'search' | 'password';
  placeholder?: string; disabled?: boolean; min?: number; max?: number; required?: boolean; autoComplete?: string
  onEnter?: () => void; hint?: string
}) {
  return h('label', { style: styles.field }, label, h('input', {
    value, type, placeholder, disabled, required, autoComplete, className: 'subx-input',
    min: type === 'number' ? min : undefined, max, step: type === 'number' ? 1 : undefined,
    onChange: (event: { currentTarget: HTMLInputElement }) => onChange(event.currentTarget.value),
    onKeyDown: onEnter && ((event: KeyboardEvent) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault()
        onEnter()
      }
    }),
  }), hint && h('span', { style: styles.muted }, hint))
}

export function Check({ children, value, onChange, disabled }: {
  children: ReactNode; value: boolean; onChange: (value: boolean) => void; disabled?: boolean
}) {
  return h('label', { className: 'subx-choice' }, h('input', {
    type: 'checkbox', checked: value, disabled,
    onChange: (event: { currentTarget: HTMLInputElement }) => onChange(event.currentTarget.checked),
  }), children)
}

export function ToggleRow({ label, value, onChange, disabled }: {
  label: string; value: boolean; onChange: (value: boolean) => void; disabled?: boolean
}) {
  return h('label', { className: 'subx-choice subx-toggle-row' }, label, h('input', {
    type: 'checkbox', role: 'switch', className: 'subx-switch', checked: value, disabled,
    onChange: (event: { currentTarget: HTMLInputElement }) => onChange(event.currentTarget.checked),
  }))
}

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return h('p', { role: error ? 'alert' : 'status', className: 'subx-notice' }, children)
}

export function ConfigFields({ config, fields }: { config: SettingsProps['config']; fields: (keyof Settings)[] }) {
  const { '': _rootError, ...errors } = config.errors
  return h(SchemaForm, {
    schema: config.schema, fields, value: config.value, onChange: config.setValue, errors,
    onClearSecret: config.clearSecret,
  })
}

export function GlobalSave({ config, label = '保存全局设置' }: { config: SettingsProps['config']; label?: string }) {
  return h('div', { style: { ...styles.between, ...styles.divider } },
    h('span', { style: styles.muted }, '保存会一并应用其他页面的全局草稿。'),
    h(Button, { active: true, disabled: config.saving, onClick: () => config.save(), children: config.saving ? '正在保存…' : label }),
  )
}

export function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

type ResourceState<T> = { data: T | null; loading: boolean; error: string }

export function useResource<T>(load: (() => Promise<T>) | null) {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ load: typeof load; revision: number; state: ResourceState<T> } | null>(null)
  useEffect(() => {
    if (!load) return
    let current = true
    load().then(data => {
      if (current) setResult({ load, revision, state: { data, loading: false, error: '' } })
    }).catch(reason => {
      if (current) setResult({ load, revision, state: { data: null, loading: false, error: errorMessage(reason) } })
    })
    return () => { current = false }
  }, [load, revision])

  const reload = useCallback(() => setRevision(value => value + 1), [])
  const state = result && result.load === load && result.revision === revision
    ? result.state : { data: null, loading: Boolean(load), error: '' }
  return { ...state, reload }
}

export function ResourceStatus({ loading, error, reload }: { loading: boolean; error: string; reload: () => void }) {
  if (error) return h('div', { style: styles.row }, h(Notice, { error: true, children: error }), h(Button, { onClick: reload, children: '重试' }))
  return loading ? h(Notice, { children: '正在加载…' }) : null
}
