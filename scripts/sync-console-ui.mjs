// SPDX-License-Identifier: MPL-2.0
// Share the web shell's no-build CSS primitives without importing its router or
// styling tool-authored documents. Run with --source <lolly checkout> to update.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const sourceIndex = process.argv.indexOf('--source');
if (sourceIndex < 0 || !process.argv[sourceIndex + 1]) throw new Error('Use --source <lolly checkout>');
const root = resolve(process.argv[sourceIndex + 1], 'shells/web/src/styles');
const read = file => readFileSync(resolve(root, file), 'utf8');
const slice = (text, start, end) => {
  const a = text.indexOf(start);
  const b = end ? text.indexOf(end, a + start.length) : text.length;
  if (a < 0 || b < 0) throw new Error(`Missing web-shell boundary: ${start}`);
  return text.slice(a, b);
};

// The admin's theme adapter resolves pack colors to CSS colors, whereas the web
// shell uses HSL triples. Only the color notation changes; the components and
// semantic names remain shared, including instance brand overrides.
const colors = {
  foreground: '--ink',
  'card-foreground': '--ink',
  'popover-foreground': '--ink',
  'muted-foreground': '--muted',
  background: '--plane',
  card: '--surface',
  popover: '--surface',
  muted: '--grid',
  secondary: '--grid',
  primary: '--accent',
  'primary-text': '--accent-text',
  'primary-foreground': '--on-accent',
  border: '--baseline',
  input: '--baseline',
  ring: '--accent',
  destructive: '--critical',
  'destructive-text': '--critical',
  accent: '--grid',
};

const adapt = text => text.replace(/hsla?\(var\(--([\w-]+)(?:,\s*[^)]+)?\)(?:\s*\/\s*([.\d]+))?\)/g, (all, name, alpha) => {
  if (!colors[name]) throw new Error(`Unmapped web-shell color: ${name}`);
  return alpha
    ? `color-mix(in srgb, var(${colors[name]}) ${Number((Number(alpha) * 100).toFixed(2))}%, transparent)`
    : `var(${colors[name]})`;
});

const tokens = read('tokens.css');
const fields = read('parts/fields.css');
const buttons = read('parts/buttons.css');
const chips = read('parts/chips.css');
const disclosure = read('parts/disclosure.css');
const dialogs = read('parts/dialogs.css');
const a11y = read('parts/a11y.css');
const focusReticle = read('parts/focus-reticle.css');
const spotlight = read('parts/spotlight.css');

const foundation = slice(tokens, '/* @generated-chrome-tokens start */', '/* @generated-chrome-tokens end */')
  .replace(/  --font-(?:brand|mono):[^\n]*\n/g, '');
const semantics = slice(tokens, '/* @generated-ui-semantics start */', '/* @generated-ui-semantics end */');
const liquidGlass = slice(tokens, '/* ── Liquid Glass material tokens', 'html[data-a11y-contrast="high"] {');

