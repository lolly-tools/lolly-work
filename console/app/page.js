/** The page itself: the API client, small DOM helpers and shared messages. */
import { docsHref, setDocsBase } from '../docs-links.js';
import { consoleReducedMotion } from '../app.js';

export const resolveDocHref = (page = '', anchor = '') =>
  typeof docsHref === 'function'
    ? docsHref(page, anchor)
    : `/info/${page ? `${page}.html` : ''}${anchor ? `#${encodeURIComponent(anchor)}` : ''}`;
export const applyDocsBase = (base) => {
  if (typeof setDocsBase === 'function') setDocsBase(base);
};

export const $app = document.getElementById('app');
export const $tip = document.getElementById('tip');
const $live = document.getElementById('live');

// Push transient status to the single shared polite live region (index.html),
// so state changes (view loaded, a confirm armed, an action's result) are
// announced to assistive tech without a visual-only cue. Clearing first makes a
// repeated identical message re-announce.
export function announce(msg) {
  const live = document.querySelector('dialog[open] .sheet-live') || $live;
  if (!live) return;
  live.textContent = '';
  requestAnimationFrame(() => { live.textContent = msg; });
}

// Visible transient confirmation for a successful mutation (revoke, save, send,
// …) that ALSO announces to assistive tech — so every success reads the same
// way instead of a silent page flash. One toast at a time; auto-dismisses.
// Scroll a just-opened panel into view, honouring reduced-motion.
export function scrollIntoViewMotionSafe(node) {
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  node.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'nearest' });
}

