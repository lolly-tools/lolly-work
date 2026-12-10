// SPDX-License-Identifier: MPL-2.0
import { themeFromTokens } from './brand-theme.js';

const root = document.documentElement;
const theme = document.getElementById('landing-theme');
const modes = ['light', 'dark', 'brand'];
function setTheme(value) {
  if (modes.includes(value)) root.dataset.theme = value;
  else root.removeAttribute('data-theme');
  if (theme) theme.value = value || 'system';
}
function syncLargeText(value) {
  if (value === '1') root.setAttribute('data-a11y-text', 'large');
  else root.removeAttribute('data-a11y-text');
}
try { setTheme(localStorage.getItem('lw-theme')); syncLargeText(localStorage.getItem('lw-large-text')); } catch { setTheme(null); }
theme?.addEventListener('change', () => {
  setTheme(theme.value);
  try { if (modes.includes(theme.value)) localStorage.setItem('lw-theme', theme.value); else localStorage.removeItem('lw-theme'); } catch { /* Theme still works without storage. */ }
});
window.addEventListener('storage', event => {
  if (event.key === 'lw-theme') setTheme(event.newValue);
  if (event.key === 'lw-large-text') syncLargeText(event.newValue);
});

async function loadBrand() {
  try {
    const response = await fetch('/api/brand', { credentials: 'same-origin' });
    if (!response.ok) return;
    const brand = await response.json();
    // Use only the instance-owned public logo routes. Tokens never create markup.
    for (const mode of ['light', 'dark']) {
      const img = document.querySelector(`[data-brand-logo="${mode}"]`);
      const path = brand?.logos?.[mode] ?? brand?.logos?.[mode === 'light' ? 'dark' : 'light'];
      // /api/brand names a revision-addressed route (/api/brand/r/<sha256>/logo/<mode>); the
      // unaddressed /api/brand/logo/<mode> is accepted too.
      if (img && /^\/api\/brand\/(?:r\/[0-9a-f]{64}\/)?logo\/(light|dark)$/.test(path ?? '')) {
        img.src = path;
        img.addEventListener('error', () => { img.hidden = true; }, { once: true });
        img.hidden = false;
      }
    }
    await themeFromTokens(brand?.tokens, file => `/api/brand/font/${encodeURIComponent(file)}`);
  } catch { /* The page remains usable with its default theme. */ }
}
void loadBrand();