const fieldParts = (slice(fields, ':root {', '/* ─── Numeric field') + slice(fields, '/* ─── Checkbox + radio', '/* ─── Range'))
  .replace(
    /(\.field-input,\n\.field-select \{[\s\S]*?)border-radius: var\(--ui-radius-panel\);/,
    '$1border-radius: var(--ui-radius-control);',
  );

const buttonBase = slice(buttons, '.btn,', '/* Primary -').replace('.btn,', '.btn,\n:where(button),');
const buttonPrimary = slice(buttons, '.btn--primary,', '/* Identical `filter: brightness(1.08)`')
  .replace(/\.btn--primary,[\s\S]*?\.be-cta\s*\{/, '.btn--primary,\n.primary,\n.modal .modal-primary {');
const buttonPrimaryHover = slice(buttons, '.btn--primary:hover:not(:disabled),', '/* Danger -')
  .replace(/\.btn--primary:hover:not\(:disabled\),[\s\S]*?\.cropper-btn--primary:hover\s*\{/, '.btn--primary:hover:not(:disabled),\n.primary:hover:not(:disabled),\n.modal .modal-primary:hover {');
const buttonDangerAndClose = slice(buttons, '/* Danger -', '/* Glass -');
const buttonGlass = slice(buttons, '.btn--glass,', null)
  .replace(/\.btn--glass,[\s\S]*?\.lang-fab\s*\{/, '.btn--glass {');

const chipParts = slice(chips, '/* ═══ Chips', null)
  .replace('.chip,\n.dash-chip {   /* dashboard.css - mono glance chip, see the note below */', '.chip {')
  .replace(/\.chip\[hidden\],[\s\S]*?\.plat-stat\[hidden\]\s*\{[^\n]*\n/, '.chip[hidden],\n.chip--count[hidden],\n.chip--stat[hidden] {\n')
  .replace(/\.chip--count,[\s\S]*?\.plat-ramp-count\s*\{[^\n]*\n/, '.chip--count {\n')
  .replace(/\.chip--flag,[\s\S]*?\.be-ps-chip\s*\{[^\n]*\n/, '.chip--flag {\n')
  .replace(/\.chip--status,[\s\S]*?\.cat-stat-tag\s*\{[\s\S]*?\n\s*text-transform: capitalize;/, '.chip--status {\n  text-transform: capitalize;')
  .replace('.chip--stat,\n.plat-stat {   /* platform.css */', '.chip--stat {')
  .replace('.card,\n.plat-section {   /* platform.css */', '.card {')
  .replace(/\.card--sub,[\s\S]*?\.cat-stat-tile\s*\{[\s\S]*?background: var\(--ui-color-surface-canvas\);/, '.card--sub {\n  background: var(--ui-color-surface-canvas);')
  .replace(/\.section-header,[\s\S]*?\.be-panel-head\s*\{[^\n]*\n/, '.section-header {\n')
  .replace('.section-header-eyebrow,\n.start-eyebrow {   /* start.css */', '.section-header-eyebrow {')
  .replace(/\.section-header-title,[\s\S]*?\.be-panel-title\s*\{[^\n]*\n/, '.section-header-title {\n')
  .replace(/\.section-header-sub,[\s\S]*?\.be-panel-sub\s*\{[^\n]*\n/, '.section-header-sub {\n');

const disclosureArrow = slice(disclosure, '/* ── The default disclosure arrow', '.plat-section {')
  .replace(/:where\(summary\):not\(:where\([^)]+\) \*\)/g, ':where(summary)');
const disclosureCards = slice(disclosure, '.section-card,', '/* Fallback for browsers without the native content wrapper. */')
  .replace('.section-card,\n.export-audio {', '.section-card {')
  .replace(/,\n\.plat-section-summary:hover \.plat-section-title,\n\.plat-section-summary:hover \.plat-section-chev/, '')
  .replace(/,\n\s*\.plat-section(?:-summary|-title|-chev|-body)?[^\n{]*/g, '')
  .replace(', .plat-section-chev', '')
  .replace(/\.plat-section\[open\][^\n]+\n/, '')
  .replace(/,\n\.cmyk-(?:head|icon|hint)[^\n{]*/g, '')
  .replace(/\.section-card,\n\.export-audio,\n\.lp-sec,\n\.input-section \{/, '.section-card {')
  .replace('.section-card .export-audio,\n', '')
  .replace(/\.section-card\.is-open,[\s\S]*?\.input-section\[open\] \{/, '.section-card.is-open,\ndetails.section-card[open] {')
  .replace(/,\n\.input-section\[open\] \.input-section-summary(?::dir\(rtl\))?::after/g, '')
  .replace(/,\n\.input-section-body \{/, ' {')
  .replace(/\.input-section-body \{[\s\S]*?\}\n/, '')
  .replace(/,\n\.input-section-summary(?::hover|:dir\(rtl\))?(?:::after)?/g, '')
  .replace(/\.input-section-title[^\n]+\n/, '')
  .replace(/\.input-section-icon,\n/, '')
  .replace(/\.input-section-icon svg,\n\.lp-sec-head > svg,\n/, '')
  .replace(/\.input-section-summary:focus-visible,\n/, '')
  .replace(/\.section-card:has\([^\n]+\),\n\.lp-sec:has\([^\n]+\),\n\.input-section:has\([^\n]+\) \{/, '.section-card:has(> :is(.section-card-head, .section-card-summary):focus-visible) {')
  .replace(/:is\(\.input-section, \.section-card, \.lp-sec, \.export-audio\)/, '.section-card');

const dialogParts = slice(dialogs, '/* ─── Modal primitive', '/* View loading lives in shared chrome');

const a11yHidden = slice(a11y, '\n[hidden] {\n', '/* ─── Large text');
const a11yLargeText = slice(a11y, ':root {\n  /* Declared unconditionally', '/* ─── High-contrast focus ring');

const focusSnapKeyframes = slice(focusReticle, '@keyframes lolly-focus-snap {', ':focus-visible:not(')
  .replace(/^ {2}/gm, '');
const focusSnapRule = `:where(:focus-visible):not(:where([tabindex="-1"], main, .skip)) {
  outline: 2.5px solid var(--ui-color-focus-ring);
  outline-offset: 3px;
  animation: lolly-focus-snap var(--dur-2) var(--ease-spring-snappy) 1;
}
:is(.persona, .settings-link, .docs-pager-link):focus-visible,
.card:has(> a.card-primary-link:focus-visible) {
  outline: 2.5px solid var(--ui-color-focus-ring);
  outline-offset: 3px;
  animation: lolly-focus-snap var(--dur-2) var(--ease-spring-snappy) 1;
}
`;

const spotlightParts = slice(spotlight, '.spotlight-backdrop {', '/* ─── The Ask Lolly row')
  .replace(/\/\* Top-bar desktop Search trigger[\s\S]*?\n\}\n(?=\.spotlight-opt-title)/, '');

const hash = createHash('sha256')
  .update(tokens + fields + buttons + chips + disclosure + dialogs + a11y + focusReticle + spotlight)
  .digest('hex');

const osDarkSync = `
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --field-tick: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%230d131a' stroke-width='3.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='20 6 9 17 4 12'/%3E%3C/svg%3E");
    --ui-liquid-glass-bg: linear-gradient(180deg, hsl(0 0% 100% / 0.14) 0%, color-mix(in srgb, var(--surface) 62%, transparent) 100%);
    --ui-liquid-glass-lens: linear-gradient(180deg, hsl(0 0% 100% / 0.22) 0%, hsl(0 0% 100% / 0.11) 100%);
    --ui-liquid-glass-icon-bg: linear-gradient(155deg, hsl(0 0% 100% / 0.15) 0%, color-mix(in srgb, var(--accent) 14%, transparent) 100%);
    --ui-effect-liquid-glass: inset 0 1px 0.5px hsl(0 0% 100% / 0.26), inset 0 -1px 1px hsl(0 0% 0% / 0.36), 0 0 0 0.5px hsl(0 0% 100% / 0.12), 0 10px 28px -4px hsl(0 0% 0% / 0.44);
    --ui-effect-liquid-glass-lens: inset 0 1px 0.5px hsl(0 0% 100% / 0.34), 0 0 0 0.5px hsl(0 0% 100% / 0.14), 0 3px 10px hsl(0 0% 0% / 0.36);
    --ui-effect-liquid-glass-icon: inset 0 1px 0.5px hsl(0 0% 100% / 0.24), inset 0 -1px 1px hsl(0 0% 0% / 0.32), 0 0 0 0.5px hsl(0 0% 100% / 0.10), 0 4px 12px -2px hsl(0 0% 0% / 0.32);
  }
}
`;

const composed = [
  foundation,
  semantics,
  liquidGlass,
  a11yHidden,
  a11yLargeText,
  focusSnapKeyframes,
  focusSnapRule,
  fieldParts,
  buttonBase,
  buttonPrimary,
  buttonPrimaryHover,
  buttonDangerAndClose,
  buttonGlass,
  chipParts,
  disclosureArrow,
  disclosureCards,
  dialogParts,
  spotlightParts,
].join('\n');

const output = `/* SPDX-License-Identifier: MPL-2.0
 * Generated from the Lolly web shell. Do not edit component recipes here.
 * Source CSS SHA-256: ${hash}
 * Update: node scripts/sync-console-ui.mjs --source <lolly checkout>
 */\n:root { --space: 8px; --a11y-os-fs: 1; --a11y-fs: var(--a11y-os-fs, 1); --font-brand: var(--font-sans, var(--font-sys)); --font-mono: var(--font-mono-sys); }\n`
  + adapt(composed)
  + osDarkSync;

const target = new URL('../console/shell-controls.css', import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== output) throw new Error('Console primitives differ from the selected web shell; regenerate them.');
} else writeFileSync(target, output);
console.log('Console primitives match the web shell.');