let _toastTimer = null;
export function toast(msg) {
  announce(msg);
  let t = document.getElementById('toast');
  if (!t) {
    t = el('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(t);
  }
  (document.querySelector('dialog[open]') || document.body).append(t);
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ── api ─────────────────────────────────────────────────────────────────────
export async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { ...(opts.body ? { 'content-type': 'application/json' } : {}) },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  // `body` keeps the whole answer: a 409 can carry the current state (a
  // request someone else answered, the live invitation for an address).
  if (!res.ok) throw Object.assign(new Error(data?.error?.message ?? res.statusText), { status: res.status, code: data?.error?.code, field: data?.error?.field, body: data });
  if (path === '/api/v1/groups' && Array.isArray(data?.groups)) noteGroups(data.groups);
  if (path === '/api/v1/programmes' && Array.isArray(data?.programmes)) for (const p of data.programmes) programmeGroupNames.set(p.group, p.name);
  return data;
}

// Partner programme groups read as the programme's name wherever an admin
// reads or picks a group (plans/82 M1), never as the internal group id. The
// names come from the programmes list, or from the groups list, whose
// programme groups carry "Partner programme: <name>" as their description.
export const programmeGroupNames = new Map();
const PROGRAMME_GROUP_NOTE = 'Partner programme: ';
export function noteGroups(list) {
  for (const g of list) {
    if (typeof g?.name === 'string' && g.name.startsWith('programme-') && typeof g.description === 'string' && g.description.startsWith(PROGRAMME_GROUP_NOTE)) {
      programmeGroupNames.set(g.name, g.description.slice(PROGRAMME_GROUP_NOTE.length));
    }
    // A company's group carries "Partner company: <name> (<programme>)".
    const company = typeof g?.name === 'string' && g.name.startsWith('company-') && typeof g.description === 'string'
      ? /^Partner company: (.+) \((.+)\)$/.exec(g.description) : null;
    if (company) companyGroupNames.set(g.name, { name: company[1], programme: company[2] });
  }
}
export const companyGroupNames = new Map();
export function groupLabel(name) {
  const programme = programmeGroupNames.get(name);
  if (programme) return `${programme} (partner programme)`;
  const company = companyGroupNames.get(name);
  return company ? `${company.name} (company in ${company.programme})` : name;
}

// A system key read as words: a capital first letter and hyphens as spaces
// ("brand-manager" reads "Brand manager").
export function keyWords(key) {
  const text = String(key ?? '').replace(/-+/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : '';
}
export const roleLabel = (role) => keyWords(role);
export const CHANNEL_NAMES = {
  linkedin: 'LinkedIn', instagram: 'Instagram', facebook: 'Facebook', threads: 'Threads', tiktok: 'TikTok', youtube: 'YouTube',
  bluesky: 'Bluesky', mastodon: 'Mastodon', peertube: 'PeerTube', misskey: 'Misskey', lemmy: 'Lemmy', discord: 'Discord', x: 'X', general: 'General',
};
export const channelName = (channel) => CHANNEL_NAMES[channel] || keyWords(channel || 'general');
const RESULT_NAMES = { views: ['view', 'views'], likes: ['like', 'likes'], comments: ['comment', 'comments'], shares: ['share', 'shares'], saves: ['save', 'saves'], clicks: ['click', 'clicks'] };
/** "1,204 views · 35 likes": only the totals the platform reported. */
export const resultsLine = (results) => Object.entries(RESULT_NAMES)
  .filter(([key]) => Number.isFinite(results?.[key]))
  .map(([key, names]) => `${fmt(results[key])} ${names[results[key] === 1 ? 0 : 1]}`).join(' · ');
/** Averages per channel, so a busy channel does not win by posting more. */
export function channelAverages(slots) {
  const channels = new Map();
  for (const { channel, results } of slots) {
    if (!results || !resultsLine(results)) continue;
    const row = channels.get(channel) ?? { channel, posts: 0, views: 0, viewPosts: 0, interactions: 0 };
    row.posts++;
    if (Number.isFinite(results.views)) { row.views += results.views; row.viewPosts++; }
    for (const key of ['likes', 'comments', 'shares', 'saves']) row.interactions += results[key] || 0;
    channels.set(channel, row);
  }
  return [...channels.values()]
    .map((row) => ({ channel: row.channel, posts: row.posts, views: row.viewPosts ? row.views / row.viewPosts : null, interactions: row.interactions / row.posts }))
    .sort((a, b) => b.interactions - a.interactions);
}

// ── tiny dom helpers ────────────────────────────────────────────────────────
export function el(tag, attrs = {}, ...children) {
  const node = tag.includes(':svg')
    ? document.createElementNS('http://www.w3.org/2000/svg', tag.replace(':svg', ''))
    : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.setAttribute('class', v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  // These classes use the web shell's shared CSS primitives. Real controls
  // retain keyboard, label, validation and indeterminate-state behavior.
  if (tag === 'input') {
    if (node.type === 'checkbox') node.classList.add('field-check');
    else if (node.type === 'radio') node.classList.add('field-radio');
    else if (!['hidden', 'range', 'color', 'file', 'submit', 'button'].includes(node.type)) node.classList.add('field-input');
  } else if (tag === 'textarea') node.classList.add('field-input');
  else if (tag === 'select') node.classList.add('field-select');
  for (const c of children.flat()) {
    if (c === null || c === undefined) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}
export const fmt = (n) => n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K` : String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function svgIcon(paths, cls = 'nav-ico', strokeWidth = '1.75') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const attrs = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': strokeWidth,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  };
  if (cls) attrs.class = cls;
  for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
  s.innerHTML = paths;
  return s;
}

const _copyTimers = new WeakMap();
export function flashCopied(btn, idleLabel = 'Copy', copiedLabel = 'Copied \u2713') {
  clearTimeout(_copyTimers.get(btn));
  btn.textContent = copiedLabel;
  btn.classList.add('is-copied');
  _copyTimers.set(btn, setTimeout(() => {
    btn.textContent = idleLabel;
    btn.classList.remove('is-copied');
  }, 1600));
}

// Tabs use the shell's segmented-control vocabulary, with independent panels
// so switching tasks never drops typed filters or selection.
export function sectionTabs(name, sections, initial = sections[0]?.id, onSelect = () => {}) {
  const tablist = el('div', { class: 'section-tabs', role: 'tablist', 'aria-label': name });
  const indicator = el('span', { class: 'section-tabs-indicator', 'aria-hidden': 'true' });
  const buttons = new Map(), panels = new Map(), counts = new Map();
  let activeId = null, indicatorPlaced = false;
  const placeIndicator = (animate = false) => {
    const button = activeId ? buttons.get(activeId) : null;
    if (!button || !tablist.isConnected || button.offsetWidth === 0) {
      indicator.style.opacity = '0';
      return;
    }
    const inset = button.offsetWidth > 28 ? 10 : 0;
    const x = button.offsetLeft + inset;
    const w = Math.max(1, button.offsetWidth - inset * 2);
    const y = button.offsetTop + button.offsetHeight + 3;
    const shouldAnimate = animate && indicatorPlaced && !consoleReducedMotion();
    indicator.classList.toggle('is-ready', shouldAnimate);
    indicator.style.transform = `translate3d(${x}px, ${y}px, 0) scaleX(${w})`;
    indicator.style.opacity = '1';
    indicatorPlaced = true;
  };
  const select = (id, focus = false, animate = true) => {
    if (!buttons.has(id)) return;
    activeId = id;
    for (const [key, button] of buttons) {
      button.setAttribute('aria-selected', String(key === id));
      button.tabIndex = key === id ? 0 : -1;
      panels.get(key).hidden = key !== id;
      if (key === id) requestAnimationFrame(() => {
        for (const table of panels.get(key).querySelectorAll('.tbl-scroll')) table.dispatchEvent(new Event('console-panel-visible'));
      });
    }
    placeIndicator(animate);
    if (focus) buttons.get(id).focus();
    onSelect(id);
  };
  for (const section of sections) {
    const panelId = `${name.toLowerCase().replace(/\W+/g, '-')}-${section.id}`;
    const count = el('span', { class: 'tab-count', hidden: section.count ? null : 'true' }, section.count || '');
    counts.set(section.id, count);
    const button = el('button', { type: 'button', id: `${panelId}-tab`, role: 'tab', 'aria-controls': panelId,
      onclick: () => select(section.id) }, section.label, ' ', count);
    const panel = el('section', { id: panelId, class: 'section-panel', role: 'tabpanel', 'aria-labelledby': button.id }, section.content);
    button.addEventListener('keydown', event => {
      const ids = [...buttons.keys()], index = ids.indexOf(section.id);
      const next = event.key === 'ArrowRight' ? (index + 1) % ids.length : event.key === 'ArrowLeft' ? (index + ids.length - 1) % ids.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? ids.length - 1 : null;
      if (next !== null) { event.preventDefault(); select(ids[next], true); }
    });
    buttons.set(section.id, button); panels.set(section.id, panel); tablist.append(button);
  }
  tablist.append(indicator);
  select(buttons.has(initial) ? initial : sections[0]?.id, false, false);
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => placeIndicator(false));
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => placeIndicator(false)).observe(tablist);
  return { element: el('div', { class: 'section-workspace' }, tablist, ...panels.values()), select,
    setCount: (id, value) => {
      const count = counts.get(id);
      if (count) {
        count.textContent = String(value);
        count.hidden = !value;
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => placeIndicator(false));
      }
    } };
}
export const when = (iso) => iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
// Seconds → a compact duration ("45s" / "38m" / "6.2h" / "3.1d"); ≤0/NaN → '0m'.
export function fmtDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0m';
  const s = Math.round(totalSeconds);
  if (s < 60) return `${s}s`;
  const m = s / 60; if (m < 60) return `${Math.round(m)}m`;
  const h = m / 60; if (h < 24) return `${h < 10 ? h.toFixed(1) : Math.round(h)}h`;
  const d = h / 24; return `${d < 10 ? d.toFixed(1) : Math.round(d)}d`;
}
// Bytes → a compact human size, or null for a non-numeric/absent size.
export function fmtBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}
