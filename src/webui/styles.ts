const border = '1px solid var(--subx-border)'

export const styles = {
  page: { maxWidth: 1140, margin: '0 auto', padding: 'clamp(14px, 3vw, 32px)', display: 'grid', gap: 18, minWidth: 0 },
  heading: { margin: 0, fontSize: 'clamp(24px, 4vw, 32px)', fontWeight: 680, lineHeight: 1.2 },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0 },
  between: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  stack: { display: 'grid', gap: 16, minWidth: 0 },
  fields: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 170px), 1fr))', gap: 12 },
  card: {
    background: 'var(--card-bg, var(--subx-glass))', border, borderRadius: 16, padding: 'clamp(16px, 2.5vw, 24px)',
    boxShadow: '0 6px 20px rgba(15,23,42,0.06)', backdropFilter: 'blur(14px)', minWidth: 0,
  },
  tabs: { display: 'flex', flexWrap: 'wrap', gap: 4, padding: 4, borderRadius: 24, background: 'var(--subx-fill)', width: 'fit-content' },
  muted: { margin: 0, color: 'var(--text-secondary, inherit)', fontSize: 13, lineHeight: 1.55, overflowWrap: 'anywhere' },
  title: { margin: 0, fontSize: 17, fontWeight: 650, overflowWrap: 'anywhere' },
  field: { display: 'grid', gap: 6, alignContent: 'start', minWidth: 0, fontSize: 14 },
  fieldset: { border: 0, margin: 0, padding: 0, minInlineSize: 0 },
  divider: { borderTop: border, paddingTop: 14 },
  list: { listStyle: 'none', margin: 0, padding: 3, display: 'grid', gap: 6, maxHeight: 320, overflowY: 'auto' },
} as const

