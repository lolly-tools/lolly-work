/** The brand's own colours and names, read from the pack. */
import { catalogTokensAsset } from '../brand-admin.js';
import { buildThemeMaps, themeFromTokens } from '../brand-theme.js';
import { tokenColorRows } from './agents.js';
import { SERIES } from './charts.js';

// ── pack-token theming (plans/16 §2.1) ───────────────────────────────────────
// At boot, read the instance's mounted brand pack — the same DTCG tokens the
// tools consume (catalog/assets/<brand>/tokens/*.json, same shape as
// community/brand asset "type": "tokens" entries in catalog/assets/index.json)
// — and map ONLY chrome roles onto CSS custom properties: --accent (nav/
// focus/primary buttons) and, only when the pack clearly names distinct
// light+dark surface colors, a subtle tint on --plane/--surface. Chart series
// (--series-1/2/3) and status colors are NEVER touched — they stay the
// validated dataviz palette regardless of brand (styles.css hardcodes them).
// Every failure mode below — no pack mounted, 401/404, malformed tokens, no
// color that reads as primary/brand/accent, or an accent too low-contrast to
// use — returns early and leaves the neutral tokens exactly as they are; the
// CSS var() fallbacks in styles.css are what makes that silent.

// Theme-paired brand wordmark URLs, resolved from the pack (the gate reads them
// off /api/brand; the signed-in console reads them off the governed catalog
// index). Both variants are rendered and toggled by CSS (prefers-color-scheme +
// [data-theme]), so an OS/theme flip swaps the logo with no re-render. Stays null
// for blank packs (lolly-start) that ship no logo — the generic mark is kept.
export let brandLogos = { light: null, dark: null };

// The instance's IdP display name ("Keycloak", "SUSE ID", …) for sign-in and
// "managed by …" copy — set at boot from /api/auth/config; generic until then.
export let idpDisplayName = '';
/** Other console files change this through here: an import is read-only. */
export function setIdpDisplayName(value) { return idpDisplayName = value; }
export const idpName = () => idpDisplayName || 'your identity provider';

// Pick a horizontal brand wordmark for a theme from a catalog index, returning
// its served /catalog URL. Mirrors pickBrandLogoUrl() on the server: prefer the
// on-theme variant, then the brand-colour face (light) or white mono face (dark).
function pickLogoFromIndex(index, theme) {
  const assets = Array.isArray(index?.assets) ? index.assets : [];
  const has = (a, t) => Array.isArray(a?.tags) && a.tags.includes(t);
  const logos = assets.filter((a) => a?.type === 'vector' && has(a, 'logo'));
  if (!logos.length) return null;
  const horizontal = logos.filter((a) => has(a, 'horizontal'));
  const shaped = horizontal.length ? horizontal : logos;
  const themed = shaped.filter((a) => has(a, theme === 'dark' ? 'on-dark' : 'on-light'));
  const pool = themed.length ? themed : shaped;
  const prefer = theme === 'dark' ? ['white', 'green'] : ['green', 'black'];
  let pick = pool[0];
  for (const p of prefer) {
    const m = pool.find((a) => has(a, p));
    if (m) { pick = m; break; }
  }
  const fmtEntry = pick.formats?.find((f) => f.format === 'svg') ?? pick.formats?.[0];
  if (!fmtEntry?.url) return null;
  return fmtEntry.url.startsWith('/') ? fmtEntry.url : `/catalog/${fmtEntry.url}`;
}

// In-memory cache for the catalog asset index (shared by boot theming, design
// system tokens, federated source tokens, and the catalog view).
const ASSET_INDEX_TTL_MS = 60_000;
let _assetIndexCache = null;
let _assetIndexAt = 0;
let _assetIndexInflight = null;
export function invalidateCatalogAssetIndex() {
  _assetIndexCache = null;
  _assetIndexAt = 0;
}
export async function loadCatalogAssetIndex({ fresh = false } = {}) {
  if (!fresh && _assetIndexCache && Date.now() - _assetIndexAt < ASSET_INDEX_TTL_MS) {
    return _assetIndexCache;
  }
  if (!fresh && _assetIndexInflight) return _assetIndexInflight;
  const req = fetch('/catalog/assets/index.json', { credentials: 'same-origin' }).then(async (res) => {
    if (!res.ok) throw Object.assign(new Error(res.statusText || 'Failed to load catalog index'), { status: res.status });
    const data = await res.json();
    _assetIndexCache = data;
    _assetIndexAt = Date.now();
    return data;
  }).finally(() => { if (_assetIndexInflight === req) _assetIndexInflight = null; });
  _assetIndexInflight = req;
  return req;
}

// Authenticated console theming: read the mounted pack's tokens from the served
// (governed) catalog. On a gated instance this needs a session — which the
// signed-in console has — so the whole console is branded.
export async function applyPackTheme({ fresh = false } = {}) {
  let index;
  try {
    index = await loadCatalogAssetIndex({ fresh });
  } catch { return; }
  const asset = catalogTokensAsset(index);
  const fmtEntry = asset?.formats?.find((f) => f.format === 'json') ?? asset?.formats?.[0];
  if (!fmtEntry?.url) { brandLogos = { light: null, dark: null }; await themeFromTokens({}, () => ''); return; }
  let tokens;
  try {
    const url = fmtEntry.url.startsWith('/') ? fmtEntry.url : `/catalog/${fmtEntry.url}`;
    const tRes = await fetch(url, { credentials: 'same-origin' });
    if (!tRes.ok) return;
    tokens = await tRes.json();
  } catch { return; }
  const light = pickLogoFromIndex(index, 'light');
  const dark = pickLogoFromIndex(index, 'dark');
  brandLogos = { light: light ?? dark, dark: dark ?? light };
  await themeFromTokens(tokens, (file) => `/catalog/fonts/webfonts/${encodeURIComponent(file)}`);
}

// Load + parse the mounted pack's DTCG tokens into {light,dark} maps for the
// Design-system tab — the SAME catalog source boot theming consumes, so the tab
// shows the instance's real design system (every colour/type token the tools
// resolve), not the console's own chrome. Returns null on any failure mode (no
// pack, 401/404, no tokens asset, malformed) so the tab falls back cleanly.
export async function loadBrandTokenMaps() {
  let index;
  try {
    index = await loadCatalogAssetIndex();
  } catch { return null; }
  const asset = catalogTokensAsset(index);
  const fmtEntry = asset?.formats?.find((f) => f.format === 'json') ?? asset?.formats?.[0];
  if (!fmtEntry?.url) return null;
  let tokens;
  try {
    const url = fmtEntry.url.startsWith('/') ? fmtEntry.url : `/catalog/${fmtEntry.url}`;
    const tRes = await fetch(url, { credentials: 'same-origin' });
    if (!tRes.ok) return null;
    tokens = await tRes.json();
  } catch { return null; }
  let maps;
  try { maps = buildThemeMaps(tokens); } catch { return null; }
  const name = (asset?.name || asset?.id || '').replace(/\s+(brand\s+)?(design\s+)?tokens$/i, '').trim() || null;
  return { maps, name };
}

// Design tokens federated LIVE from connected sources (e.g. Penpot — plans/30 §5).
// The pack's own tokens asset carries no `provider`; a federated one does, so this
// is exactly the connected-source slice. Read-only inheritance into /design: parse
// each source's DTCG (the same parser the pack uses) and preview its palette. Only
// `ext/*` provider entries qualify — a materialized inst/* copy has `provider`
// stripped, so it reads as pack-owned, not "still connected".
export async function loadSourceTokenSets() {
  let index;
  try {
    index = await loadCatalogAssetIndex();
  } catch { return []; }
  const assets = (Array.isArray(index?.assets) ? index.assets : []).filter((a) => a?.type === 'tokens' && a?.provider);
  const out = [];
  for (const asset of assets.slice(0, 12)) {
    const fmtEntry = asset.formats?.find((f) => f.format === 'json') ?? asset.formats?.[0];
    if (!fmtEntry?.url) continue;
    try {
      const url = fmtEntry.url.startsWith('/') ? fmtEntry.url : `/catalog/${fmtEntry.url}`;
      const tRes = await fetch(url, { credentials: 'same-origin' });
      if (!tRes.ok) continue;
      const rows = tokenColorRows(buildThemeMaps(await tRes.json()).light);
      out.push({ id: asset.id, name: asset.name || asset.id, provider: asset.provider, rows });
    } catch { /* skip an unreadable / oversized set — best-effort, like the pack loader */ }
  }
  return out;
}

// Sign-in gate theming: the catalog is auth-gated, so before a session exists we
// read brand chrome from the dedicated unauthenticated /api/brand endpoint
// (tokens + a fonts base). Absent/404 → the gate stays neutral. This is what
// lets the login screen inherit the instance's brand.
export async function applyBrandChrome() {
  let data;
  try {
    const res = await fetch('/api/brand', { credentials: 'same-origin' });
    if (!res.ok) return;
    data = await res.json();
  } catch { return; }
  const fontsBase = typeof data?.fontsBase === 'string' ? data.fontsBase : '/api/brand/font/';
  const light = typeof data?.logos?.light === 'string' ? data.logos.light : null;
  const dark = typeof data?.logos?.dark === 'string' ? data.logos.dark : null;
  if (light || dark) brandLogos = { light: light ?? dark, dark: dark ?? light };
  await themeFromTokens(data?.tokens, (file) => `${fontsBase}${encodeURIComponent(file)}`);
}

// ── views ───────────────────────────────────────────────────────────────────
const SHELL_COLOR = { web: SERIES[0], tauri: SERIES[1], cli: SERIES[2] };
export const shellColorOf = (r) => SHELL_COLOR[r.shell] ?? 'var(--muted)';

// Shared "fleet by client" hbar rows: shell + engine as the label, count as the
// value, shell kept alongside for shellColorOf — used identically on Overview
// and the dedicated Fleet view.
export function fleetChartRows(clients) {
  return clients.map((c) => ({
    label: [c.info.shell, c.info.engine || null, c.info.platform || null]
      .filter(Boolean).join(' · '), value: c.count, shell: c.info.shell,
  }));
}