export const stylesheet = `
.subx {
  --subx-glass: rgba(255,255,255,0.68);
  --subx-border: rgba(15,23,42,0.08);
  --subx-fill: var(--fill-quiet, rgba(15,23,42,0.055));
  --subx-hover: var(--fill-quiet-hover, rgba(15,23,42,0.09));
  --subx-input: var(--fill-input, rgba(255,255,255,0.65));
  --subx-selected: var(--fill-selected, rgba(244,114,182,0.15));
  --subx-pink: linear-gradient(135deg, #fb7185, #f472b6);
  --subx-switch-off: rgba(71,85,105,0.44);
  --subx-green: #176448;
  --subx-amber: #885311;
  --subx-red: #a82445;
  container: subx / inline-size;
  color-scheme: light;
  font-family: var(--font-ui, inherit);
}
.dark .subx {
  --subx-glass: rgba(35,29,43,0.72);
  --subx-border: rgba(255,255,255,0.12);
  --subx-fill: var(--fill-quiet, rgba(255,255,255,0.07));
  --subx-hover: var(--fill-quiet-hover, rgba(255,255,255,0.12));
  --subx-input: var(--fill-input, rgba(255,255,255,0.08));
  --subx-switch-off: rgba(226,232,240,0.35);
  --subx-green: #8adab5;
  --subx-amber: #ffd196;
  --subx-red: #fda6ba;
  color-scheme: dark;
}
.subx [hidden] { display: none !important; }
.subx :where(button, select, input, summary):focus-visible {
  outline: 2px solid var(--accent-ring, #be185d);
  outline-offset: 2px;
}
.subx .subx-button {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  min-height: 38px; border: 0; border-radius: 20px; padding: 7px 14px;
  background: var(--subx-fill); color: inherit; font: inherit; font-size: 14px; cursor: pointer;
}
.subx .subx-button:hover:not(:disabled) { background: var(--subx-hover); }
.subx .subx-tab { background: transparent; }
.subx .subx-primary:not(:disabled), .subx .subx-tab[aria-pressed=true] {
  background: var(--subx-pink); color: #fff; font-weight: 650;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.28), 0 3px 9px rgba(219,39,119,0.19);
  text-shadow: 0 1px 2px rgba(77,7,32,0.6);
}
.subx .subx-primary:hover:not(:disabled) { background: var(--subx-pink); filter: brightness(0.97); }
.subx .subx-button:disabled, .subx .subx-input:disabled { opacity: 0.55; cursor: default; }
.subx .subx-input {
  width: 100%; min-width: 0; min-height: 39px; border: 1px solid var(--subx-border);
  border-radius: 10px; padding: 7px 10px; background: var(--subx-input); color: inherit; font: inherit; box-sizing: border-box;
}
.subx input:is([type=checkbox], [type=radio]) { accent-color: #db2777; }
.subx .subx-group-toolbar {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr); align-items: end; gap: 10px 16px;
}
.subx .subx-group-toolbar > :not(.subx-bot-switcher, .subx-group-controls) { grid-column: 1 / -1; }
.subx .subx-bot-switcher { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
.subx .subx-bot {
  max-width: 100%; min-width: 0; border: 1px solid transparent; justify-content: flex-start;
  padding: 5px 10px 5px 6px; text-align: start;
}
.subx .subx-bot > span:last-child { display: grid; min-width: 0; overflow-wrap: anywhere; }
.subx .subx-bot .subx-avatar { flex-basis: 26px; width: 26px; height: 26px; border-radius: 50%; }
.subx .subx-bot[aria-pressed=true], .subx .subx-preset[aria-pressed=true] {
  border-color: color-mix(in srgb, currentColor 42%, transparent);
}
.subx .subx-group-controls {
  display: grid; grid-template-columns: minmax(160px, 1fr) auto; gap: 8px; align-items: end;
  grid-column: 2;
}
.subx .subx-group-layout {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); gap: 16px; align-items: start;
}
.subx .subx-choice {
  display: flex; align-items: center; gap: 9px; min-width: 0; padding: 8px 10px;
  border-radius: 10px; background: var(--subx-fill); overflow-wrap: anywhere;
}
.subx .subx-group-row { min-height: 48px; gap: 0; padding: 0; }
.subx .subx-group-row[data-selected=true] { box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 35%, transparent); }
.subx .subx-group-check { flex: 0 0 40px; align-self: stretch; display: grid; place-items: center; cursor: pointer; }
.subx .subx-group-check input { width: 16px; height: 16px; margin: 0; }
.subx .subx-group-open {
  display: grid; grid-template-columns: minmax(0, 1fr) auto auto; flex: 1; min-width: 0; align-self: stretch;
  align-items: center; gap: 8px; padding: 6px 9px 6px 0; border: 0; border-radius: 10px;
  background: transparent; color: inherit; font: inherit; font-size: 13px; text-align: start; cursor: pointer;
}
.subx .subx-group-open:hover .subx-group-action, .subx .subx-group-open[aria-pressed=true] .subx-group-action { text-decoration: underline; }
.subx .subx-group-status { display: flex; flex-wrap: wrap; gap: 4px; justify-content: flex-end; }
.subx .subx-group-action { white-space: nowrap; }
.subx .subx-toggle-row { justify-content: space-between; min-height: 44px; box-sizing: border-box; cursor: pointer; }
.subx .subx-switch {
  appearance: none; flex: 0 0 36px; position: relative; width: 36px; height: 22px; margin: 0; padding: 0;
  border: 0; border-radius: 99px; background: var(--subx-switch-off); cursor: inherit;
}
.subx .subx-switch::before {
  content: ''; position: absolute; top: 3px; inset-inline-start: 3px; width: 16px; height: 16px;
  border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(15,23,42,0.26);
}
.subx .subx-switch:checked { background: #f472b6; }
.subx .subx-switch:checked::before { inset-inline-start: 17px; }
.subx .subx-switch:disabled { opacity: 0.55; cursor: default; }
@media (forced-colors: active) {
  .subx .subx-switch { appearance: auto; }
  .subx .subx-switch::before { content: none; }
}
.subx .subx-gradient-preview { display: flex; align-items: center; height: 56px; padding: 0 12px; border-radius: 12px; }
.subx .subx-gradient-sample {
  padding: 6px 12px; border-radius: 8px; background: rgba(255,255,255,0.78); color: #152032;
  font-size: 12px; font-weight: 650;
}
.subx .subx-colors, .subx .subx-color-inputs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.subx .subx-color-inputs { grid-template-columns: 40px minmax(0, 1fr); gap: 6px; }
.subx .subx-color-picker {
  width: 100%; height: 39px; box-sizing: border-box; padding: 4px; border-radius: 10px;
  border: 1px solid var(--subx-border); background: var(--subx-input); cursor: pointer;
}
.subx .subx-color-picker::-webkit-color-swatch-wrapper { padding: 0; }
.subx .subx-color-picker::-webkit-color-swatch { border: 1px solid var(--subx-border); border-radius: 6px; }
.subx .subx-color-picker::-moz-color-swatch { border: 1px solid var(--subx-border); border-radius: 6px; }
.subx .subx-hex { font-variant-numeric: tabular-nums; }
.subx .subx-hex[aria-invalid=true] { border-color: var(--subx-red); }
.subx .subx-preset { min-height: 34px; padding: 5px 10px; border: 1px solid transparent; font-size: 13px; }
.subx .subx-preset-swatch { width: 17px; height: 17px; flex: 0 0 17px; border: 1px solid var(--subx-border); border-radius: 50%; }
.subx .subx-avatar {
  display: grid; place-items: center; position: relative; overflow: hidden; flex: 0 0 34px;
  width: 34px; height: 34px; border-radius: 11px; background: var(--subx-selected); font-weight: 650;
}
.subx .subx-avatar img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.subx .subx-badge {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 3px 9px; border-radius: 20px;
  background: var(--subx-fill); font-size: 12px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
}
.subx .subx-badge[data-tone=good] { color: var(--subx-green); background: color-mix(in srgb, currentColor 11%, transparent); }
.subx .subx-badge[data-tone=warning] { color: var(--subx-amber); background: color-mix(in srgb, currentColor 11%, transparent); }
.subx .subx-chip-remove { border: 0; background: transparent; color: inherit; cursor: pointer; padding: 2px 4px; }
.subx .subx-notice {
  margin: 0; padding: 9px 12px; background: var(--subx-fill); border-radius: 10px;
  font-size: 13px; overflow-wrap: anywhere;
}
.subx .subx-notice[role=alert] { color: var(--subx-red); }
.subx .subx-metric { padding: 9px 11px; border-radius: 10px; background: var(--subx-fill); }
.subx .subx-metric dt { font-size: 13px; color: var(--text-secondary, inherit); }
.subx .subx-metric dd { margin: 0; font-size: 17px; font-weight: 650; font-variant-numeric: tabular-nums; }
.subx details > summary { cursor: pointer; font-weight: 650; }
@container subx (max-width: 820px) {
  .subx .subx-group-toolbar, .subx .subx-group-layout { grid-template-columns: minmax(0, 1fr); }
  .subx .subx-group-controls { grid-column: 1; }
}
@container subx (max-width: 470px) {
  .subx .subx-group-controls { grid-template-columns: minmax(0, 1fr); justify-items: stretch; }
  .subx .subx-group-open { grid-template-columns: minmax(0, 1fr) auto; }
  .subx .subx-group-status { grid-column: 1; grid-row: 2; justify-content: flex-start; }
  .subx .subx-group-action { grid-column: 2; grid-row: 1 / 3; }
}
@media (max-width: 480px) {
  .subx nav { width: 100% !important; }
  .subx .subx-tab { flex: 1 1 42%; }
}
`
