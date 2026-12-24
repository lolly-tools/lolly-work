/**
 * lolly-work admin console — no-build ES module (served by the server itself,
 * zero external assets). Every API call is auth-enforced server-side; this
 * shell renders honestly whatever the caller is entitled to.
 *
 * Charts follow the dataviz method: validated categorical slots (series-1..3),
 * 2px lines, ≤16px bars with 4px rounded data-ends, hairline grid, text in
 * text tokens (never series colors), hover tooltips, and a table view under
 * every chart (the contrast-relief obligation for light-mode aqua).
 */

import { mountPartnerContainment } from './partner-containment.js';
import { brandSourcesCard, catalogTokensAsset } from './brand-admin.js';
import { brandRulesCard } from './brand-rules.js';
import { brandEditLine, brandEditsCard } from './brand-edits.js';
import { projectTransferCard } from './project-transfer.js';
import { agentConnectGuideCard, setupView, tokensView } from './setup.js';
import { createChainEditor } from './chains.js';
import { createProviderSetup } from './provider-setup.js';
import { createOAuthProviderSetup } from './provider-oauth-setup.js';
import { compareValues } from './table-sort.js';
import { createTagPanel } from './catalog-tags.js';
import { createSubmitPanel } from './catalog-submit.js';
import { createAudienceFields, audienceLabel } from './share-audience.js';
import { buildThemeMaps, themeFromTokens, resolveCssColor } from './brand-theme.js';
import { dayBound, localDateValue, zoneName } from './lifecycle-dates.js';
import { docsHref, setDocsBase, SPOTLIGHT_DOC_ENTRIES } from './docs-links.js';
import { releaseCard, shouldShowBanner, updateNotice } from './update-notice.js';
import { renderFirstExperienceView } from './first-experience.js';
import { mountConsoleSpotlight, installSpatialFocusNav } from './spotlight.js';
import { defaultActionRegistry, resolveActionHref } from './action-directory.js';
import { renderTeamAudit, incidentReturn } from './team-audit.js';
import { isTaskHomeEnabled, renderHomeTasksView } from './home-tasks.js';
import { renderSupportDeskView } from './support-desk.js';

import { clearQueuePosition, hasReviewConversationCapability, isItemApprovable, renderReviewConversationCard, restoreQueuePosition, saveQueuePosition } from './review-conversation.js';
import { registerOperatorConfidence, renderPolicyImpactPanel, renderReadinessSetupPanel } from './operator-confidence.js';
import { registerBrandedServices } from './branded-services.js';

const resolveDocHref = (page = '', anchor = '') =>
  typeof docsHref === 'function'
    ? docsHref(page, anchor)
    : `/info/${page ? `${page}.html` : ''}${anchor ? `#${encodeURIComponent(anchor)}` : ''}`;
const applyDocsBase = (base) => {
  if (typeof setDocsBase === 'function') setDocsBase(base);
};

const $app = document.getElementById('app');
const $tip = document.getElementById('tip');
const $live = document.getElementById('live');

// Push transient status to the single shared polite live region (index.html),
// so state changes (view loaded, a confirm armed, an action's result) are
// announced to assistive tech without a visual-only cue. Clearing first makes a
// repeated identical message re-announce.
function announce(msg) {
  const live = document.querySelector('dialog[open] .sheet-live') || $live;
  if (!live) return;
  live.textContent = '';
  requestAnimationFrame(() => { live.textContent = msg; });
}

// Visible transient confirmation for a successful mutation (revoke, save, send,
// …) that ALSO announces to assistive tech — so every success reads the same
// way instead of a silent page flash. One toast at a time; auto-dismisses.
// Scroll a just-opened panel into view, honouring reduced-motion.
function scrollIntoViewMotionSafe(node) {
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  node.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'nearest' });
}

let _toastTimer = null;
function toast(msg) {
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
async function api(path, opts = {}) {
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
const programmeGroupNames = new Map();
const PROGRAMME_GROUP_NOTE = 'Partner programme: ';
function noteGroups(list) {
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
const companyGroupNames = new Map();
function groupLabel(name) {
  const programme = programmeGroupNames.get(name);
  if (programme) return `${programme} (partner programme)`;
  const company = companyGroupNames.get(name);
  return company ? `${company.name} (company in ${company.programme})` : name;
}

// A system key read as words: a capital first letter and hyphens as spaces
// ("brand-manager" reads "Brand manager").
function keyWords(key) {
  const text = String(key ?? '').replace(/-+/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : '';
}
const roleLabel = (role) => keyWords(role);
const CHANNEL_NAMES = {
  linkedin: 'LinkedIn', instagram: 'Instagram', facebook: 'Facebook', threads: 'Threads', tiktok: 'TikTok', youtube: 'YouTube',
  bluesky: 'Bluesky', mastodon: 'Mastodon', peertube: 'PeerTube', misskey: 'Misskey', lemmy: 'Lemmy', discord: 'Discord', x: 'X', general: 'General',
};
const channelName = (channel) => CHANNEL_NAMES[channel] || keyWords(channel || 'general');
const RESULT_NAMES = { views: ['view', 'views'], likes: ['like', 'likes'], comments: ['comment', 'comments'], shares: ['share', 'shares'], saves: ['save', 'saves'], clicks: ['click', 'clicks'] };
/** "1,204 views · 35 likes": only the totals the platform reported. */
const resultsLine = (results) => Object.entries(RESULT_NAMES)
  .filter(([key]) => Number.isFinite(results?.[key]))
  .map(([key, names]) => `${fmt(results[key])} ${names[results[key] === 1 ? 0 : 1]}`).join(' · ');
/** Averages per channel, so a busy channel does not win by posting more. */
function channelAverages(slots) {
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
function el(tag, attrs = {}, ...children) {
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
const fmt = (n) => n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K` : String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

function svgIcon(paths, cls = 'nav-ico', strokeWidth = '1.75') {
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
function flashCopied(btn, idleLabel = 'Copy', copiedLabel = 'Copied \u2713') {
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
function sectionTabs(name, sections, initial = sections[0]?.id, onSelect = () => {}) {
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
const when = (iso) => iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
// Seconds → a compact duration ("45s" / "38m" / "6.2h" / "3.1d"); ≤0/NaN → '0m'.
function fmtDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0m';
  const s = Math.round(totalSeconds);
  if (s < 60) return `${s}s`;
  const m = s / 60; if (m < 60) return `${Math.round(m)}m`;
  const h = m / 60; if (h < 24) return `${h < 10 ? h.toFixed(1) : Math.round(h)}h`;
  const d = h / 24; return `${d < 10 ? d.toFixed(1) : Math.round(d)}d`;
}
// Bytes → a compact human size, or null for a non-numeric/absent size.
function fmtBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

// ── shared table ──────────────────────────────────────────────────────────
// One accessible, consistent table for every view: a real <thead> with
// scope="col" headers and a <tbody> of rows (so hover never lights the header,
// and numeric headers right-align over their values). A column is a string, or
// { label, num, w } — num right-aligns + adds tabular figures, w hints a width.
function th(col, idx = 0, sortable = false, onSort = null) {
  const c = typeof col === 'string' ? { label: col } : col;
  const attrs = {};
  if (c.num) attrs.class = 'num';
  if (c.w) attrs.style = `width:${c.w}`;
  attrs.scope = 'col';
  // A sortable header renders its label as a button and carries aria-sort. Skip
  // when the column opts out (sort:false — actions/icon columns) or the label is
  // already a DOM node (e.g. People's own server-sort buttons), so it can't
  // double-wire. Everything else is byte-identical to before.
  const canSort = sortable && c.sort !== false && typeof c.label === 'string' && c.label.trim() && !/^actions?$/i.test(c.label);
  if (canSort) {
    attrs['aria-sort'] = 'none';
    return el('th', attrs, el('button', {
      class: 'col-sort', type: 'button', onclick: () => onSort(idx),
      'aria-label': `Sort by ${c.label ?? 'column'}`,
    }, c.label ?? '', el('span', { class: 'sort-caret', 'aria-hidden': 'true' }, '')));
  }
  return el('th', attrs, c.label ?? '');
}

// A tbody cell's sort value: an explicit data-sort (canonical number/date) wins,
// else the rendered text. Blank/em-dash cells sort last (see compareValues).
const cellSortVal = (tr, i) => {
  const td = tr.children[i];
  if (!td) return '';
  return td.dataset && td.dataset.sort !== undefined ? td.dataset.sort : td.textContent.trim();
};
const isBlankCell = (s) => s === '' || s === '—';

// Quality-of-life defaults, tuned for very large orgs (a directory or grant
// list can run to thousands of rows): sorting is ON unless a table opts out
// (opts.sortable === false); a search box + live match count appears from
// FILTER_AT rows; a client-side pager caps the rendered DOM from PAGE_AT rows;
// and any table that grew a bar can export its CURRENT view (filtered + sorted)
// as CSV. Explicit opts always win over the row-count heuristics:
//   { sortable, filter, paginate, pageSize, csv, csvName }
const FILTER_AT = 8;
const PAGE_AT = 26;
const PAGE_SIZES = [25, 50, 100, 250];

function dataTable(cols, rows, opts = {}) {
  const norm = cols.map((c) => (typeof c === 'string' ? { label: c } : c));
  const lazy = typeof opts.renderRow === 'function';
  const original = rows.slice();
  const origIx = new Map(original.map((row, i) => [row, i])); // stable tie-break
  const rendered = lazy ? new Map() : null;
  const sortable = opts.sortable !== false;
  const hasFilter = opts.filter ?? original.length >= FILTER_AT;
  const hasPager = opts.paginate ?? original.length >= PAGE_AT;
  const hasCsv = opts.csv ?? (hasFilter || hasPager);

  const tbody = el('tbody');
  let mobileSort;
  let sIdx = -1;
  let sDir = 0; // 0 none, 1 asc, -1 desc
  let q = '';
  let page = 1;
  let pageSize = hasPager ? (opts.pageSize || PAGE_SIZES[0]) : Infinity;

  const labelText = (c) => (typeof c.label === 'string' ? c.label : c.label?.textContent ?? '').trim();
  const labelCells = (tr) => {
    for (let i = 0; i < tr.children.length; i++) {
      const l = labelText(norm[i] ?? {});
      if (l) tr.children[i].dataset.label = l;
    }
    return tr;
  };
  const materialize = (row) => {
    if (!lazy) return row;
    let tr = rendered.get(row);
    if (!tr) {
      tr = labelCells(opts.renderRow(row));
      rendered.set(row, tr);
    }
    return tr;
  };
  const rowSearchText = (row) => {
    if (!lazy) return row.textContent.toLowerCase();
    if (typeof opts.searchText === 'function') return opts.searchText(row);
    if (typeof opts.sortValues === 'function') return opts.sortValues(row).join(' ').toLowerCase();
    return materialize(row).textContent.toLowerCase();
  };
  const rowSortVal = (row, i) => {
    if (!lazy) return cellSortVal(row, i);
    if (typeof opts.sortValues === 'function') return String(opts.sortValues(row)[i] ?? '').trim();
    return cellSortVal(materialize(row), i);
  };

  // The rows that survive the search, in display order.
  function currentRows() {
    let list = q ? original.filter((row) => rowSearchText(row).includes(q)) : original;
    if (sDir !== 0) {
      const type = norm[sIdx]?.sort === 'date' ? 'date' : norm[sIdx]?.num ? 'number' : 'auto';
      list = list.slice().sort((ta, tb) => {
        const a = rowSortVal(ta, sIdx);
        const b = rowSortVal(tb, sIdx);
        const ea = isBlankCell(a);
        const eb = isBlankCell(b);
        // Blanks are terminal-last in BOTH directions — never multiplied by sDir.
        if (ea && eb) return origIx.get(ta) - origIx.get(tb);
        if (ea) return 1;
        if (eb) return -1;
        const d = compareValues(a, b, type);
        return d !== 0 ? d * sDir : origIx.get(ta) - origIx.get(tb);
      });
    }
    return list;
  }

  function apply() {
    for (let i = 0; i < heads.length; i++) {
      const active = i === sIdx && sDir !== 0;
      heads[i].setAttribute('aria-sort', active ? (sDir === 1 ? 'ascending' : 'descending') : 'none');
      const btn = heads[i].querySelector('.col-sort');
      if (btn) {
        btn.classList.toggle('active', active);
        const caret = btn.querySelector('.sort-caret');
        if (caret) { if (active) caret.dataset.dir = sDir === 1 ? 'asc' : 'desc'; else delete caret.dataset.dir; }
      }
    }
    if (mobileSort) mobileSort.value = sDir ? `${sIdx}:${sDir}` : '';
    const list = currentRows();
    const pages = Number.isFinite(pageSize) ? Math.max(1, Math.ceil(list.length / pageSize)) : 1;
    if (page > pages) page = pages;
    const start = Number.isFinite(pageSize) ? (page - 1) * pageSize : 0;
    const shown = Number.isFinite(pageSize) ? list.slice(start, start + pageSize) : list;
    tbody.replaceChildren(...shown.map(materialize));
    if (!shown.length) tbody.append(el('tr', { class: 'tbl-empty-row' },
      el('td', { colspan: norm.length }, el('div', { class: 'tbl-empty', role: 'status' },
        el('strong', {}, q ? 'No matching rows' : 'No entries yet'),
        q ? el('span', { class: 'muted' }, 'Try another search or clear it to see all entries.') : null,
        q ? el('button', { type: 'button', onclick: () => { input.value = ''; q = ''; page = 1; apply(); input.focus(); } }, 'Clear search') : null))));
    if (clearBtn) clearBtn.hidden = !q;
    if (count) {
      const total = list.length === original.length ? fmt(original.length) : `${fmt(list.length)} of ${fmt(original.length)}`;
      count.textContent = shown.length === list.length ? total : `${fmt(start + 1)}–${fmt(start + shown.length)} of ${total}`;
    }
    if (pager) {
      prevBtn.disabled = page <= 1;
      nextBtn.disabled = start + shown.length >= list.length;
      pageNote.textContent = `page ${fmt(page)} of ${fmt(pages)}`;
    }
  }
  function onSort(i) {
    if (norm[i].sort === false || !heads[i].querySelector('.col-sort')) return;
    if (sIdx === i) sDir = sDir === 1 ? -1 : sDir === -1 ? 0 : 1;
    else { sIdx = i; sDir = 1; }
    page = 1;
    apply();
  }

  const heads = norm.map((c, i) => th(c, i, sortable, onSort));
  // Phone card layout (styles.css .tbl-cards): each cell carries its column
  // header as data-label so a stacked row still names its values. 4+ columns
  // is the "too wide to side-scroll" heuristic; narrower tables stay tables.
  // Node labels (e.g. People's server-sort buttons) contribute their text. The
  // sort arrow is drawn in CSS, so the label holds the column name alone.
  if (!lazy) {
    for (const tr of original) labelCells(tr);
  }
  const scroll = el('div', { class: `tbl-scroll${norm.length >= 4 ? ' tbl-cards' : ''}` },
    el('table', {}, el('thead', {}, el('tr', {}, ...heads)), tbody));
  // Sticky headers need overflow-x:clip (no scroll container); only a table
  // that genuinely overflows trades them for horizontal scrolling. Measured
  // after the caller mounts us (rAF fires post-layout).
  const measureOverflow = () => {
    if (scroll.isConnected && scroll.clientWidth) scroll.classList.toggle('is-scrollx', scroll.scrollWidth > scroll.clientWidth + 1);
  };
  // A table can be mounted in an inactive task panel. Measure again on reveal.
  scroll.addEventListener('console-panel-visible', measureOverflow);
  requestAnimationFrame(measureOverflow);

  // Bar: search + match count (left), CSV export of the current view (right).
  const count = hasFilter || hasPager ? el('span', { class: 'tbl-filter-count muted', role: 'status' }) : null;
  const input = hasFilter ? el('input', {
    type: 'search', class: 'tbl-filter', placeholder: 'Search rows…', 'aria-label': 'Search rows',
    oninput: (e) => { q = e.target.value.trim().toLowerCase(); page = 1; apply(); },
  }) : null;
  const clearBtn = hasFilter ? el('button', { class: 'tbl-clear', type: 'button', hidden: 'true',
    onclick: () => { input.value = ''; q = ''; page = 1; apply(); input.focus(); } }, 'Clear search') : null;
  // Card rows hide column headers on phones. Keep the same sorting available
  // there, including reverse order and a return to the original order.
  const sortOptions = norm.flatMap((c, i) => heads[i].querySelector('.col-sort')
    ? [el('option', { value: `${i}:1` }, `${labelText(c)} · ascending`), el('option', { value: `${i}:-1` }, `${labelText(c)} · descending`)] : []);
  mobileSort = sortable && sortOptions.length && norm.length >= 4 ? el('select', { class: 'tbl-sort-mobile', 'aria-label': 'Sort rows', onchange: event => {
    [sIdx, sDir] = event.target.value ? event.target.value.split(':').map(Number) : [-1, 0]; page = 1; apply();
  } }, el('option', { value: '' }, 'Original order'), ...sortOptions) : null;
  const csvBtn = hasCsv ? el('button', {
    class: 'tbl-csv', type: 'button', title: 'Download the current view (search + sort applied) as CSV',
    onclick: () => {
      const cellText = (n) => n.textContent.replace(/\s+/g, ' ').trim();
      const esc = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
      const exportCols = norm.map((c, i) => ({ i, label: labelText(c) })).filter(c => c.label && !/^actions?$/i.test(c.label));
      const rowCells = (row) => {
        if (lazy && typeof opts.csvValues === 'function') {
          const vals = opts.csvValues(row);
          return exportCols.map(c => String(vals[c.i] ?? '').replace(/\s+/g, ' ').trim());
        }
        if (lazy && typeof opts.sortValues === 'function') {
          const vals = opts.sortValues(row);
          return exportCols.map(c => String(vals[c.i] ?? '').replace(/\s+/g, ' ').trim());
        }
        const tr = materialize(row);
        return exportCols.map(c => cellText(tr.children[c.i]));
      };
      const lines = [exportCols.map(c => c.label), ...currentRows().map(rowCells)]
        .map((cells) => cells.map(esc).join(',')).join('\r\n');
      // Leading BOM so Excel opens the UTF-8 file with accents intact.
      const url = URL.createObjectURL(new Blob(['\ufeff' + lines], { type: 'text/csv' }));
      const a = el('a', { href: url, download: `${opts.csvName || 'export'}.csv` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  }, navIcon('export'), 'Export CSV') : null;

  // Pager: prev/next + page size, all client-side over the filtered list.
  let prevBtn, nextBtn, pageNote, pager = null;
  if (hasPager) {
    prevBtn = el('button', { type: 'button', onclick: () => { page -= 1; apply(); } }, '‹ Prev');
    nextBtn = el('button', { type: 'button', onclick: () => { page += 1; apply(); } }, 'Next ›');
    pageNote = el('span', { class: 'tbl-page-note' });
    const sizeSel = el('select', { 'aria-label': 'Rows per page' },
      ...PAGE_SIZES.map((n) => el('option', { value: n, selected: n === pageSize ? 'selected' : null }, `${n} / page`)),
      el('option', { value: 'all' }, 'All'));
    sizeSel.onchange = () => { pageSize = sizeSel.value === 'all' ? Infinity : Number(sizeSel.value); page = 1; apply(); };
    pager = el('div', { class: 'tbl-pager' }, prevBtn, nextBtn, sizeSel, pageNote);
  }

  apply();
  if (!input && !csvBtn && !pager && !mobileSort) return scroll;
  const bar = (input || csvBtn || count || mobileSort) ? el('div', { class: 'tbl-bar' }, input, clearBtn, count, mobileSort, csvBtn) : null;
  return el('div', { class: 'data-tbl' }, bar, scroll, pager);
}

// A view's inline error/status line — the same markup everywhere a form or
// row-action reports its result (`role="status"` so assistive tech reads it).
const errSpan = () => el('span', { class: 'form-err', role: 'status' });

const HELP_TIP_SVG_NS = 'http://www.w3.org/2000/svg';
let _helpTipSeq = 0;

function makeHelpTipSvg(doc, size, strokeWidth, shapes) {
  const svg = doc.createElementNS(HELP_TIP_SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of shapes) {
    const node = doc.createElementNS(HELP_TIP_SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  }
  return svg;
}

function closeHelpTipPop(pop, restoreFocus = false) {
  pop.hidden = true;
  const btn = pop.closest('.help-tip-host')?.querySelector('.help-tip-btn');
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) btn.focus();
  }
}

function closeAllHelpTips(doc, exceptPop = null) {
  for (const open of doc.querySelectorAll('.help-tip-pop:not([hidden])')) {
    if (open === exceptPop) continue;
    closeHelpTipPop(open, false);
  }
}

function wireHelpTips(doc = document) {
  if (!doc || doc._helpTipsWired) return;
  doc._helpTipsWired = true;
  doc.addEventListener('click', (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (!target.closest('.help-tip-btn, .help-tip-pop')) {
      closeAllHelpTips(doc, null);
    }
  });
  doc.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = doc.querySelector('.help-tip-pop:not([hidden])');
    if (!open) return;
    event.preventDefault();
    event.stopPropagation();
    closeHelpTipPop(open, true);
  }, true);
}

function createHelpTipParts(doc, text, label = '') {
  wireHelpTips(doc);
  const id = `helptip-${++_helpTipSeq}`;
  const cleanLabel = String(label || '').replace(/\s+/g, ' ').trim();
  const ariaLabel = cleanLabel ? `About ${cleanLabel}` : 'More info';

  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'help-tip-btn';
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', id);
  btn.setAttribute('aria-label', ariaLabel);
  btn.append(makeHelpTipSvg(doc, 13, 2, [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M12 16v-4' }],
    ['path', { d: 'M12 8h.01' }],
  ]));

  const pop = doc.createElement('div');
  pop.className = 'help-tip-pop';
  pop.id = id;
  pop.setAttribute('role', 'region');
  pop.setAttribute('aria-label', ariaLabel);
  pop.hidden = true;

  const entries = Array.isArray(text) ? text : [text];
  for (const item of entries) {
    if (item === null || item === undefined || item === false || item === '') continue;
    const p = doc.createElement('p');
    p.className = 'help-tip-body';
    if (Array.isArray(item)) {
      for (const part of item) {
        if (part === null || part === undefined || part === false) continue;
        p.append(part.nodeType ? part : doc.createTextNode(String(part)));
      }
    } else {
      p.append(item.nodeType ? item : doc.createTextNode(String(item)));
    }
    pop.append(p);
  }

  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'help-tip-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.append(makeHelpTipSvg(doc, 11, 2.2, [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ]));
  pop.append(closeBtn);

  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const willOpen = pop.hidden;
    closeAllHelpTips(doc, pop);
    pop.hidden = !willOpen;
    btn.setAttribute('aria-expanded', String(willOpen));
  });

  closeBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    closeHelpTipPop(pop, true);
  });

  return { id, btn, pop };
}

function helpTip(docOrText, textOrLabel = '', maybeLabel = '') {
  const hasDoc = docOrText && typeof docOrText.createElement === 'function';
  const doc = hasDoc ? docOrText : document;
  const text = hasDoc ? textOrLabel : docOrText;
  const label = hasDoc ? maybeLabel : textOrLabel;
  const { btn, pop } = createHelpTipParts(doc, text, label);
  const host = doc.createElement('span');
  host.className = 'help-tip-host help-tip-inline';
  host.append(btn, pop);
  return host;
}

function headingWithTip(docOrTag, tagOrTitle, titleOrTip, tipOrAttrs = '', maybeAttrs = {}) {
  const hasDoc = docOrTag && typeof docOrTag.createElement === 'function';
  const doc = hasDoc ? docOrTag : document;
  const tag = hasDoc ? tagOrTitle : docOrTag;
  const title = hasDoc ? titleOrTip : tagOrTitle;
  const tipText = hasDoc ? tipOrAttrs : titleOrTip;
  const attrs = (hasDoc ? maybeAttrs : tipOrAttrs) || {};
  const heading = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    heading.setAttribute(k, String(v));
  }
  heading.classList.add('flush');
  const parts = Array.isArray(title) ? title : [title];
  for (const part of parts) {
    if (part === null || part === undefined || part === false) continue;
    heading.append(part.nodeType ? part : doc.createTextNode(String(part)));
  }
  if (!tipText) return heading;
  const labelText = attrs['aria-label'] || heading.textContent || '';
  const { btn, pop } = createHelpTipParts(doc, tipText, labelText);
  const wrap = doc.createElement('div');
  wrap.className = 'heading-with-tip help-tip-host';
  wrap.append(heading, btn, pop);
  return wrap;
}

function labelWithTip(doc, labelText, tipText, forId = '') {
  const targetDoc = doc && typeof doc.createElement === 'function' ? doc : document;
  const label = targetDoc.createElement(forId ? 'label' : 'span');
  label.className = forId ? 'field-label' : 'field-title';
  if (forId) label.setAttribute('for', forId);
  label.append(targetDoc.createTextNode(String(labelText)));
  if (!tipText) return label;
  const { id, btn, pop } = createHelpTipParts(targetDoc, tipText, labelText);
  const row = targetDoc.createElement('div');
  row.className = 'field-label-row help-tip-host';
  row.dataset.tipId = id;
  row.append(label, btn, pop);
  return row;
}

// Auto-wire a <label for> to its control by generating a stable id, so every
// field is programmatically associated (screen readers announce the label with
// the control). Returns the wrapping div used inside .formrow and forms.
let _fieldSeq = 0;
function field(labelText, control, attrs = {}, tipText = '') {
  if (typeof attrs === 'string' || Array.isArray(attrs)) {
    tipText = attrs;
    attrs = {};
  }
  // A wrapper element cannot carry a label (searchSelect returns its input plus
  // a datalist inside a span), so point `for` at the real control inside it.
  const target = control.matches?.('input, select, textarea')
    ? control
    : control.querySelector?.('input, select, textarea') ?? control;
  if (!target.id) target.id = `fld-${++_fieldSeq}`;
  if (!tipText) {
    return el('div', attrs, el('label', { class: 'field-label', for: target.id }, labelText), control);
  }
  const doc = control.ownerDocument ?? document;
  const labelRow = labelWithTip(doc, labelText, tipText, target.id);
  if (labelRow.dataset?.tipId && !target.hasAttribute('aria-describedby')) {
    target.setAttribute('aria-describedby', labelRow.dataset.tipId);
  }
  return el('div', attrs, labelRow, control);
}

// Cells that carry a canonical `data-sort` value so a sortable column orders by
// the real number/date, not the formatted text ("12K", "3 days ago").
function numCell(value, formatted) {
  return el('td', { class: 'num', 'data-sort': Number.isFinite(value) ? String(value) : '' }, formatted ?? fmt(value));
}
function whenCell(iso) {
  return el('td', { 'data-sort': iso ?? '' }, when(iso));
}

// How long a "Really …?" arm stays live after the first activation. A screen
// reader takes two or three seconds to speak the prompt, so the old four seconds
// left about one second to answer it. Focus leaving the button or Escape ends
// the arm sooner, so the longer window does not leave a stale action waiting.
const CONFIRM_ARM_MS = 10_000;

/** Two-step confirm button, used instead of window.confirm.
 *
 *  The first activation arms it: the label (and the aria-label, when the button
 *  carries one, as the compact invitation actions do) becomes armedLabel and the
 *  prompt is announced. A second activation while armed calls onConfirm(disarm).
 *
 *  The arm lapses after CONFIRM_ARM_MS, when focus leaves the button, or on
 *  Escape. A lapse puts the idle label back and announces that nothing changed,
 *  so neither the button nor the live region keeps claiming an arm that is over.
 *
 *  While onConfirm runs, the button shows its idle label, is aria-busy and
 *  ignores further activations, so it never shows a prompt it would not accept.
 *  onConfirm handles its own errors and calls disarm() on failure; disarm() is
 *  quiet because the caller reports the outcome. idleLabel may be a string or a
 *  () => string for a count-dependent label. */
function armConfirmButton(attrs, idleLabel, armedLabel, onConfirm) {
  const labelText = () => (typeof idleLabel === 'function' ? idleLabel() : idleLabel);
  let state = 'idle'; // 'idle' | 'armed' | 'busy'
  let armTimer = null;
  const prompt = `${armedLabel} Activate again to confirm.`;
  // Once answered, the prompt leaves the live region, so nothing reading the
  // page later still finds an invitation to activate again.
  const clearPrompt = () => {
    for (const live of document.querySelectorAll('#live, .sheet-live')) if (live.textContent === prompt) live.textContent = '';
  };
  // The only writer of the label, accessible name and state attributes, so the
  // visible text and what assistive tech reads cannot disagree with the state.
  const show = (next) => {
    state = next;
    const text = next === 'armed' ? armedLabel : labelText();
    btn.textContent = text;
    if (btn.hasAttribute('aria-label')) btn.setAttribute('aria-label', text);
    if (next === 'armed') btn.dataset.armed = 'true'; else delete btn.dataset.armed;
    if (next === 'busy') btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy');
  };
  const disarm = () => { clearTimeout(armTimer); armTimer = null; show('idle'); };
  const lapse = () => {
    if (state !== 'armed') return;
    disarm();
    // A button a re-render already removed has nobody left to tell.
    if (btn.isConnected) announce(`${labelText()} not confirmed. Nothing changed.`);
  };
  const btn = el('button', {
    type: 'button', ...attrs,
    onclick: async () => {
      if (state === 'busy') return;
      if (state === 'idle') {
        show('armed');
        announce(prompt);
        armTimer = setTimeout(lapse, CONFIRM_ARM_MS);
        return;
      }
      clearTimeout(armTimer); armTimer = null;
      show('busy');
      clearPrompt();
      try { await onConfirm(disarm); }
      finally { if (state === 'busy') show('idle'); }
    },
    onblur: lapse,
    onkeydown: (event) => {
      if (event.key !== 'Escape' || state !== 'armed') return;
      // Consumed here, so a surrounding dialog closes on the next Escape, not this one.
      event.preventDefault(); event.stopPropagation();
      lapse();
    },
  }, labelText());
  return btn;
}

// The loading state of the load/empty/error triad: a quiet placeholder shown
// synchronously while a view's api() call is in flight, swapped for real content
// (or an empty/error state) when it resolves. Reduced-motion-safe (no spinner).
function loadingCard(label) {
  // A labelled loading state with a lightweight skeleton so a slow fetch reads as
  // "X is loading", not a blank card. The shimmer is gated on reduced-motion in CSS.
  return el('div', { class: 'card loading-card' },
    el('p', { class: 'sub flush' }, label ? `Loading ${label}…` : 'Loading…'),
    el('div', { class: 'skeleton-rows', 'aria-hidden': 'true' },
      ...Array.from({ length: 4 }, () => el('div', { class: 'sk-row' }))));
}

let _tipFrame = 0, _tipPending = null, _tipHtml = '', _tipW = 0, _tipH = 0;
function paintTip() {
  _tipFrame = 0;
  const next = _tipPending;
  if (!next || !$tip) return;
  _tipPending = null;
  const changed = next.html !== _tipHtml;
  if (changed) {
    $tip.innerHTML = next.html;
    _tipHtml = next.html;
  }
  const wasHidden = $tip.hidden;
  if (wasHidden) $tip.hidden = false;
  if (changed || wasHidden || !_tipW || !_tipH) {
    _tipW = $tip.offsetWidth;
    _tipH = $tip.offsetHeight;
  }
  const pad = 12;
  const x = Math.max(pad, Math.min(next.clientX + pad, window.innerWidth - _tipW - pad));
  const y = Math.max(pad, Math.min(next.clientY + pad, window.innerHeight - _tipH - pad));
  $tip.style.transform = `translate3d(${x}px, ${y}px, 0)`;
}
function showTip(evt, html) {
  _tipPending = { clientX: evt.clientX, clientY: evt.clientY, html };
  if (typeof requestAnimationFrame !== 'function') {
    paintTip();
    return;
  }
  if (!_tipFrame) _tipFrame = requestAnimationFrame(paintTip);
}
const hideTip = () => {
  _tipPending = null;
  if (_tipFrame && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(_tipFrame);
    _tipFrame = 0;
  }
  if ($tip) $tip.hidden = true;
};

// ── charts ──────────────────────────────────────────────────────────────────
const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];

/** Two-series day line chart with crosshair + tooltip, end labels, clean y ticks. */
function lineChart(days, series /* [{key,label}] */) {
  const W = 640, H = 200, L = 34, T = 10, B = 22;
  // The right gutter holds the end labels ("<series> <value>"), so measure it
  // from the longest one: a fixed 86 clipped "Guest sessions 0" at the card edge.
  const endLabel = (s) => `${s.label} ${fmt(days[days.length - 1][s.key])}`;
  const R = Math.min(210, Math.max(86, 16 + 6 * Math.max(...series.map((s) => endLabel(s).length))));
  const max = Math.max(1, ...days.flatMap((d) => series.map((s) => d[s.key])));
  const step = max <= 5 ? 1 : max <= 20 ? 5 : max <= 100 ? 25 : 10 ** Math.floor(Math.log10(max)) / 2;
  const top = Math.ceil(max / step) * step;
  const x = (i) => L + (i / Math.max(1, days.length - 1)) * (W - L - R);
  const y = (v) => T + (1 - v / top) * (H - T - B);

  const svg = el('svg:svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': series.map((s) => s.label).join(' and ') + ' per day' });
  for (let v = 0; v <= top; v += step) {
    svg.append(el('line:svg', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: v === 0 ? 'var(--baseline)' : 'var(--grid)', 'stroke-width': 1 }));
    svg.append(el('text:svg', { x: L - 6, y: y(v) + 3.5, 'text-anchor': 'end', 'font-size': 10, fill: 'var(--muted)' }, fmt(v)));
  }
  days.forEach((d, i) => {
    if (i % Math.ceil(days.length / 7) === 0 || i === days.length - 1) {
      svg.append(el('text:svg', { x: x(i), y: H - 6, 'text-anchor': 'middle', 'font-size': 10, fill: 'var(--muted)' }, d.date.slice(5)));
    }
  });
  // End labels sit at each series' final y — but series that end near the same
  // value (every series 0 in a quiet window) would print on top of each other.
  // Nudge collisions apart top-down at a 12px minimum, then shift the stack up
  // if the bottom label would leave the plot.
  const last = days[days.length - 1];
  const ends = series.map((s, si) => ({ si, y: y(last[s.key]), ly: 0 }));
  ends.sort((a, b) => a.y - b.y);
  let prevLy = -Infinity;
  for (const e of ends) { e.ly = Math.max(e.y, prevLy + 12); prevLy = e.ly; }
  const overflow = Math.max(0, (ends[ends.length - 1]?.ly ?? 0) - (H - B - 4));
  const labelY = new Map(ends.map((e) => [e.si, e.ly - overflow]));
  series.forEach((s, si) => {
    const path = days.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d[s.key]).toFixed(1)}`).join('');
    svg.append(el('path:svg', { d: path, fill: 'none', stroke: SERIES[si], 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    // end marker: ≥8px with a 2px surface ring
    svg.append(el('circle:svg', { cx: x(days.length - 1), cy: y(last[s.key]), r: 4, fill: SERIES[si], stroke: 'var(--surface)', 'stroke-width': 2 }));
    svg.append(el('text:svg', { x: W - R + 10, y: labelY.get(si) + 3.5, 'font-size': 11, fill: 'var(--ink-2)' },
      `${s.label} ${fmt(last[s.key])}`));
  });
  // crosshair + tooltip layer
  const cross = el('line:svg', { y1: T, y2: H - B, stroke: 'var(--baseline)', 'stroke-width': 1, visibility: 'hidden' });
  svg.append(cross);
  const hit = el('rect:svg', { x: L, y: T, width: W - L - R, height: H - T - B, fill: 'transparent' });
  hit.addEventListener('mousemove', (evt) => {
    const rect = svg.getBoundingClientRect();
    const px = ((evt.clientX - rect.left) / rect.width) * W;
    const i = Math.max(0, Math.min(days.length - 1, Math.round(((px - L) / (W - L - R)) * (days.length - 1))));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i));
    cross.setAttribute('visibility', 'visible');
    const rows = series.map((s, si) =>
      `<div class="t-row"><span class="swatch" style="background:${SERIES[si]}"></span>${s.label}: <b>${fmt(days[i][s.key])}</b></div>`).join('');
    showTip(evt, `<div class="t-title">${days[i].date}</div>${rows}`);
  });
  hit.addEventListener('mouseleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
  svg.append(hit);

  const legend = el('div', { class: 'legend' },
    ...series.map((s, si) => el('span', { class: 'key' }, el('span', { class: 'swatch', style: `background:${SERIES[si]}` }), s.label)));
  const table = el('details', { class: 'tbl' }, el('summary', {}, 'View as table'),
    dataTable(['Date', ...series.map((s) => ({ label: s.label, num: true }))],
      days.map((d) => el('tr', {}, el('td', {}, d.date), ...series.map((s) => el('td', { class: 'num' }, d[s.key]))))));
  return el('div', { class: 'chart' }, legend, svg, table);
}

/** Horizontal bars: 14px thick, 4px rounded data-end, value at the tip, hover tooltip. */
function hbarChart(rows, { color = SERIES[0], colorOf = null, unit = '', empty = 'Nothing here yet.' } = {}) {
  if (!rows.length) return el('p', { class: 'empty' }, empty);
  const max = Math.max(...rows.map((r) => r.value), 1);
  const chart = el('div', { class: 'hbar' },
    ...rows.flatMap((r) => {
      const c = colorOf ? colorOf(r) : color;
      const bar = el('div', {
        class: 'bar',
        style: `width:${Math.max(1.2, (r.value / max) * 100)}%;background:${c}`,
        onmousemove: (evt) => showTip(evt, `<div class="t-row"><span class="swatch" style="background:${c}"></span>${r.label}: <b>${fmt(r.value)}${unit}</b></div>`),
        onmouseleave: hideTip,
      });
      return [
        el('div', { class: 'lbl', title: r.label }, r.label),
        el('div', { class: 'track' }, bar, el('span', { class: 'val' }, fmt(r.value))),
      ];
    }));
  const table = el('details', { class: 'tbl' }, el('summary', {}, 'View as table'),
    dataTable(['Item', { label: 'Count', num: true }],
      rows.map((r) => el('tr', {}, el('td', {}, r.label), el('td', { class: 'num' }, r.value)))));
  return el('div', { class: 'chart' }, chart, table);
}

function tile(label, value) {
  return el('div', { class: 'card tile' },
    el('div', { class: 'label' }, label),
    el('div', { class: 'value' }, value));
}

// ── per-view activity header ─────────────────────────────────────────────────
// Every topic view opens with the same shape: a 30-day line of ITS slice of
// the audit stream + three computed insight tiles (total, delta vs the prior
// 30 days, busiest day). One fetch (60 days, counts only) serves every view —
// memoized below — and a viewer without telemetry.view simply sees no header
// (fetch-tolerant, like stats on the Overview). Series hues follow SERIES in
// fixed order; deltas stay in ink (an activity swing is not a status).
let seriesMemo = { at: 0, p: null };
function fetchSeries() {
  if (!seriesMemo.p || Date.now() - seriesMemo.at > 30_000) {
    seriesMemo = { at: Date.now(), p: api('/api/v1/stats/series?days=60').catch(() => null) };
  }
  return seriesMemo.p;
}

// A matcher is an exact action name, a 'prefix.' (trailing dot ⇒ startsWith),
// or '*' (every action) — mirrors how audit actions namespace themselves.
function countMatching(counts, matchers) {
  let n = 0;
  for (const [action, c] of Object.entries(counts)) {
    if (matchers.some((m) => m === '*' || (m.endsWith('.') ? action.startsWith(m) : action === m))) n += c;
  }
  return n;
}

async function activityHeader(caption, seriesDef /* [{key,label,match:[…]}] */, extraTiles = []) {
  const data = await fetchSeries();
  if (!data?.days?.length) return null;
  const rows = data.days.map((d) => {
    const r = { date: d.date };
    for (const s of seriesDef) r[s.key] = countMatching(d.counts, s.match);
    return r;
  });
  const win = rows.slice(-30);
  const prior = rows.slice(0, -30);
  const dayTotal = (r) => seriesDef.reduce((a, s) => a + r[s.key], 0);
  const total = win.reduce((a, r) => a + dayTotal(r), 0);
  const prev = prior.reduce((a, r) => a + dayTotal(r), 0);
  const busiest = win.reduce((b, r) => (dayTotal(r) > dayTotal(b) ? r : b), win[0]);
  const delta = prev ? Math.round(((total - prev) / prev) * 100) : null;
  return el('details', { class: 'card activity-summary' },
    el('summary', {}, 'Activity · last 30 days', el('span', { class: 'muted' }, `${fmt(total)} events`)),
    el('p', { class: 'sub flush' }, caption),
    el('div', { class: 'grid tiles' },
      tile('Last 30 days', fmt(total)),
      tile('vs prior 30 days', delta === null ? (total ? 'new activity' : '—') : delta === 0 ? 'level' : `${delta > 0 ? '↑' : '↓'} ${Math.abs(delta)}%`),
      tile('Busiest day', total ? `${busiest.date.slice(5)} · ${fmt(dayTotal(busiest))}` : '—'),
      ...extraTiles),
    lineChart(win, seriesDef.map(({ key, label }) => ({ key, label }))));
}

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
let brandLogos = { light: null, dark: null };

// The instance's IdP display name ("Keycloak", "SUSE ID", …) for sign-in and
// "managed by …" copy — set at boot from /api/auth/config; generic until then.
let idpDisplayName = '';
const idpName = () => idpDisplayName || 'your identity provider';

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
function invalidateCatalogAssetIndex() {
  _assetIndexCache = null;
  _assetIndexAt = 0;
}
async function loadCatalogAssetIndex({ fresh = false } = {}) {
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
async function applyPackTheme({ fresh = false } = {}) {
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
async function loadBrandTokenMaps() {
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
async function loadSourceTokenSets() {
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
async function applyBrandChrome() {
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
const shellColorOf = (r) => SHELL_COLOR[r.shell] ?? 'var(--muted)';

// Shared "fleet by client" hbar rows: shell + engine as the label, count as the
// value, shell kept alongside for shellColorOf — used identically on Overview
// and the dedicated Fleet view.
function fleetChartRows(clients) {
  return clients.map((c) => ({
    label: [c.info.shell, c.info.engine || null, c.info.platform || null]
      .filter(Boolean).join(' · '), value: c.count, shell: c.info.shell,
  }));
}

// ── activity feed (plans/09/11) ─────────────────────────────────────────────
// A linear, human-readable timeline over the audit log + attributed usage
// telemetry. Every noun is a link: a person → People focused on them; a tool or
// session → deep into that tool in Lolly (with the session's settings); a
// project → its Lolly folder; a governance object → its console view. Clicking a
// date or a type filters the feed. Deep-link targets:
//   app (Lolly, served at /): tool → /t/<id> · saved session → /#/team/<id>
//                              project → /#/p/<id>
//   console (hash routes):     person → #/users?focus=<id> · link → #/links · etc.
// Reader-facing names for the audit categories. The keys below are code
// identifiers; the filter and the row tags print these instead.
const ACT_CAT_LABEL = {
  link: 'Share links', render: 'Renders', session: 'Sessions', project: 'Projects',
  catalog: 'Catalog', provider: 'Providers', grant: 'Grants', group: 'Groups',
  user: 'People', approval: 'Approvals', chain: 'Approval chains', message: 'Messages',
  auth: 'Sign-ins', telemetry: 'Telemetry', guest: 'Guests', collab: 'Collab',
  invite: 'Invitations', access: 'Access requests', agent: 'Agents', placement: 'Placements',
};
const ACT_CAT_ICON = {
  link: 'links', render: 'tools', session: 'projects', project: 'projects',
  catalog: 'catalog', provider: 'providers', grant: 'grants', group: 'users',
  user: 'users', approval: 'approvals', chain: 'approvals', message: 'messages',
  auth: 'users', telemetry: 'overview', guest: 'users', collab: 'projects',
  invite: 'users', access: 'users', agent: 'agents', placement: 'placements',
};
const CONSOLE_VIEW_OF = {
  link: 'links', placement: 'placements', session: 'projects', project: 'projects', tool: 'tools',
  provider: 'providers', grant: 'grants', group: 'users', user: 'users',
  approval: 'approvals', chain: 'approvals', asset: 'catalog', message: 'messages',
  invitation: 'users', request: 'users',
};
// Why a sign-in was refused (auth.denied `reason`), in words.
const DENIED_REASON = {
  'not-invited': 'not invited',
  'not-admitted': 'not admitted',
  'email-unverified': 'email address not verified',
  disabled: 'account turned off',
  'hosted-domain': 'outside the allowed organisation',
  tenant: 'outside the allowed organisation',
  'owner-link-required': 'an owner needs a sign-in link from another owner',
};
function actShort(id) { return id && id.length > 16 ? `${id.slice(0, 13)}…` : (id || ''); }
function actSubjRef(subject) {
  if (!subject) return null;
  const i = subject.indexOf(':');
  return i < 0 ? { type: subject, id: '' } : { type: subject.slice(0, i), id: subject.slice(i + 1) };
}
function actAnchor(href, label, title) { return el('a', { class: 'act-obj', href, title: title || String(label) }, label); }
// Deep links into the Lolly app (real navigation away from the console).
function actToolObj(id) { return actAnchor(lollyHref(`/t/${encodeURIComponent(id)}`), id, `Open ${id} in Lolly`); }
function actSessionObj(id, toolId) {
  return actAnchor(lollySessionHref(id), actShort(id), 'Open this session in Lolly');
}
function actProjectObj(id) { return actAnchor(lollyHref(`/#/p?team=${encodeURIComponent(id)}`), actShort(id), 'Open this project in Lolly'); }
// Console deep links (hash → routed in-place).
function actConsoleObj(type, id, label) { return actAnchor(`#/${CONSOLE_VIEW_OF[type] ?? 'overview'}`, label ?? actShort(id), id); }
function actUserObj(id, names) { return actAnchor(`#/users?focus=${encodeURIComponent(id)}`, (names && names[id]) || actShort(id), 'Open in People'); }
// Fixed local marks: client-provided URLs and icons are never loaded.
const AGENT_CLIENTS = {
  claude: ['Claude', 'CL'], codex: ['Codex', 'CX'], gemini: ['Gemini', 'GM'], qwen: ['Qwen', 'QW'], glm: ['GLM', 'GL'], deepseek: ['DeepSeek', 'DS'], openai: ['OpenAI', 'AI'],
  jev: ['Jev', 'JV'], laya: ['Laya', 'LY'], kolibri: ['Kolibri', 'KB'], mistral: ['Mistral', 'MI'], cursor: ['Cursor', 'CU'], copilot: ['GitHub Copilot', 'CP'],
  opencode: ['OpenCode', 'OC'], cline: ['Cline', 'CN'], roo: ['Roo Code', 'RC'], windsurf: ['Windsurf', 'WS'], openclaw: ['OpenClaw', 'CW'], goose: ['Goose', 'GS'],
  continue: ['Continue', 'CT'], aider: ['Aider', 'AD'], 'amazon-q': ['Amazon Q', 'AQ'], droid: ['Factory Droid', 'FD'], kimi: ['Kimi', 'KM'], grok: ['Grok', 'GK'], llama: ['Llama', 'LM'], vscode: ['VS Code', 'VS'], other: ['Other client', 'AG'],
};
function agentClientMark(client, extraClass = '') {
  const family = Object.hasOwn(AGENT_CLIENTS, client?.family) ? client.family : 'other';
  const [label, mark] = AGENT_CLIENTS[family];
  return el('span', { class: `agent-client-mark agent-client-mark--${family} ${extraClass}`, 'aria-hidden': 'true', title: `${label} · reported by client` }, mark);
}
function agentClientLabel(client) {
  if (!client) return 'Not reported';
  const family = Object.hasOwn(AGENT_CLIENTS, client.family) ? client.family : 'other';
  return family === 'other' ? client.title || client.name || 'Client not reported' : AGENT_CLIENTS[family][0];
}
function agentModelLabel(client) {
  if (!client?.model) return '';
  const label = Object.hasOwn(AGENT_CLIENTS, client.modelFamily) && client.modelFamily !== 'other' ? AGENT_CLIENTS[client.modelFamily][0] : '';
  return label && client.model.toLowerCase() !== label.toLowerCase() ? `${label} · ${client.model}` : client.model;
}
function agentClientCell(client, reportedAt) {
  if (!client) return el('span', { class: 'muted' }, 'Not reported');
  const name = client.name || client.title;
  return el('div', { class: 'agent-client' }, agentClientMark(client), el('div', {},
    el('strong', {}, agentClientLabel(client)),
    ...(name ? [el('span', { class: 'muted' }, name, client.version ? ` · v${client.version}` : '')] : []),
    ...(client.model ? [el('span', { class: 'agent-model' }, `Model: ${agentModelLabel(client)}`, client.provider ? ` (${client.provider})` : '')] : []),
    el('span', { class: 'muted', title: reportedAt ? `Last reported ${new Date(reportedAt).toLocaleString()}` : null }, 'Client-reported')));
}
function actActorObj(actor, names) {
  const name = (actor.id && names && names[actor.id]) || actor.name;
  return actor.kind === 'user' && actor.id
    ? actAnchor(`#/users?focus=${encodeURIComponent(actor.id)}`, name, 'Open in People')
    : el('span', { class: 'act-actor' }, name);
}
function actPrincipalObj(pr, names) {
  if (!pr || pr === '*') return 'everyone';
  const i = pr.indexOf(':'); const kind = pr.slice(0, i); const id = pr.slice(i + 1);
  if (kind === 'user') return actUserObj(id, names);
  if (kind === 'group') return actConsoleObj('group', id, id);
  return pr;
}
// An address or name in bold, "Someone" when the row has none.
const bold = (text) => el('b', {}, text || 'Someone');
// Nodes joined as "a, b and c".
function listNodes(nodes) {
  return nodes.flatMap((n, i) => (i === 0 ? [n] : [i === nodes.length - 1 ? ' and ' : ', ', n]));
}
// Build the linear sentence for one item as a flat array of text + link nodes.
function activityLine(item, names) {
  const p = item.payload || {};
  const email = typeof p.email === 'string' && (p.email.startsWith('email:') || p.email === '[email omitted]') ? null : p.email;
  const s = actSubjRef(item.subject);
  const out = [actActorObj(item.actor, names)];
  if (item.actor.kind === 'agent' && item.actor.client) out.push(' ', el('span', { class: 'agent-client-tag', title: 'Reported on this request; not verified by Lolly.' }, agentClientLabel(item.actor.client), ...(item.actor.client.model ? [` · ${agentModelLabel(item.actor.client)}`] : [])));
  if (item.actor.kind === 'agent' && item.actor.invitedBy) out.push(' (invited by ', actUserObj(item.actor.invitedBy.id, names), ')');
  out.push(' ');
  const push = (...xs) => out.push(...xs);
  switch (item.action) {
    case 'auth.login': push('signed in', p.provider ? ` via ${p.provider}` : ''); break;
    case 'auth.password.link.issue': push('issued a ', p.purpose === 'reset' ? 'password' : 'sign-in', ' link for ', el('b', {}, email || 'someone')); break;
    case 'auth.password.set': push('set the password for ', el('b', {}, email || 'an account')); break;
    case 'link.create': push('created a ', el('b', {}, `${p.kind || 'share'} link`), p.toolId ? [' for ', actToolObj(p.toolId)] : '', s ? [': ', actConsoleObj('link', s.id, 'link')] : ''); break;
    case 'link.revoke': push('revoked ', actConsoleObj('link', s?.id, 'a link')); break;
    case 'session.create': push('created a session', p.toolId ? [' of ', actToolObj(p.toolId)] : '', s ? [': ', actSessionObj(s.id, p.toolId)] : '', p.projectId ? [' in ', actProjectObj(p.projectId)] : ''); break;
    case 'session.update': push('edited ', s ? actSessionObj(s.id, p.toolId) : 'a session', p.toolId ? [' of ', actToolObj(p.toolId)] : ''); break;
    case 'session.delete': push('deleted a session', p.toolId ? [' of ', actToolObj(p.toolId)] : ''); break;
    case 'sessions.bulk': push('bulk-edited sessions'); break;
    case 'project.create': push('created project ', s ? actProjectObj(s.id) : ''); break;
    case 'project.update': push('updated project ', s ? actProjectObj(s.id) : ''); break;
    case 'render.export': push(p.destination === 'download' ? 'downloaded ' : 'exported ', el('b', {}, p.format || 'a file'), p.toolId ? [' from ', actToolObj(p.toolId)] : ''); break;
    case 'tool.open': push('opened ', p.toolId ? actToolObj(p.toolId) : 'a tool'); break;
    case 'catalog.asset-use': push('used asset ', s ? actConsoleObj('asset', s.id, actShort(s.id)) : (p.assetId || '')); break;
    case 'catalog.provider.create': push('connected provider ', s ? actConsoleObj('provider', s.id) : '', p.kind ? ` (${p.kind})` : ''); break;
    case 'catalog.provider.update': push('updated provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.sync': push('synced provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.enable': push('enabled provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.disable': push('disabled provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.delete': push('removed provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.credential': push('set credentials on provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.expire': push('set expiry on asset ', s ? actConsoleObj('asset', s.id, actShort(s.id)) : ''); break;
    case 'catalog.revoke': push('revoked asset ', s ? actConsoleObj('asset', s.id, actShort(s.id)) : ''); break;
    case 'grant.create': push('granted ', el('b', {}, p.action || 'access'), p.resource && p.resource !== '*' ? [' on ', el('span', { class: 'mono' }, p.resource)] : '', p.principal ? [' to ', actPrincipalObj(p.principal, names)] : ''); break;
    case 'grant.delete': push('removed a grant of ', el('b', {}, p.action || 'access'), p.principal ? [' from ', actPrincipalObj(p.principal, names)] : ''); break;
    case 'group.create': push('created local group ', s ? actConsoleObj('group', s.id, s.id) : ''); break;
    case 'group.delete': push('deleted local group ', s ? s.id : ''); break;
    case 'user.local-groups': push('changed group membership for ', s ? actUserObj(s.id, names) : 'a user'); break;
    case 'user.disable': push('locked out ', s ? actUserObj(s.id, names) : 'a user'); break;
    case 'user.enable': push('restored ', s ? actUserObj(s.id, names) : 'a user'); break;
    case 'approval.submit': push('requested ', actConsoleObj('approval', s?.id, 'an approval')); break;
    case 'approval.approve': push('approved ', actConsoleObj('approval', s?.id, 'a request')); break;
    case 'approval.reject': push('rejected ', actConsoleObj('approval', s?.id, 'a request')); break;
    case 'approval.withdraw': push('withdrew ', actConsoleObj('approval', s?.id, 'an approval')); break;
    case 'message.send': push('sent ', actConsoleObj('message', s?.id, `a ${p.kind || ''} message`.replace(/\s+/g, ' ')), p.severity ? ` (${p.severity})` : ''); break;
    case 'policy.overlay.edit': push('edited tool policy for ', s ? actToolObj(s.id) : 'a tool'); break;
    case 'chain.edit': push('edited approval chain ', s ? actConsoleObj('chain', s.id, s.id) : ''); break;
    case 'telemetry.consent': push('updated their telemetry consent'); break;
    case 'guest.admit': push('joined via ', actConsoleObj('link', s?.id, 'a guest link'), p.name ? ` as ${p.name}` : ''); break;
    case 'render.denied': push('was blocked from ', p.toolId ? actToolObj(p.toolId) : 'a render', p.code ? ` (${p.code})` : ''); break;
    case 'agent.invite':
    case 'agent.project-invite': push('invited ', bold(p.agentLabel || 'an agent'), ' to ', s?.type === 'session' ? actSessionObj(s.id) : s ? actProjectObj(s.id) : 'a project'); break;
    case 'agent.account-invite': push('invited ', bold(p.agentLabel || 'an agent'), ' to act across their whole account'); break;
    case 'agent.revoke':
    case 'agent.account-revoke':
    case 'agent.project-revoke': push('revoked ', bold(p.agentLabel || 'an agent'), '’s invitation'); break;
    case 'agent.connect': push('connected to ', s?.type === 'session' ? actSessionObj(s.id, 'design') : s ? actProjectObj(s.id) : 'the workspace'); break;
    case 'agent.disconnect': push('disconnected from ', s?.type === 'session' ? actSessionObj(s.id, 'design') : s ? actProjectObj(s.id) : 'the workspace'); break;
    case 'agent.tool-call': push(p.outcome === 'rejected' ? 'was refused ' : p.outcome === 'partial' ? 'partially completed ' : 'used ', bold(p.tool), p.code ? ` (${p.code})` : ''); break;
    case 'agent.project-write': push('ran ', bold(p.tool), ' in ', s ? actProjectObj(s.id) : 'a project'); break;
    case 'mcp.connect': push('connected over MCP'); break;
    case 'mcp.tool-call': push(p.outcome === 'rejected' ? 'was refused ' : 'used ', bold(p.tool), ' over MCP', p.code ? ` (${p.code})` : ''); break;
    case 'collab.invite': push('invited ', p.invitee ? actUserObj(p.invitee, names) : 'a teammate', ' to co-edit ', s ? actSessionObj(s.id, p.toolId) : 'a session'); break;
    // Invitations and access requests (plans/74 invite spec 4.4). A step
    // taken before anyone is admitted is audited as `anonymous`, which the
    // feed names "the system", so those sentences lead with the address.
    case 'invite.create': push('invited ', bold(email), p.projects?.length ? [' to ', ...listNodes(p.projects.map((x) => actProjectObj(x.projectId)))] : ''); break;
    case 'invite.extend': push('added ', p.project?.projectId ? actProjectObj(p.project.projectId) : 'a project', ' to the invitation for ', bold(email)); break;
    case 'invite.accept': push('accepted the invitation for ', bold(email)); break;
    case 'invite.revoke': push('revoked the invitation for ', bold(email)); break;
    case 'invite.link': push('made a new invite link for ', bold(email)); break;
    case 'invite.open': out[0] = 'Someone'; push('opened ', email ? ['the invitation for ', bold(email)] : 'an invitation'); break;
    case 'invite.wrong-account': out[0] = bold(email); push('opened an invitation with another account'); break;
    case 'auth.denied': out[0] = bold(email); push('could not sign in', p.reason ? ` (${DENIED_REASON[p.reason] ?? p.reason.replace(/-/g, ' ')})` : ''); break;
    case 'access.request':
      if (p.kind === 'project') push(p.role === 'editor' ? 'asked to edit ' : 'asked to view ', p.projectId ? actProjectObj(p.projectId) : 'a project');
      else {
        if (item.actor?.kind !== 'user') out[0] = bold(email);
        push(p.kind === 'join' ? `asked to join ${workspaceName()}` : 'asked to use their own account for an invitation');
      }
      break;
    case 'access.request.held': out[0] = bold(email); push('asked again, and the request limit held it'); break;
    case 'access.approve': push('approved a request from ', bold(email)); break;
    case 'access.decline': push('declined a request from ', bold(email)); break;
    case 'access.withdraw': if (item.actor?.kind !== 'user') out[0] = 'Someone'; push('withdrew a request'); break;
    case 'access.supersede': push('closed a request, because the person got access another way'); break;
    default: push(item.action.replace(/\./g, ' '), s ? [' ', actConsoleObj(s.type, s.id)] : '');
  }
  return out;
}
// A small square marker per row: the pack's tool/asset preview when one exists
// (in-instance /catalog/ path only), else a category-icon badge. Air-gap-safe.
function activityThumb(item) {
  if (item.actor?.kind === 'agent' && item.actor.client) return agentClientMark(item.actor.client, 'act-thumb');
  const iconId = ACT_CAT_ICON[item.category] || 'overview';
  const badge = el('span', { class: 'act-thumb act-thumb--badge' }, navIcon(iconId));
  const p = item.payload || {};
  const s = actSubjRef(item.subject);
  const thumbId = p.toolId || (s && s.type === 'tool' && s.id) || (s && s.type === 'asset' && s.id) || p.assetId;
  if (thumbId) {
    const img = el('img', { class: 'act-thumb act-thumb--img', loading: 'lazy', alt: '', src: `/catalog/previews/${encodeURIComponent(thumbId)}.svg` });
    img.addEventListener('error', () => img.replaceWith(badge));
    return img;
  }
  return badge;
}

async function renderActivityFeed(host, params = new URLSearchParams()) {
  const state = { category: params.get('category') || '', actor: params.get('actor') || '', group: params.get('group') || '', day: params.get('day') || '', q: params.get('q') || '', nextBefore: null };
  let names = {};
  const list = el('ul', { class: 'act-list' });
  const moreWrap = el('div', { class: 'act-more' });

  function query(before) {
    const p = new URLSearchParams();
    for (const [k, v] of [['category', state.category], ['actor', state.actor], ['group', state.group], ['day', state.day], ['q', state.q]]) if (v) p.set(k, v);
    if (before) p.set('before', before);
    p.set('limit', '40');
    return p.toString();
  }
  const fetchPage = (reset) => api(`/api/v1/activity?${query(reset ? null : state.nextBefore)}`);

  // Controls need the facets (types, people) + the group list, so fetch the
  // first page and the groups before building the filter bar.
  let first, groups;
  try {
    [first, groups] = await Promise.all([
      fetchPage(true),
      api('/api/v1/groups').then((r) => r.groups ?? []).catch(() => []),
    ]);
  } catch (e) {
    host.replaceChildren(el('p', { class: 'sub' }, e.status === 403
      ? 'Activity access follows the deployment policy and audit permissions.'
      : `Activity did not load: ${e.message}`));
    return;
  }
  names = { ...names, ...(first.names || {}) };
  state.nextBefore = first.nextBefore;

  const search = el('input', { type: 'search', placeholder: 'Search activity…', 'aria-label': 'Search activity' });
  search.value = state.q;
  let deb; search.oninput = () => { clearTimeout(deb); deb = setTimeout(() => { state.q = search.value.trim(); reload(); }, 250); };
  const catSel = el('select', { 'aria-label': 'Filter by type' },
    el('option', { value: '' }, 'All types'),
    ...(state.category && !first.categories.some(c => c.key === state.category) ? [el('option', { value: state.category }, ACT_CAT_LABEL[state.category] || state.category)] : []),
    ...first.categories.map((c) => el('option', { value: c.key }, `${ACT_CAT_LABEL[c.key] ?? c.key} (${c.count})`)));
  catSel.value = state.category;
  catSel.onchange = () => { state.category = catSel.value; reload(); };
  // People and groups can be long lists → searchable comboboxes.
  const personBox = searchSelect(first.actors.map((a) => ({ value: a.id, label: a.name })),
    { placeholder: 'Anyone', strict: true, onchange: (v) => { state.actor = v; reload(); } });
  const groupBox = searchSelect(groups.map((g) => ({ value: g.name, label: g.name })),
    { placeholder: 'Any group', onchange: (v) => { state.group = v; reload(); } });
  personBox.set(state.actor); groupBox.set(state.group);
  const dayInput = el('input', { type: 'date', 'aria-label': 'Filter by day' });
  dayInput.value = state.day;
  dayInput.onchange = () => { state.day = dayInput.value; reload(); };
  const clearBtn = el('button', { class: 'link-btn', onclick: () => {
    state.category = state.actor = state.group = state.day = state.q = '';
    search.value = ''; catSel.value = ''; personBox.set(''); groupBox.set(''); dayInput.value = '';
    reload();
  } }, 'Clear');
  const bar = el('div', { class: 'act-bar' },
    field('Search', search), field('Type', catSel), field('Person or agent', personBox.node),
    field('Group', groupBox.node), field('Day', dayInput),
    el('div', { class: 'act-bar-clear' }, clearBtn));

  function activityRow(item) {
    const time = el('button', { class: 'act-time', title: 'Filter to this day',
      'aria-label': `Filter to ${item.at.slice(0, 10)}`,
      onclick: () => { state.day = item.at.slice(0, 10); dayInput.value = state.day; reload(); } }, when(item.at));
    const tag = el('button', { class: 'act-tag', title: `Filter to ${item.category}`,
      'aria-label': `Filter to ${item.category}`,
      onclick: () => { state.category = item.category; catSel.value = item.category; reload(); } }, item.category);
    return el('li', { class: 'act-row' },
      activityThumb(item),
      el('div', { class: 'act-body' },
        el('div', { class: 'act-line' }, ...activityLine(item, names).flat(Infinity).filter((x) => x !== '' && x != null)),
        el('div', { class: 'act-meta' }, time, tag)));
  }

  function render(data, reset) {
    names = { ...names, ...(data.names || {}) };
    state.nextBefore = data.nextBefore;
    if (reset) list.replaceChildren();
    for (const item of data.items) list.append(activityRow(item));
    if (reset && !list.children.length) list.append(el('li', { class: 'act-empty' }, 'No activity matches these filters.'));
    if (reset) announce(list.children.length && !list.querySelector('.act-empty') ? `${list.children.length} activity items` : 'No activity matches these filters');
    moreWrap.replaceChildren(state.nextBefore ? el('button', { onclick: loadMore }, 'Load more') : null);
  }
  const retry = (fn) => el('p', { class: 'sub flush' }, el('button', { onclick: fn }, 'Try again'));
  async function reload() {
    moreWrap.replaceChildren(el('span', { class: 'sub flush' }, 'Loading…'));
    try { render(await fetchPage(true), true); }
    catch { list.replaceChildren(el('li', { class: 'act-empty' }, 'Couldn’t load activity.')); moreWrap.replaceChildren(retry(reload)); }
  }
  async function loadMore() {
    try { render(await fetchPage(false), false); }
    catch { moreWrap.replaceChildren(retry(loadMore)); }
  }

  host.replaceChildren(bar, list, moreWrap);
  render(first, true);
}

// The release notice's helpers (update-notice.js), from this file's own toolkit.
const updateDeps = () => ({ el, api, toast, announce, relTime, copy: copyButton });
// Owners and admins (fleet.view) only: the server refuses anyone else, and the
// console does not ask on their behalf. Reads memory on the server, never the network.
const releaseUpdates = () => (canAction('fleet.view') ? api('/api/v1/admin/updates').catch(() => null) : Promise.resolve(null));

async function viewOverview(main) {
  const [summary, fleet, stats, appr, auditHead, asks, agentUse, updates] = await Promise.all([
    api('/api/v1/telemetry/summary'),
    canView('fleet') ? api('/api/v1/fleet').catch(() => null) : null,
    api('/api/v1/stats/overview').catch(() => null),
    api('/api/v1/approvals').catch(() => null),
    canView('audit') ? api('/api/v1/audit?limit=1').catch(() => null) : null,
    canView('users') ? api('/api/v1/access-requests?status=open').catch(() => null) : null,
    canView('agents') ? api('/api/v1/agents/activity?days=14').catch(() => null) : null,
    releaseUpdates(),
  ]);
  const d14 = summary.days;
  const events14 = d14.reduce((a, d) => a + d.events, 0);
  const exports14 = d14.reduce((a, d) => a + d.exports, 0);
  const linkSummary = canView('links') ? (stats?.links ?? null) : null;
  const liveLinks = linkSummary?.live ?? 0;
  const clients = (fleet?.clients ?? []).reduce((a, c) => a + c.count, 0);

  main.append(
    el('h1', {}, 'Overview'),
  );
  // A newer Lolly Work release, until dismissed for that version (update-notice.js).
  if (updates && shouldShowBanner(updates)) main.append(updateNotice(updates, updateDeps(), { banner: true }));

  // ── what needs me — the role-aware lead. Charts describe the instance; this
  // strip is the task list, so it renders FIRST and only when something is
  // genuinely waiting (a quiet instance stays quiet). Every source above is
  // fetch-tolerant: a viewer without approvals/audit permission just sees fewer
  // rows, never a broken overview.
  // Each row: the destination view's own nav icon + a pill link tinted by
  // severity (critical / review / warning — the validated status palette, so
  // urgency is never brand-themed). Icon and tint travel together on the pill.
  const needs = [];
  if (auditHead?.chain && auditHead.chain.ok === false) {
    needs.push({ level: 'critical', icon: 'audit', href: '#/audit', text: `Audit chain broken at #${auditHead.chain.badSeq}` });
  }
  const inboxCount = appr?.approvals ? appr.approvals.filter((a) => a.relation === 'inbox').length : 0;
  noteWaitingCount(appr?.approvals);
  if (inboxCount) {
    needs.push({ level: 'review', icon: 'approvals', href: '#/approvals', text: `${fmt(inboxCount)} approval${inboxCount === 1 ? '' : 's'} waiting on you` });
  }
  // Access requests the viewer may answer (plans/74 invite spec 4.4).
  const asking = asks?.requests?.length ?? 0;
  if (asking) {
    needs.push({ level: 'review', icon: 'users', href: '#/users?tab=requests', text: `${fmt(asking)} access request${asking === 1 ? '' : 's'} waiting` });
  }
  const expiring = linkSummary?.expiring7d ?? 0;
  if (expiring) {
    needs.push({ level: 'warning', icon: 'links', href: '#/links', text: `${fmt(expiring)} live link${expiring === 1 ? '' : 's'} expire${expiring === 1 ? 's' : ''} within 7 days` });
  }
  if (needs.length) {
    main.append(el('div', { class: 'card needs-card' },
      el('h2', {}, 'Needs attention'),
      el('ul', { class: 'needs-list' }, ...needs.map((n) =>
        el('li', {},
          el('a', { class: `needs-link needs-${n.level}`, href: n.href },
            navIcon(n.icon), n.text))))));
  }
  const actions = [
    ...(canView('users') && canAction('user.invite') ? [['users?tab=invitations', 'Invite people', 'users']] : []),
    ...(canView('approvals') ? [['approvals', 'Review approvals', 'approvals']] : []),
    ...(canView('catalog') ? [['catalog', 'Manage assets', 'catalog']] : []),
    ...(canView('design') ? [['design', 'Review design system', 'design']] : []),
  ];
  if (actions.length) main.append(el('section', { class: 'overview-actions', 'aria-label': 'Quick actions' },
    el('h2', {}, 'Quick actions'), el('div', { class: 'quick-actions' }, ...actions.map(([path, label, icon]) =>
      el('a', { class: 'btn', href: `#/${path}` }, navIcon(icon), label)))));
  if (events14 === 0 && clients === 0 && liveLinks === 0 && fleet && linkSummary) {
    main.append(el('p', { class: 'card zero-banner' }, 'Activity appears here as people use Lolly. Start by reviewing the design system and inviting your team.'));
  }
  if ((canView('fleet') && !fleet) || (canView('links') && !linkSummary)) {
    main.append(el('p', { class: 'sub', role: 'status' }, 'Some connection or share-link data is unavailable. Refresh the page to try again.'));
  }
  main.append(
    el('div', { class: 'grid tiles overview-figures' },
      tile('Exports (14 days)', fmt(exports14)),
      tile('Active people (14 days)', fmt(summary.totals.activeUsers)),
      ...(canView('links') ? [tile('Live share links now', linkSummary ? fmt(liveLinks) : 'Unavailable')] : []),
    ),
    el('details', { class: 'ov-section overview-detail' },
      el('summary', {}, el('h2', { class: 'section-h' }, 'Usage and exports'), el('span', { class: 'muted' }, 'Last 14 days')),
      el('div', { class: 'grid two' },
      el('div', { class: 'card' }, el('h3', {}, 'Activity per day'),
        lineChart(d14, [{ key: 'events', label: 'Events' }, { key: 'exports', label: 'Exports' }, { key: 'users', label: 'Users' }])),
      el('div', { class: 'card' }, el('h3', {}, 'Top tools'),
        hbarChart(summary.topTools.map((t) => ({ label: t.toolId, value: t.count })), { empty: 'No tool usage in the last 14 days.' })),
      el('div', { class: 'card' }, el('h3', {}, 'Exports by format'),
        hbarChart(summary.formats.map((f) => ({ label: f.format, value: f.count })), { color: SERIES[1], empty: 'No exports yet. They appear once an app renders one.' })),
      ...(fleet ? [el('div', { class: 'card' }, el('h3', {}, 'Requests by app'),
        hbarChart(fleetChartRows(fleet.clients), { colorOf: shellColorOf, empty: 'No apps have connected yet.' }))] : []),
    )),
  );

  if (agentUse) main.append(el('details', { class: 'ov-section overview-detail agent-overview' },
    el('summary', {}, el('h2', { class: 'section-h' }, 'Agent activity'), el('span', { class: 'muted' }, 'Last 14 days')),
    el('div', { class: 'agent-heading' },
      headingWithTip('h3', [navIcon('agents'), 'Agents'], 'Delegated work across the last 14 days. Each agent acts under the access of the person who invited it.'),
      el('a', { class: 'btn', href: '#/agents' }, 'View agent activity')),
    el('div', { class: 'grid tiles' }, tile('Agents used', fmt(agentUse.summary.agentsUsed)), tile('Tool calls', fmt(agentUse.summary.toolCalls)),
      tile('Rejected calls', fmt(agentUse.summary.rejected)), tile('In document rooms now', agentUse.summary.connected === null ? 'Unavailable' : fmt(agentUse.summary.connected))),
    ...(agentUse.truncated || agentUse.inventoryTruncated ? [el('p', { class: 'sub' }, 'This summary is limited to the most recent recorded activity. Open Agents for coverage details.')] : [])));

  // ── seat / session utility (internal instance — utilisation shown in full) ──
  // Extended telemetry summary carries per-kind session durations; tolerate an
  // older server that predates it so the whole overview never breaks.
  const emptyUtil = { count: 0, totalSeconds: 0, avgSeconds: 0, perDay: [] };
  const sess = summary.sessions ?? { tool: emptyUtil, shell: emptyUtil };
  const totalSecs = sess.tool.totalSeconds + sess.shell.totalSeconds;
  const totalCount = sess.tool.count + sess.shell.count;
  const activeUsers = summary.totals.activeUsers;
  const avgSecs = totalCount ? totalSecs / totalCount : 0;
  const perUser = activeUsers ? totalCount / activeUsers : 0;

  // Secondary analytics live behind a disclosure so the landing view leads with
  // the headline activity numbers instead of an undifferentiated wall of charts.
  main.append(
    el('details', { class: 'ov-section overview-detail' },
      el('summary', {}, el('h2', { class: 'section-h' }, 'Session time'),
        helpTip('Time spent in tools and the app over the last 14 days. These figures cover the tool editor and the web app. CLI sessions are not counted.', 'Session time')),
      el('div', { class: 'grid tiles' },
        tile('Total session time', fmtDuration(totalSecs)),
        tile('Avg session length', fmtDuration(avgSecs)),
        tile('Sessions per person', perUser ? perUser.toFixed(1) : '—'),
        tile('Tool sessions', fmt(sess.tool.count)),
        tile('Shell sessions', fmt(sess.shell.count)),
      ),
      el('div', { class: 'grid two' },
        el('div', { class: 'card' }, el('h2', {}, 'Tool session time'),
          sess.tool.perDay.length
            ? lineChart(sess.tool.perDay, [{ key: 'seconds', label: 'Seconds' }])
            : el('p', { class: 'empty' }, 'No tool sessions recorded yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Web shell session time'),
          sess.shell.perDay.length
            ? lineChart(sess.shell.perDay, [{ key: 'seconds', label: 'Seconds' }])
            : el('p', { class: 'empty' }, 'No web shell sessions recorded yet.')),
      ),
    ),
  );

  // ── catalog & content (inventory from the store, popularity from telemetry) ─
  const topAssets = summary.topAssets ?? [];
  const topDownloads = summary.topDownloads ?? [];
  const destinations = summary.destinations ?? [];
  const cat = stats?.catalog ?? { total: 0, byState: { live: 0, scheduled: 0, expired: 0, revoked: 0 } };
  const proj = stats?.projects ?? { total: 0, active: 0, top: [] };
  const byState = cat.byState ?? { live: 0, scheduled: 0, expired: 0, revoked: 0 };

  main.append(
    el('details', { class: 'ov-section overview-detail' },
      el('summary', {}, el('h2', { class: 'section-h' }, 'Assets and projects'),
        helpTip('Popularity and exports cover the last 14 days. Inventory is current. Crops and other edits count as tool activity above. Per-item download figures need the apps to report those events.', 'Assets and projects')),
      el('div', { class: 'grid tiles' },
        tile('Catalog items', fmt(cat.total)),
        tile('Live', fmt(byState.live)),
        tile('Scheduled', fmt(byState.scheduled)),
        tile('Expired', fmt(byState.expired)),
        tile('Revoked', fmt(byState.revoked)),
        tile('Projects', fmt(proj.total)),
        tile('Sessions', fmt(stats?.sessions?.total ?? 0)),
        // Refused CAS writes + bulk skips (plans/23 §3.D) — sustained volume here
        // is the measured demand signal for live co-editing (plans/14 §9).
        tile('Sync conflicts (30 days)', fmt(stats?.sessions?.conflicts30d ?? 0)),
      ),
      el('div', { class: 'grid two' },
        el('div', { class: 'card' }, el('h2', {}, 'Most-used catalog items'),
          topAssets.length
            ? hbarChart(topAssets.map((a) => ({ label: a.assetId, value: a.count })))
            : el('p', { class: 'empty' }, 'No catalog-asset use recorded yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Most-downloaded catalog items'),
          topDownloads.length
            ? hbarChart(topDownloads.map((a) => ({ label: a.assetId, value: a.count })), { color: SERIES[2] })
            : el('p', { class: 'empty' }, 'No catalog downloads recorded yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Projects by item count'),
          (proj.top ?? []).length
            ? hbarChart(proj.top.map((p) => ({ label: p.archived ? `${p.name} (archived)` : p.name, value: p.items })), { color: SERIES[2] })
            : el('p', { class: 'empty' }, 'No projects yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Exports by destination'),
          destinations.length
            ? hbarChart(destinations.map((d) => ({ label: d.destination, value: d.count })), { color: SERIES[1] })
            : el('p', { class: 'empty' }, 'No exports recorded yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Assets by state'),
          cat.total
            ? hbarChart([
                { label: 'live', value: byState.live },
                { label: 'scheduled', value: byState.scheduled },
                { label: 'expired', value: byState.expired },
                { label: 'revoked', value: byState.revoked },
              ], { color: SERIES[2] })
            : el('p', { class: 'empty' }, 'No catalog items in this deployment.')),
      ),
    ),
  );
}

// ── activity view (its own section, listed under Overview) ──────────────────
async function viewActivity(main, params) {
  const actHost = el('div', { class: 'act-host' });
  const hdr = await activityHeader('All audited events per day.', [
    { key: 'a', label: 'Events', match: ['*'] },
  ]);
  main.replaceChildren(
    headingWithTip('h1', 'Activity', 'What people are doing, newest first. Names, tools, sessions and dates are links.'),
    ...(hdr ? [hdr] : []),
    actHost,
  );
  await renderActivityFeed(actHost, params).catch(() => { actHost.replaceChildren(el('p', { class: 'sub' }, 'Activity is unavailable right now.')); });
}

// ── agents — delegated identity, outcomes and room presence ─────────────────
const AGENT_STATUS = { active: 'Active invitation', expired: 'Expired', revoked: 'Revoked', unavailable: 'Unavailable' };
function agentActivityRow(item, names) {
  const outcome = item.payload?.outcome;
  return el('li', { class: 'act-row' }, activityThumb(item), el('div', { class: 'act-body' },
    el('div', { class: 'act-line' }, ...activityLine(item, names).flat(Infinity)),
    el('div', { class: 'act-meta' }, el('time', { datetime: item.at }, when(item.at)),
      ...(outcome ? [el('span', { class: `agent-outcome agent-outcome--${['rejected', 'partial', 'succeeded'].includes(outcome) ? outcome : 'unknown'}` }, outcome === 'succeeded' ? 'Succeeded' : outcome === 'partial' ? 'Partially accepted' : outcome === 'rejected' ? 'Rejected' : 'Outcome unreported')] : []),
      ...(item.payload?.acceptedOps !== undefined ? [el('span', {}, `${fmt(item.payload.acceptedOps)} operations accepted · ${fmt(item.payload.rejectedOps || 0)} rejected`)] : []))));
}
function renderAgentConnectGuide() {
  const canManage = canAction('token.manage');
  const showTokens = canView('tokens');
  if (typeof agentConnectGuideCard === 'function') {
    return agentConnectGuideCard({ el, canManageTokens: canManage, docHref: resolveDocHref, showTokensLink: showTokens });
  }
  const origin = document.location?.origin ?? '';
  const wsEndpoint = `${origin}/api/workspace/mcp`;
  const orgEndpoint = `${origin}/api/v1/mcp`;
  const lane = (title, where, endpoint, note, link) => el('div', { class: 'agent-guide-lane' },
    el('h3', { class: 'detail-h' }, title),
    el('p', { class: 'flush' }, where),
    el('p', { class: 'sub flush' }, 'Endpoint: ', el('code', {}, endpoint)),
    el('p', { class: 'sub flush' }, note),
    link);
  return el('section', { class: 'card stack agent-guide-card' },
    el('h2', {}, 'Choose how the agent connects'),
    el('div', { class: 'agent-guide-grid' },
      lane('1. One document', 'Open the design in Lolly and choose Share, then Invite an agent.', wsEndpoint,
        'Uses an lwa_... invitation scoped to that document only (Can edit or Can read).',
        el('p', { class: 'flush' }, el('a', { href: resolveDocHref('document-agents') }, 'Document & project invitations'))),
      lane('2. A team project or your account', 'Open Projects or Account, then Agents in Lolly.', wsEndpoint,
        'Uses an lwa_... invitation bounded by your project role and expiry.', null),
      lane('3. Unattended pipeline or organisation MCP', showTokens ? 'Issue a scoped service token in Access tokens.' : 'Issue a scoped service token in Access tokens.',
        orgEndpoint,
        canManage
          ? 'Uses an lwt_... service token for /api/v1/mcp and /api/v1/render.'
          : 'Only an instance owner (or a group granted token.manage in Permissions) can mint service tokens.',
        el('p', { class: 'flush' },
          showTokens ? el('a', { class: 'btn btn-sm', href: '#/tokens' }, 'Open Access tokens') : null,
          showTokens ? ' ' : null,
          el('a', { href: resolveDocHref('automation-api') }, 'Automation API guide')))));
}

async function viewAgents(main) {
  let disposed = false, timer, inFlight = false, days = '30';
  const period = el('select', { 'aria-label': 'Agent activity period' }, ...[7, 30, 90].map(n => el('option', { value: n, selected: n === 30 ? 'selected' : null }, `Last ${n} days`)));
  const updated = el('p', { class: 'sub flush', role: 'status' });
  const metrics = el('div'), detail = el('div'), errors = el('div', { role: 'status' });
  const refresh = el('button', { type: 'button', onclick: () => void load(true) }, navIcon('activity'), 'Refresh');
  const connectDisclosure = el('details', { class: 'card compose-section project-disclosure' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Connect an agent')),
    renderAgentConnectGuide());
  main.append(
    headingWithTip('h1', 'Agents', 'See who invited each agent, where it works, and whether its tool calls succeeded. Credentials and document contents stay private.'),
    el('div', { class: 'agent-toolbar' }, field('Activity period', period), refresh, updated),
    connectDisclosure,
    errors, metrics, detail);
  const dispose = () => { disposed = true; clearTimeout(timer); };
  disposeAgentView = dispose;
  function render(data, replaceDetail) {
    const s = data.summary;
    metrics.replaceChildren(el('div', { class: 'grid tiles' },
      tile('Agents used', fmt(s.agentsUsed)), tile('Tool calls', fmt(s.toolCalls)), tile('Succeeded', fmt(s.succeeded)), tile('Partially accepted', fmt(s.partial)), tile('Rejected', fmt(s.rejected)),
      tile('In document rooms now', s.connected === null ? 'Unavailable' : fmt(s.connected))),
      ...(s.invited || s.revoked || s.acceptedOps || s.rejectedOps
        ? [el('p', { class: 'sub' }, `${fmt(s.invited)} invitations created · ${fmt(s.revoked)} revoked · ${fmt(s.acceptedOps)} document edits accepted · ${fmt(s.rejectedOps)} rejected`)] : []),
      ...(data.truncated || data.inventoryTruncated ? [el('p', { class: 'agent-coverage' }, `Coverage limited: newest ${fmt(data.limits.events)} agent events and ${fmt(data.limits.agents)} agents. Counts may be lower than the full period. Choose a shorter period or use the audit log for complete history.`)] : []));
    updated.textContent = `Updated ${new Date(data.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · refreshes every 15 seconds`;
    if (!replaceDetail) return;
    const rows = data.agents.map(a => el('tr', {},
      el('td', {}, el('div', { class: 'agent-identity' }, navIcon('agents'), el('div', {}, el('strong', {}, a.label), el('span', { class: 'muted' }, a.lastTool || 'No tool calls yet')))),
      el('td', {}, agentClientCell(a.client, a.clientReportedAt)),
      el('td', {}, a.invitedBy ? actUserObj(a.invitedBy.id, { [a.invitedBy.id]: a.invitedBy.name }) : 'Former member'),
      el('td', {}, ...(a.project ? [el('a', { href: lollyHref(`/#/p?team=${encodeURIComponent(a.project.id)}`) }, a.project.name)] : ['Unavailable project']),
        ...(a.session ? [el('div', { class: 'muted' }, el('a', { href: lollySessionHref(a.session.id) }, a.session.name))] : [])),
      el('td', {}, a.role ? `${a.role === 'editor' ? 'Editor' : 'Viewer'} · ${a.scope === 'document' ? 'document' : a.scope === 'account' ? 'whole account' : 'project'}` : 'Unknown'),
      el('td', {}, el('span', { class: 'agent-state', title: 'Current access is checked again on every tool call.' }, AGENT_STATUS[a.status] || a.status),
        el('div', { class: 'muted' }, a.connected === null ? 'Room presence unavailable' : a.connected ? 'In a document room' : 'Not in a document room'),
        ...(a.expiresAt ? [el('div', { class: 'muted' }, `Expires ${new Date(a.expiresAt).toLocaleString()}`)] : [])),
      el('td', { 'data-sort': a.calls }, el('strong', {}, fmt(a.calls)), ...(a.rejected || a.partial ? [el('div', { class: 'muted' }, `${fmt(a.rejected)} rejected · ${fmt(a.partial)} partial`)] : [])),
      el('td', { 'data-sort': a.lastActivity }, el('time', { datetime: a.lastActivity, title: new Date(a.lastActivity).toLocaleString() }, when(a.lastActivity))),
      el('td', {}, el('a', { class: 'btn', href: `#/activity?category=agent&actor=${encodeURIComponent(a.id)}`, title: `Activity for ${a.label}` }, 'Activity'))));
    const inventory = el('div', { class: 'card' },
      headingWithTip('h2', 'Agents seen in this period',
        'Client identity is the last report in this period. Names and models are supplied by the client, not verified by Lolly. A client name alone does not identify its model. Access belongs to the inviter. An active invitation can still be refused when project permissions, locks or account access change.'),
      ...(rows.length ? [dataTable(['Agent', 'Client / model', 'Invited by', 'Workspace', 'Access', 'Invitation & presence', 'Tool calls', 'Last activity', { label: 'Actions', sort: false }], rows,
        { filter: true, paginate: true, pageSize: 25, csv: true, csvName: 'agent-activity.csv' })] : [el('p', { class: 'empty' }, 'No agents have been invited or used in this period. Invite an agent from a shared project or design session to begin.')]));
    const timeline = el('div', { class: 'card' },
      el('div', { class: 'agent-heading' },
        headingWithTip('h2', 'Recent agent activity', 'Newest 100 events in this period. Tool outcomes include rejected and partially accepted edits.'),
        el('a', { class: 'btn', href: '#/activity?category=agent' }, 'Full timeline')),
      el('ul', { class: 'act-list' }, ...(data.timeline.length ? data.timeline.map(item => agentActivityRow(item, data.names)) : [el('li', { class: 'act-empty' }, 'Agent activity will appear here when an invitation is used.')])));
    const selected = detail.querySelector('[role=tab][aria-selected=true]')?.getAttribute('aria-controls')?.replace('agent-details-', '') || 'agents';
    detail.replaceChildren(sectionTabs('Agent details', [{ id: 'agents', label: 'Agents', count: data.agents.length, content: inventory }, { id: 'activity', label: 'Activity', count: data.timeline.length, content: timeline }], selected).element);
  }
  async function load(manual = false) {
    if (disposed || inFlight || !main.isConnected) return;
    inFlight = true; refresh.disabled = true;
    const requestedDays = days;
    try {
      const data = await api(`/api/v1/agents/activity?days=${requestedDays}`);
      if (disposed || days !== requestedDays) return;
      errors.replaceChildren();
      // Keep table search, sorting and keyboard focus while someone is using it.
      const editing = detail.contains(document.activeElement) || !!detail.querySelector('input[type=search]')?.value;
      render(data, manual || !editing);
    } catch (error) {
      if (!disposed) errors.replaceChildren(el('p', { class: 'sub' }, error.status === 403 ? 'Agent activity needs permission to read the audit log.' : error.status === 401 ? 'Sign in again to see agent activity.' : 'Agent activity could not refresh. Showing the last successful snapshot.', ...(error.status === 401 || error.status === 403 ? [] : [el('button', { type: 'button', onclick: () => void load(true) }, 'Try again')])));
      if (error.status === 401 || error.status === 403) { metrics.replaceChildren(); detail.replaceChildren(); dispose(); }
    } finally {
      inFlight = false; refresh.disabled = false; clearTimeout(timer);
      if (!disposed) {
        if (days !== requestedDays) void load(true); else scheduleRefresh();
      }
    }
  }
  function scheduleRefresh() { timer = setTimeout(() => { if (disposed) return; if (document.visibilityState === 'visible') void load(); else scheduleRefresh(); }, 15_000); }
  period.onchange = () => { days = period.value; void load(true); };
  await load(true);
}

// Settings link to the same routes as search and saved bookmarks.
const LEGACY_INSTANCE_VIEWS = ['tools', 'catalog', 'providers', 'design', 'brand-pages', 'first-use', 'flags', 'injectables', 'limits'];
const SETTINGS_SECTIONS = [
  { title: 'Brand and app', items: [
    ['design', 'Review brand colours, typography and design rules.'],
    ['first-use', 'Choose featured tools and utilities, theme defaults and the welcome notice.'],
    ['flags', 'Choose which optional features people can use.'],
    ['injectables', 'Publish banners, resources and extra tools to the app.'],
  ] },
  { title: 'Access and approvals', items: [
    ['grants', 'Allow or deny actions for people and groups.'],
    ['tokens', 'Connect provisioning services and automation.'],
    ['chains', 'Set the review steps for an approval.'],
    ['preview', 'Check what selected groups can access.'],
  ] },
  { title: 'Server', items: [
    ['setup', 'Configure sign-in, storage and server services.'],
    ['limits', 'Check usage limits and where they are set.'],
  ] },
];
const SETTINGS_ROUTES = SETTINGS_SECTIONS.flatMap(section => section.items.map(([id]) => id)).filter(id => id !== 'design');

function taskHomeEnabled() {
  return typeof renderHomeTasksView === 'function'
    && typeof isTaskHomeEnabled === 'function'
    && isTaskHomeEnabled(session, typeof localStorage !== 'undefined' ? localStorage : null);
}

function strictAccessContext() {
  return {
    session,
    canView: (id) => session?.console?.views?.[id] === true,
    canAction: (action) => Array.isArray(session?.console?.actions) && session.console.actions.includes(action),
  };
}

function consoleRoute(hash) {
  const raw = hash.replace(/^#\/?/, '');
  const qi = raw.indexOf('?');
  let id = (qi >= 0 ? raw.slice(0, qi) : raw) || (taskHomeEnabled() ? 'home' : 'overview');
  const params = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
  if (id === 'instance' && LEGACY_INSTANCE_VIEWS.includes(params.get('tab'))) {
    id = params.get('tab'); params.delete('tab');
  }
  return { id, params };
}

// Limits and quotas (plans/82 M7; Andy, 2026-11-07): every limit Work enforces, with
// its value and where it comes from. Each figure is read by the server from the
// constant or the setting its own check reads, so this page cannot drift from the code.
const LIMIT_SOURCE_WORDS = { configuration: 'Configuration', environment: 'Environment', 'built-in': 'Built-in default' };
function limitValueText(entry) {
  const v = entry.value;
  if (v === null) return 'No cap';
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  if (typeof v === 'string') return entry.unit === 'mode' && /^[a-z]+$/.test(v) ? v.charAt(0).toUpperCase() + v.slice(1) : v;
  const n = Number(v);
  // Whole figures in full: a maximum such as 1,000,000 must not read as "1000K".
  const full = (x) => Number(x).toLocaleString('en');
  switch (entry.unit) {
    case 'bytes': return fmtBytes(n);
    case 'ms': return n >= 86_400_000 && n % 86_400_000 === 0 ? `${full(n / 86_400_000)} ${n === 86_400_000 ? 'day' : 'days'}`
      : n >= 3_600_000 && n % 3_600_000 === 0 ? `${full(n / 3_600_000)} h`
      : n >= 60_000 && n % 60_000 === 0 ? `${full(n / 60_000)} min` : n >= 1000 && n % 1000 === 0 ? `${full(n / 1000)} s` : `${full(n)} ms`;
    case 'seconds': return n >= 86_400 && n % 86_400 === 0 ? `${full(n / 86_400)} ${n === 86_400 ? 'day' : 'days'}`
      : n >= 3600 && n % 3600 === 0 ? `${full(n / 3600)} h` : n >= 60 && n % 60 === 0 ? `${full(n / 60)} min` : `${full(n)} s`;
    case 'days': return n === 0 ? '0 (kept)' : `${full(n)} ${n === 1 ? 'day' : 'days'}`;
    case 'per-minute': return `${full(n)} a minute`;
    case 'per-second': return `${full(n)} a second`;
    case 'rows': return `${full(n)} ${n === 1 ? 'row' : 'rows'}`;
    default: return full(n);
  }
}
async function viewLimits(main) {
  let data;
  try { data = await api('/api/v1/limits'); }
  catch (e) { main.append(el('h1', {}, 'Limits and quotas'), el('p', { class: 'form-err' }, e.message)); return; }
  const limits = data.limits ?? [];
  const areas = [...new Set(limits.map((l) => l.area))];
  const changed = limits.filter((l) => l.source !== 'built-in').length;
  const search = el('input', { type: 'search', placeholder: 'Find a limit', 'aria-label': 'Find a limit', autocomplete: 'off' });
  const none = el('p', { class: 'empty', role: 'status', hidden: '' }, 'No limits match.');
  // One line for each area. A search opens the areas that hold a match.
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    let shown = 0;
    for (const card of main.querySelectorAll('.limits-area')) {
      const inArea = card.querySelector('h2').textContent.toLowerCase().includes(query);
      let found = 0;
      for (const row of card.querySelectorAll('tr[data-limit]')) {
        row.hidden = !inArea && !row.textContent.toLowerCase().includes(query);
        if (!row.hidden) found++;
      }
      card.hidden = !found;
      card.open = !!query && found > 0;
      shown += found;
    }
    none.hidden = shown > 0;
  });
  main.append(
    headingWithTip('h1', 'Limits and quotas', 'Agent tokens show their own limits on each programme’s Agent tokens card.'),
    el('p', { class: 'sub' }, `${fmt(limits.length)} limits, ${fmt(changed)} set by configuration or the environment.`),
    search, none,
    ...areas.map((area) => el('details', { class: 'card limits-area' },
      el('summary', {}, el('h2', { class: 'flush' }, area),
        el('span', { class: 'muted' }, fmt(limits.filter((l) => l.area === area).length))),
      // Two columns, so a phone keeps the value and its source beside the limit.
      dataTable(['Limit', 'Value and source'], limits.filter((l) => l.area === area).map((l) => el('tr', { 'data-limit': l.id },
        el('td', {}, el('div', { class: 'cell-lines' }, el('span', {}, l.label), l.note ? el('span', { class: 'muted' }, l.note) : null, el('span', { class: 'muted mono limit-id' }, l.id))),
        el('td', {}, el('div', { class: 'cell-lines' }, el('strong', {}, limitValueText(l)),
          l.source === 'built-in' ? el('span', { class: 'muted' }, LIMIT_SOURCE_WORDS[l.source]) : el('span', { class: 'status review' }, LIMIT_SOURCE_WORDS[l.source] ?? l.source))))),
      // Every limit stays on the page: no pager hides the later rows of a long area.
      { filter: false, paginate: false }))));
}

async function viewInstance(main, params) {
  main.append(headingWithTip('h1', 'Settings', 'Manage your organisation’s brand, access and app configuration.'));
  // The release this deployment runs, and a newer one with its upgrade steps.
  const updates = await releaseUpdates();
  if (updates) main.append(releaseCard(updates, updateDeps()));
  if (params?.get?.('tab')) {
    main.append(el('p', { class: 'empty' }, 'That settings section is not available. Choose a section below.'));
  }
  for (const section of SETTINGS_SECTIONS) {
    const items = section.items.filter(([id]) => canView(id));
    if (!items.length) continue;
    main.append(el('section', { class: 'settings-section', 'aria-label': section.title },
      el('h2', {}, section.title),
      el('div', { class: 'settings-grid' }, ...items.map(([id, description]) =>
        el('a', { class: 'settings-link', href: `#/${id}` }, navIcon(id),
          el('span', {}, el('strong', {}, VIEWS[id].title), el('span', { class: 'muted' }, description)))))));
  }
}

// Read the live value of a chrome token (resolves the pack override + theme).
function dsVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function dsSwatch(label, varName) {
  const val = dsVar(varName);
  return el('div', { class: 'ds-swatch' },
    el('span', { class: 'ds-chip', style: `background:${val || 'transparent'}` }),
    el('div', {}, el('div', { class: 'ds-name' }, label), el('div', { class: 'ds-val mono' }, val || '—')));
}
// One palette swatch for a real pack token: the resolved colour, its leaf name,
// dotted token path, and value — so the tab is a faithful reference of the pack.
function tokenSwatch({ path, value }) {
  return el('div', { class: 'ds-swatch' },
    el('span', { class: 'ds-chip', style: `background:${value}` }),
    el('div', {},
      el('div', { class: 'ds-name' }, path.split('.').pop()),
      el('div', { class: 'ds-val mono', title: path }, path),
      el('div', { class: 'ds-val mono' }, value)));
}

// Every leaf in a flattened token map that reads as a CSS colour — explicit
// $type:color, or an untyped value the browser accepts (skips dimensions, font
// names, etc.). This is the pack's ACTUAL design system, not console chrome.
function tokenColorRows(map) {
  const rows = [];
  for (const [path, entry] of Object.entries(map)) {
    if (entry.type && entry.type !== 'color') continue;
    const value = entry.resolved ?? entry.raw;
    if (typeof value !== 'string' || !value.trim()) continue;
    if (!resolveCssColor(value)) continue;
    rows.push({ path, value: value.trim() });
  }
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

// The design-system tab: a read-only reference of the active brand's tokens,
// read from the mounted pack (the same tokens the tools consume) so it matches
// the Lolly shell's design view. Falls back to the console's own chrome tokens
// only when no pack tokens are mounted. Owner/admin also gets the /start editor.
async function viewDesignSystem(main) {
  const unlocked = canAction('brand.switch');
  const brand = await loadBrandTokenMaps().catch(() => null);
  // Brand profiles (plans/29): a profile-aware pack carries several brands, one
  // active via the catalog symlink. Show which is active; owner/admin can switch
  // the whole deploy — re-theming the console, sign-in and the tools at once.
  const profiles = await api('/api/v1/brand/profiles').catch(() => null);
  // Token sets federated live from connected sources (Penpot). Surfaced read-only so
  // /design inherits from the connected design system (plans/30 §5).
  const sources = await loadSourceTokenSets().catch(() => []);
  const profileCard = brandSourcesCard(profiles, { el, api, toast, changed: async () => { await applyPackTheme(); route(); } });
  const managedRulesCard = brandRulesCard(await api('/api/v1/brand/rules').catch(() => null), { el, api, toast, changed: route });
  const editsCard = canAction('brand.edit')
    ? brandEditsCard(await api('/api/v1/brand/edits').catch(() => null), { el, api, toast, changed: async () => { await applyPackTheme(); route(); }, relTime, armConfirmButton, lollyHref, chainsHref: '#/chains', fleetHref: '#/fleet', approvalsHref: '#/approvals' })
    : null;
  const sourceCard = sources.length ? el('div', { class: 'card stack' },
    headingWithTip('h2', 'Design tokens from connected sources',
      'Token sets read live from your connected design sources, such as Penpot. They are read-only here, and the active brand still comes from the mounted pack. To keep a set as a snapshot, use Search & import on the Sources tab.'),
    ...sources.map((s) => el('div', { class: 'ds-group' },
      el('div', { class: 'list-bar' },
        el('div', { class: 'detail-h' }, s.name),
        el('span', { class: 'muted mono' }, `${s.provider} · ${s.rows.length} colour token${s.rows.length === 1 ? '' : 's'}`)),
      s.rows.length
        ? el('div', { class: 'ds-grid' }, ...s.rows.slice(0, 24).map(tokenSwatch))
        : el('p', { class: 'sub flush' }, 'No colour tokens in this set.'))) ) : null;
  const lightRows = brand ? tokenColorRows(brand.maps.light) : [];
  // Dark section shows only tokens whose value actually differs from light —
  // shared base colours aren't repeated, so it reads as "what dark changes".
  const lightByPath = new Map(lightRows.map((r) => [r.path, r.value]));
  const darkRows = brand && brand.maps.dark !== brand.maps.light
    ? tokenColorRows(brand.maps.dark).filter((r) => lightByPath.get(r.path) !== r.value)
    : [];
  const branded = lightRows.length > 0;
  const fontSans = dsVar('--font-sans') || dsVar('--font-sys');
  const fontMono = dsVar('--font-mono') || dsVar('--font-mono-sys');

  const typographyCard = el('div', { class: 'card stack' }, el('h2', {}, 'Typography'),
    el('div', { class: 'ds-type', style: `font-family:${fontSans}` }, 'The quick brown fox jumps over the lazy dog — 0123456789'),
    el('div', { class: 'ds-type mono', style: `font-family:${fontMono}` }, 'const lolly = { render: "on-device" };'),
    el('p', { class: 'sub flush' }, `Sans: ${fontSans.split(',')[0].replace(/["']/g, '')} · Mono: ${fontMono.split(',')[0].replace(/["']/g, '')}`));

  const editorCard = unlocked
    ? el('div', { class: 'card stack' },
        el('div', { class: 'list-bar' },
          headingWithTip('h2', 'Brand editor', canAction('brand.edit')
            ? 'Open the design system in Lolly and choose Edit for this instance to send colours, colour roles and the brand page address here. Anything else, such as type or logos, stays in your local Lolly copy until an operator updates the mounted source, validates it and redeploys.'
            : 'Open the design system editor in Lolly to change palette, type and tokens. Edits stay in your local Lolly copy. Sending colours here needs the right to edit this instance.'),
          el('a', { class: 'btn', href: lollyHref('/#/start'), target: '_blank', rel: 'noopener' }, 'Open in Lolly ↗')))
    : el('div', { class: 'card' },
        headingWithTip('h2', 'Brand editor', 'Editing is disabled for this managed brand. An owner can change the deployment brand.'));

  if (!branded) {
    // No pack tokens mounted (blank brand / no pack / unreadable): show the
    // console's own resolved chrome tokens, labelled honestly as chrome.
    const chrome = [
      ['Accent', '--accent'], ['On accent', '--on-accent'], ['Page', '--plane'], ['Surface', '--surface'],
      ['Ink', '--ink'], ['Muted', '--muted'], ['Grid', '--grid'],
      ['Series 1', '--series-1'], ['Series 2', '--series-2'], ['Series 3', '--series-3'],
      ['Good', '--good'], ['Warning', '--warning'], ['Serious', '--serious'], ['Critical', '--critical'],
    ];
    main.replaceChildren(
      el('h1', {}, 'Design system'),
      el('p', { class: 'sub' }, 'No design tokens are readable here, so what follows is the console’s own colour and type rather than the deployment design system. A pack that carries a tokens file fills this in.'),
      ...(editsCard ? [editsCard] : []),
      ...(profileCard ? [profileCard] : []),
      ...(managedRulesCard ? [managedRulesCard] : []),
      el('div', { class: 'card' }, el('h2', {}, 'Chrome palette'),
        el('div', { class: 'ds-grid' }, ...chrome.map(([n, v]) => dsSwatch(n, v)))),
      typographyCard,
      el('div', { class: 'card stack' }, el('h2', {}, 'Shape'),
        el('div', { class: 'ds-shape' },
          ...['--radius-sm', '--radius', '--radius-lg', '--radius-pill'].map((r) =>
            el('div', { class: 'ds-shape-box', style: `border-radius:${dsVar(r)}` }, el('span', {}, dsVar(r)))))),
      ...(sourceCard ? [sourceCard] : []),
      editorCard);
    return;
  }

  // Group tokens by family (first two path segments, e.g. color.brand) so a big
  // palette reads as a structured system instead of one flat wall of swatches.
  const groupedSwatches = (rows) => {
    const buckets = new Map();
    for (const r of rows) {
      const key = r.path.split('.').slice(0, 2).join('.') || 'other';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(r);
    }
    return [...buckets.entries()].map(([name, group]) =>
      el('details', { class: 'ds-group ds-family' },
        el('summary', {}, el('span', { class: 'ds-family-name' }, name),
          el('span', { class: 'ds-strip', 'aria-hidden': 'true' }, ...group.slice(0, 16).map((r) => el('span', { style: `background:${r.value}` }))),
          el('span', { class: 'muted' }, String(group.length))),
        el('div', { class: 'ds-grid' }, ...group.map(tokenSwatch))));
  };

  const cards = [
    el('div', { class: 'card stack' },
      el('h2', {}, brand.name ? `Palette: ${brand.name}` : 'Palette'),
      el('p', { class: 'sub' }, `${lightRows.length} colour tokens, resolved exactly as the tools read them.`),
      ...groupedSwatches(lightRows)),
  ];
  if (darkRows.length) {
    cards.push(el('div', { class: 'card stack' },
      el('h2', {}, 'Palette: dark theme'),
      el('p', { class: 'sub' }, `${darkRows.length} tokens the dark theme overrides.`),
      ...groupedSwatches(darkRows)));
  }
  cards.push(typographyCard);

  main.replaceChildren(
    headingWithTip('h1', 'Design system', unlocked
      ? 'The active brand’s design tokens, the same tokens the tools consume. Edit them in the Lolly brand editor below.'
      : 'The active brand’s design tokens, the same tokens the tools consume. This deployment’s brand is centrally managed.'),
    ...(editsCard ? [editsCard] : []),
    ...(profileCard ? [profileCard] : []),
    ...(managedRulesCard ? [managedRulesCard] : []),
    ...cards,
    ...(sourceCard ? [sourceCard] : []),
    editorCard);
}

// The Feature-flags tab: the control plane's default state + toggle visibility
// for the shell's per-user feature flags (server: /api/v1/policy/flags). Each
// row is two selects; a change PUTs and re-renders from the returned catalogue.
// ── injectables (plans/19) ────────────────────────────────────────────────────
// The governed rail that injects capability into the shell this deploy governs:
// tools, feature flags, typed catalog resources, and declarative UI chrome — all
// as DATA the shell renders, never code. Publish states facts (the kind envelope
// refuses a malformed payload here, not from a member's shell); the shell
// interprets. This panel publishes / lists / revokes; each kind has its own fields.
const INJECTABLE_FIELDS = {
  flag: [
    { name: 'flagId', label: 'Flag id', placeholder: 'a governable shell flag id' },
    { name: 'default', label: 'Default', type: 'select', options: ['on', 'off'] },
    { name: 'visibility', label: 'Toggle in member settings', type: 'select', options: ['show', 'hide'] },
  ],
  resource: [
    { name: 'resourceType', label: 'Resource type', placeholder: 'e.g. ratecard' },
    { name: 'assetId', label: 'Catalog asset id', placeholder: 'namespace/id of a served asset' },
  ],
  tool: [
    { name: 'toolId', label: 'Tool id', placeholder: 'lowercase slug' },
    { name: 'source', label: 'Source', type: 'select', options: ['catalog', 'url'] },
    { name: 'ref', label: 'URL (if source=url)', placeholder: 'https://…' },
  ],
  chrome: [
    { name: 'slot', label: 'Slot', type: 'select', options: ['banner', 'nav', 'panel'] },
    { name: 'tone', label: 'Tone', type: 'select', options: ['', 'info', 'warn', 'accent'] },
    { name: 'text', label: 'Text (plain, no markup)', placeholder: 'what the reader sees' },
    { name: 'linkLabel', label: 'Link label (optional)', placeholder: 'Learn more' },
    { name: 'linkHref', label: 'Link href (optional)', placeholder: '/status or https://…' },
  ],
};

async function viewInjectables(main) {
  const { injectables, kinds } = await api('/api/v1/injectables');

  // ── publish form: pick a kind, then its declarative fields ──
  const idInput = el('input', { placeholder: 'permanent slug id' });
  const titleInput = el('input', { placeholder: 'human title' });
  const groupsInput = el('input', { value: '*', placeholder: '* or comma-separated groups' });
  const kindSel = el('select', { 'aria-label': 'Injectable kind' },
    ...kinds.map((k) => el('option', { value: k.kind }, `${k.label}${k.shellSupport === 'needs-seam' ? ' (needs shell seam)' : ''}`)));
  const fieldHost = el('div', { class: 'formrow' });
  const pubErr = errSpan();

  const controls = {}; // name → input element for the active kind
  function renderKindFields() {
    controls.__ = null; for (const k of Object.keys(controls)) delete controls[k];
    const defs = INJECTABLE_FIELDS[kindSel.value] ?? [];
    fieldHost.replaceChildren(...defs.map((d) => {
      const input = d.type === 'select'
        ? el('select', { 'aria-label': d.label }, ...d.options.map((o) => el('option', { value: o }, o || '(none)')))
        : el('input', { placeholder: d.placeholder ?? '' });
      controls[d.name] = input;
      return field(d.label, input);
    }));
  }
  kindSel.addEventListener('change', renderKindFields);
  renderKindFields();

  // Assemble the kind-specific declarative payload from the visible controls.
  function buildPayload() {
    const v = (n) => (controls[n]?.value ?? '').trim();
    switch (kindSel.value) {
      case 'flag': return { flagId: v('flagId'), default: v('default'), visibility: v('visibility') };
      case 'resource': return { resourceType: v('resourceType'), assetId: v('assetId') };
      case 'tool': return { toolId: v('toolId'), source: v('source'), ...(v('ref') ? { ref: v('ref') } : {}) };
      case 'chrome': return {
        slot: v('slot'), ...(v('tone') ? { tone: v('tone') } : {}), text: v('text'),
        ...(v('linkLabel') && v('linkHref') ? { link: { label: v('linkLabel'), href: v('linkHref') } } : {}),
      };
      default: return {};
    }
  }

  const publishBtn = el('button', { class: 'primary', onclick: async () => {
    pubErr.textContent = '';
    publishBtn.disabled = true;
    try {
      const groups = groupsInput.value.split(',').map((g) => g.trim()).filter(Boolean);
      await api('/api/v1/injectables', { method: 'POST', body: {
        id: idInput.value.trim(), kind: kindSel.value, title: titleInput.value.trim(),
        groups, payload: buildPayload(),
      } });
      toast(`Published ${idInput.value.trim()}`);
      route(); // whole-view refresh
    } catch (e) { pubErr.textContent = e.message; publishBtn.disabled = false; }
  } }, 'Publish');

  const publishCard = el('details', { class: 'card compose-section compose-card', open: injectables.length ? null : 'true' },
    el('summary', {}, 'Publish an injectable'),
    el('div', { class: 'stack' },
      headingWithTip('h2', 'Publish an injectable', 'The control plane distributes declarative data; the shell interprets it. A malformed payload is refused here.'),
      el('div', { class: 'formrow' }, field('Id', idInput), field('Title', titleInput), field('Groups', groupsInput), field('Kind', kindSel)),
      fieldHost,
      el('p', {}, publishBtn), pubErr));

  // ── listing + revoke ──
  const row = (r) => {
    const err = errSpan();
    const revokeBtn = armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
      revokeBtn.disabled = true;
      try { await api(`/api/v1/injectables/${encodeURIComponent(r.id)}`, { method: 'DELETE' }); toast(`Revoked ${r.id}`); route(); }
      catch (e) { err.textContent = e.message; revokeBtn.disabled = false; disarm(); }
    });
    const facts = Object.entries(r.facts ?? {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
    return el('tr', {},
      el('td', {}, el('div', {}, r.title), el('div', { class: 'muted mono' }, r.id)),
      el('td', {}, r.kind),
      el('td', {}, el('span', { class: 'muted mono' }, facts)),
      el('td', {}, (r.groups ?? []).join(', ')),
      el('td', {}, el('span', { class: `status ${r.state === 'revoked' ? 'revoked' : 'live'}` }, r.state)),
      whenCell(r.updatedAt),
      el('td', {}, r.state === 'revoked' ? el('span', { class: 'muted' }, '—') : el('div', { class: 'lc-actions' }, revokeBtn), err));
  };

  const hdr = await activityHeader('Publishes, replacements and revocations per day.', [
    { key: 'a', label: 'Published', match: ['catalog.injectable.publish', 'catalog.injectable.replace'] },
    { key: 'b', label: 'Revoked', match: ['catalog.injectable.revoke'] },
  ]);
  main.append(
    headingWithTip('h1', 'App additions', 'Publish banners, resources and extra tools for selected groups. Connected apps receive changes on their next update.'),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Published'),
      injectables.length
        ? dataTable(
            ['Injectable', 'Kind', { label: 'Facts', sort: false }, 'Groups', { label: 'State', sort: false }, { label: 'Updated', sort: 'date' }, { label: '', w: '1%', sort: false }],
            injectables.map(row), { sortable: true })
        : el('p', { class: 'empty' }, 'Nothing published yet. Use the form below to inject a tool, flag, resource or banner.')),
    publishCard,
  );
}

// Group rules (lolly plan 324 M2) set the same two settings for members of a
// named group, over the setting for everyone: one team can pilot a feature.
// When a person's groups disagree, Off wins over On and Hidden over Shown
// (server: policy/feature-flags.ts). A configured flag service (featureFlags.ofrep)
// decides the default of the flags it lists; these settings are its fallback.
async function viewFeatureFlags(main) {
  const [catalogue, knownGroups] = await Promise.all([
    api('/api/v1/policy/flags'),
    // Suggestions only: the groups list needs grant.edit, which a delegated
    // brand group may not hold, and any group name can be typed instead.
    api('/api/v1/groups').then((r) => (r.groups ?? []).map((g) => g.name)).catch(() => []),
  ]);
  const list = el('div', { class: 'stack' });
  const serviceHost = el('div');
  const openRules = new Set(); // flag ids whose group rules stay open across re-renders
  const opt = (value, label, on) => el('option', { value, selected: on ? 'selected' : null }, label);

  function serviceCard(svc) {
    if (!svc) return null;
    const failing = !!svc.lastError && (!svc.lastSuccessAt || svc.lastError.at > svc.lastSuccessAt);
    const state = failing ? ['revoked', 'Not answering'] : svc.lastSuccessAt ? ['live', 'Answering'] : ['', 'Not asked yet'];
    return el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        headingWithTip('h2', 'Flag service',
          `${svc.origin} decides the default of ${svc.flags.length === 1 ? 'one flag' : `${svc.flags.length} flags`} through OpenFeature (OFREP). Whenever it does not answer, those flags follow the settings on this page. The toggle setting is always this page's.`),
        el('span', { class: `status ${state[0]}`.trim(), role: 'status' }, state[1])),
      el('dl', { class: 'verify-facts' },
        el('dt', {}, 'Requests'), el('dd', {}, fmt(svc.requests)),
        el('dt', {}, 'Fell back'), el('dd', {}, fmt(svc.errors)),
        el('dt', {}, 'Last answer'), el('dd', {}, when(svc.lastSuccessAt)),
        el('dt', {}, 'Last fallback'), el('dd', {}, svc.lastError ? `${when(svc.lastError.at)} (${svc.lastError.flag}: ${svc.lastError.reason.replace(/_/g, ' ')})` : 'None')));
  }

  function row(f) {
    const effectiveOn = f.default != null ? f.default === 'on' : f.builtinDefault;
    const hidden = f.visibility === 'hide';
    const serviceAi = f.id === 'ai';
    const rules = (f.groups ?? []).map((r) => ({ ...r }));
    const status = el('span', { class: 'muted', role: 'status', style: 'margin-left:auto;font-size:.85rem' });

    const defSel = el('select', { 'aria-label': `Default state for ${f.label}` },
      opt('inherit', `Inherit (${f.builtinDefault ? 'On' : 'Off'})`, f.default == null),
      opt('on', 'On', f.default === 'on'),
      opt('off', 'Off', f.default === 'off'));
    const visSel = el('select', { 'aria-label': `Toggle visibility for ${f.label}` },
      opt('show', 'Shown in profile', !hidden),
      opt('hide', 'Hidden', hidden));

    // One PUT carries the whole record, so the instance settings and the
    // group rules can never be saved half and half.
    async function save(nextRules = rules, focusAfter = null) {
      status.className = 'muted';
      status.textContent = 'Saving…';
      try {
        const body = { default: defSel.value === 'inherit' ? null : defSel.value, visibility: visSel.value };
        if (f.groupRules) body.groups = nextRules.map((r) => ({ group: r.group, default: r.default ?? null, visibility: r.visibility ?? null }));
        const res = await api(`/api/v1/policy/flags/${encodeURIComponent(f.id)}`, { method: 'PUT', body });
        toast(`Saved ${f.label}`);
        render(res.flags, res.flagService, focusAfter ? { flag: f.id, target: focusAfter } : null);
        return true;
      } catch (e) {
        status.className = 'form-err';
        status.textContent = e.status === 403 ? 'Not allowed' : `Error: ${e.message}`;
        return false;
      }
    }
    defSel.addEventListener('change', () => save());
    visSel.addEventListener('change', () => save());

    const control = (label, sel) => el('label', { class: 'stack', style: 'gap:4px;flex:0 1 13rem' },
      el('span', { class: 'muted', style: 'font-size:.8rem' }, label), sel);
    const everyone = rules.length ? 'Members with no group rule who haven’t chosen get' : 'Members who haven’t chosen get';
    const outcome = serviceAi
      ? (effectiveOn ? 'On is requested. The instance approval ceiling and capability list still apply. There is no personal override.' : 'Managed AI is disabled. There is no personal override.')
      : `${everyone} ${effectiveOn ? 'On' : 'Off'}${hidden ? ' and see no toggle.' : ' and can change this in their profile.'}`;

    return el('div', { class: 'card stack flag-card', 'data-flag': f.id },
      el('div', { class: 'flag-row' },
        el('div', { class: 'flag-name' }, headingWithTip('h2', f.label, [f.info, outcome].filter(Boolean)),
          f.flagService ? el('span', { class: 'chip' }, 'Flag service decides') : null, status),
        control(serviceAi ? 'Service switch' : 'Default state', defSel), serviceAi ? null : control('User toggle', visSel)),
      f.groupRules ? groupRules(f, rules, save) : null);
  }

  function groupRules(f, rules, save) {
    const ruleRow = (r, i) => {
      const def = el('select', { 'aria-label': `Default state for ${r.group}` },
        opt('inherit', 'Same as everyone', r.default == null), opt('on', 'On', r.default === 'on'), opt('off', 'Off', r.default === 'off'));
      const vis = el('select', { 'aria-label': `Toggle visibility for ${r.group}` },
        opt('inherit', 'Same as everyone', r.visibility == null), opt('show', 'Shown', r.visibility === 'show'), opt('hide', 'Hidden', r.visibility === 'hide'));
      const change = () => {
        const next = rules.map((x, j) => (j === i ? { group: x.group, default: def.value === 'inherit' ? null : def.value, visibility: vis.value === 'inherit' ? null : vis.value } : x));
        save(next);
      };
      def.addEventListener('change', change);
      vis.addEventListener('change', change);
      const remove = el('button', { type: 'button', class: 'danger', 'aria-label': `Remove the rule for ${r.group}`,
        onclick: () => save(rules.filter((_, j) => j !== i), 'summary') }, 'Remove');
      return el('tr', {},
        el('td', {}, el('span', { class: 'mono' }, r.group)),
        el('td', {}, def), el('td', {}, vis),
        el('td', {}, el('div', { class: 'lc-actions' }, remove)));
    };

    const taken = new Set(rules.map((r) => r.group));
    const groupBox = searchSelect(knownGroups.filter((g) => !taken.has(g)).map((g) => ({ value: g, label: g })),
      { placeholder: 'Group name', onchange: () => {} });
    const addDef = el('select', {}, opt('on', 'On', true), opt('off', 'Off', false), opt('inherit', 'Same as everyone', false));
    const addVis = el('select', {}, opt('inherit', 'Same as everyone', true), opt('show', 'Shown', false), opt('hide', 'Hidden', false));
    const addErr = errSpan();
    const form = el('form', { class: 'formrow', novalidate: 'true' },
      field('Group', groupBox.node), field('Default state', addDef), field('User toggle', addVis),
      el('div', { class: 'flag-groups-add' }, el('button', { type: 'submit' }, 'Add group rule')));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      addErr.textContent = '';
      groupBox.input.removeAttribute('aria-invalid');
      const group = groupBox.input.value.trim();
      const problem = !group ? 'Enter a group name.'
        : taken.has(group) ? `${group} already has a rule. Change it in the table.`
          : addDef.value === 'inherit' && addVis.value === 'inherit' ? 'Choose a default state or a toggle setting for this group.' : '';
      if (problem) {
        addErr.textContent = problem;
        groupBox.input.setAttribute('aria-invalid', 'true');
        groupBox.input.focus();
        return;
      }
      const ok = await save([...rules, { group, default: addDef.value === 'inherit' ? null : addDef.value, visibility: addVis.value === 'inherit' ? null : addVis.value }], 'input');
      if (!ok) addErr.textContent = 'The rule was not saved.';
    });

    const details = el('details', { class: 'compose-section flag-groups', open: rules.length || openRules.has(f.id) ? 'true' : null },
      el('summary', {}, el('h3', { class: 'section-h' }, 'Group rules'), rules.length ? el('span', { class: 'chip' }, String(rules.length)) : null),
      rules.length
        ? dataTable(['Group', 'Default state', 'User toggle', { label: '', w: '1%', sort: false }], rules.map(ruleRow),
          { sortable: false, filter: false, paginate: false, csv: false })
        : el('p', { class: 'empty' }, 'No group rules yet. Every member follows the default state and user toggle for everyone.'),
      form, addErr);
    details.addEventListener('toggle', () => { if (details.open) openRules.add(f.id); else openRules.delete(f.id); });
    return details;
  }

  function render(next, svc, focus = null) {
    serviceHost.replaceChildren(...[serviceCard(svc)].filter(Boolean));
    list.replaceChildren(...next.map(row));
    if (!focus) return;
    const card = [...list.children].find((c) => c.dataset.flag === focus.flag);
    const target = focus.target === 'input' ? card?.querySelector('.flag-groups form input') : card?.querySelector('.flag-groups > summary');
    target?.focus();
  }

  const hdr = await activityHeader('Flag governance edits per day.', [
    { key: 'a', label: 'Edits', match: ['policy.flag.edit'] },
  ]);
  main.replaceChildren(
    headingWithTip('h1', 'Feature flags', [
      'Set each feature’s default and whether people see its toggle. A hidden toggle keeps its default. Changes reach connected apps on their next poll.',
      'A group rule wins over the setting for everyone. When a member’s groups disagree, Off wins over On and Hidden wins over Shown.',
    ]),
    ...(hdr ? [hdr] : []),
    serviceHost,
    list);
  render(catalogue.flags, catalogue.flagService);
}

// Numeric dotted-version compare for the fleet floor — same semantics as the
// server's inbox targeting (inbox/target.ts compareVersions).
function vcmp(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

async function viewFleet(main) {
  const [{ clients, engineVersion, minEngine }, { installs }, { pending }, { pack }] = await Promise.all([
    api('/api/v1/fleet'), api('/api/v1/fleet/installs'),
    api('/api/v1/auth/device/pending').catch(() => ({ pending: [] })),
    api('/api/v1/instance-pack').catch(() => ({ pack: null })),
  ]);
  const belowFloor = (engine) => Boolean(minEngine && engine && vcmp(engine, minEngine) < 0);
  const totalReq = clients.reduce((a, c) => a + c.count, 0);
  const shells = new Set(clients.map((c) => c.info.shell)).size;
  const engines = new Set(clients.map((c) => c.info.engine).filter(Boolean)).size;
  const lastSeen = clients.map((c) => c.lastSeenAt).filter(Boolean).sort().at(-1);
  const hdr = await activityHeader('Sign-ins and guest sessions per day.', [
    { key: 'a', label: 'Sign-ins', match: ['auth.login'] },
    { key: 'b', label: 'Guest sessions', match: ['guest.admit'] },
  ]);
  main.append(
    headingWithTip('h1', 'Connected apps', 'Which Lolly versions are talking to this deployment. Publish checks and upgrade nudges start here.'),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'grid tiles' },
      tile('Client versions seen', fmt(clients.length)),
      tile('Distinct shells', fmt(shells)),
      tile('Engine versions', fmt(engines)),
      // What THIS deploy serves (the vendored pin): the fixed point the field
      // histogram drifts against, visible without leaving the page.
      tile('Engine served here', engineVersion || '—'),
      ...(minEngine ? [tile('Minimum engine', minEngine)] : []),
      tile('Requests seen', fmt(totalReq)),
      tile('Last seen', clients.length ? when(lastSeen) : '—'),
    ),
    connectCard(),
    ...nudgeCard(),
    ...deviceCodesCard(),
    el('div', { class: 'card' },
      el('h2', {}, 'Requests by client version'),
      hbarChart(fleetChartRows(clients), { colorOf: shellColorOf, empty: 'No shells have connected yet.' })),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Connected clients'),
      dataTable(
        ['Shell', 'Engine', 'Platform', { label: 'Requests', num: true }, { label: 'Last seen', sort: 'date' }],
        clients.map((c) => el('tr', {},
          el('td', {}, el('span', { class: 'chip-side' },
            el('span', { class: 'chip' }, c.info.shell),
            c.info.shellVersion ? el('span', { class: 'sec' }, `v${c.info.shellVersion}`) : null)),
          el('td', {}, c.info.engine ?? '—', belowFloor(c.info.engine) ? el('span', { class: 'chip', style: 'margin-left:6px' }, 'below floor') : null),
          el('td', {}, c.info.platform ?? '—'),
          numCell(c.count),
          whenCell(c.lastSeenAt))), { sortable: true, filter: true })),
    // The install registry (plans/34 wave 3): devices that spoke `install/<id>`
    // while signed in. Everything here is bookkeeping under the enrollment
    // covenant — rename and forget touch the row, never the device, and a
    // forgotten install re-registers on its next signed-in use.
    el('div', { class: 'card stack' },
      headingWithTip('h2', 'Installs',
        'Devices registered while signed in. A row refreshes when the person uses the instance. A forgotten device registers again on its next signed-in use.'),
      installs.length
        ? dataTable(
            ['Name', 'Shell', 'Engine', 'Platform', 'Last used by', { label: 'Last seen', sort: 'date' }, ''],
            installs.map((i) => installRow(i)), { sortable: true, filter: true })
        : el('p', { class: 'empty' }, 'No device has registered yet. A device registers itself the first time someone uses this deployment while signed in.')),
  );

  function installRow(i) {
    const err = errSpan();
    const nameInput = el('input', { value: i.name ?? '', placeholder: 'unnamed', 'aria-label': `Name for install ${i.installId}` });
    const saveBtn = el('button', { onclick: async () => {
      err.textContent = '';
      saveBtn.disabled = true;
      try {
        await api(`/api/v1/fleet/installs/${encodeURIComponent(i.installId)}`, { method: 'PATCH', body: { name: nameInput.value.trim() || null } });
        toast('Install named');
        route();
      } catch (e) { err.textContent = e.message; saveBtn.disabled = false; }
    } }, 'Save');
    const forgetBtn = armConfirmButton({ class: 'danger' }, 'Forget', 'Really forget?', async (disarm) => {
      forgetBtn.disabled = true;
      try { await api(`/api/v1/fleet/installs/${encodeURIComponent(i.installId)}`, { method: 'DELETE' }); toast(`Forgot ${i.installId}`); route(); }
      catch (e) { err.textContent = e.message; forgetBtn.disabled = false; disarm(); }
    });
    return el('tr', {},
      el('td', {}, el('div', { class: 'lc-actions' }, nameInput, saveBtn), el('div', { class: 'muted mono' }, i.installId)),
      el('td', {}, el('span', { class: 'chip-side' },
        el('span', { class: 'chip' }, i.info.shell),
        i.info.shellVersion ? el('span', { class: 'sec' }, `v${i.info.shellVersion}`) : null)),
      el('td', {}, i.info.engine ?? '—', belowFloor(i.info.engine) ? el('span', { class: 'chip', style: 'margin-left:6px' }, 'below floor') : null),
      el('td', {}, i.info.platform ?? '—'),
      el('td', {}, i.userName ?? '—'),
      whenCell(i.lastSeenAt),
      el('td', {}, el('div', { class: 'lc-actions' }, forgetBtn), err));
  }

  // Connect apps (plans/34 wave 2): the three routes into this instance in
  // friction order, and the hosted `.lolly` pack. The pack is CUT by the OSS
  // builder (the tool that owns the signed format) and only HOSTED here —
  // upload verifies it points at this deployment before anything is stored.
  function connectCard() {
    const origin = location.origin;
    const err = errSpan();
    const manifestRow = el('div', { class: 'lc-actions' },
      el('span', { class: 'mono muted' }, `${origin}/api/v1/instance`),
      copyButton(() => `${origin}/api/v1/instance`, 'Copy'));
    const fileInput = el('input', { type: 'file', accept: '.lolly', 'aria-label': 'Instance pack file' });
    const uploadBtn = el('button', { onclick: async () => {
      const file = fileInput.files?.[0];
      if (!file) { err.textContent = 'Pick a .lolly file first.'; return; }
      err.textContent = '';
      uploadBtn.disabled = true;
      try {
        const res = await fetch('/api/v1/instance-pack', { method: 'PUT', body: file });
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? `upload refused (${res.status})`);
        toast('Instance pack hosted');
        route();
      } catch (e) { err.textContent = e.message; uploadBtn.disabled = false; }
    } }, pack ? 'Replace pack' : 'Host pack');
    const removeBtn = pack ? armConfirmButton({ class: 'danger' }, 'Stop offering download', 'Stop this download?', async (disarm) => {
      removeBtn.disabled = true;
      try { await api('/api/v1/instance-pack', { method: 'DELETE' }); toast('Connect download stopped; mounted catalogue retained'); route(); }
      catch (e) { err.textContent = e.message; removeBtn.disabled = false; disarm(); }
    }) : null;
    return el('div', { class: 'card stack' },
      headingWithTip('h2', 'Connect apps', [
        'A Lolly app connects by importing the signed instance pack (zero typing), or by entering this deployment’s URL on the first-run instance sheet. The manifest below is what a fresh app reads first.',
        'Stopping this download persists across restart. The mounted catalogue, saved work and previously downloaded copies remain.',
      ]),
      manifestRow,
      pack
        ? el('p', {},
            el('span', { class: pack.signed ? 'status live' : 'status revoked' }, pack.signed ? 'signed' : 'not signed'),
            ' ', pack.name ?? 'pack', pack.version ? ` v${pack.version}` : '', ` · ${fmt(Math.round(pack.size / 1024))} KB · `,
            el('a', { href: '/connect/pack.lolly' }, 'download'), ' · ',
            el('span', { class: 'mono muted' }, `${origin}/connect/pack.lolly`), ' ',
            copyButton(() => `${origin}/connect/pack.lolly`, 'Copy'))
        : el('p', { class: 'muted' },
            'No connection pack is hosted yet. A pack lets a Lolly app connect to this deployment without anyone typing a URL. Build one with the Lolly pack builder, pointing it at this deployment, then upload it below. Only an owner can host a pack, and the exact command is in Docs under Operations.'),
      el('div', { class: 'lc-actions' }, fileInput, uploadBtn, removeBtn),
      err);
  }

  // Pending device sign-in codes (plans/34 wave 4) — the refuse-a-surprise
  // surface. An admin can DENY a code they don't recognise; approval is
  // deliberately absent here, because approving binds the approver's own
  // identity and lives only on /activate with the code typed by its person.
  function deviceCodesCard() {
    if (!pending.length) return [];
    const row = (p) => {
      const err = errSpan();
      const denyBtn = armConfirmButton({ class: 'danger' }, 'Deny', 'Really deny?', async (disarm) => {
        denyBtn.disabled = true;
        try { await api('/api/v1/auth/device/deny', { method: 'POST', body: { userCode: p.userCode } }); toast(`Denied ${p.userCode}`); route(); }
        catch (e) { err.textContent = e.message; denyBtn.disabled = false; disarm(); }
      });
      return el('tr', {},
        el('td', {}, el('span', { class: 'mono' }, p.userCode)),
        el('td', {}, el('span', { class: 'muted mono' }, p.clientTag ?? '—')),
        whenCell(p.createdAt),
        el('td', {}, el('div', { class: 'lc-actions' }, denyBtn), err));
    };
    return [el('div', { class: 'card stack' },
      headingWithTip('h2', 'Pending device sign-ins',
        'Codes waiting for a person to confirm at /activate. Deny anything you don’t recognise. Only the person signing in can approve, on the activate page.'),
      dataTable(['Code', 'Client', { label: 'Requested', sort: 'date' }, ''], pending.map(row), {})),
    ];
  }

  // The version-floor nudge (plans/34 wave 5): a statement plus an offer, never
  // a gate. The button sends an ordinary targeted message through the ordinary
  // message path (message.send, audited) — the shells render it as the same
  // inbox banner any announcement uses. Nothing is blocked or force-upgraded.
  function nudgeCard() {
    if (!minEngine) return [];
    const below = clients.filter((c) => belowFloor(c.info.engine));
    if (!below.length) return [];
    const belowInstalls = installs.filter((i) => belowFloor(i.info.engine)).length;
    const highestBelow = below.map((c) => c.info.engine).sort(vcmp).at(-1);
    const err = errSpan();
    const titleInput = el('input', { value: `Please update Lolly (engine ${minEngine}+)` });
    const bodyInput = el('textarea', { rows: '3' }, `This deployment asks for engine ${minEngine} or newer. Update from wherever you installed Lolly.`);
    const sendBtn = el('button', { class: 'primary', onclick: async () => {
      err.textContent = '';
      sendBtn.disabled = true;
      try {
        await api('/api/v1/messages', { method: 'POST', body: {
          kind: 'upgrade', severity: 'action',
          audience: { maxEngine: highestBelow },
          title: titleInput.value.trim(), body: bodyInput.value.trim(),
        } });
        toast('Upgrade nudge sent');
        route();
      } catch (e) { err.textContent = e.message; sendBtn.disabled = false; }
    } }, 'Send the nudge');
    return [el('div', { class: 'card stack' },
      el('h2', {}, 'Running an older engine'),
      el('p', { class: 'muted', style: 'margin-top:-4px' },
        `${below.length} client ${below.length === 1 ? 'bucket' : 'buckets'} (${belowInstalls} registered ${belowInstalls === 1 ? 'install' : 'installs'}) run engines below ${minEngine}. The nudge targets engines up to ${highestBelow} — an inbox banner, not a gate.`),
      el('div', { class: 'formrow' }, field('Title', titleInput), field('Body', bodyInput)),
      el('p', {}, sendBtn), err)];
  }
}

// A room's member as name + role, the same chip-side pattern the Fleet table
// uses for "shell + version" — the role is the small set of two values (chip),
// the name is the identifying text beside it (sec). Hover shows when they
// joined; nothing here is a table column of its own (the room roster can run
// to WRITER_CAP + observers, and a per-member row would defeat "one row per
// room").
function memberChip(m) {
  return el('span', { class: 'chip-side', title: `joined ${when(new Date(m.joinedAt).toISOString())}` },
    el('span', { class: 'chip' }, m.role),
    el('span', { class: 'sec' }, m.name));
}

async function viewRooms(main) {
  await renderRooms(main);
}

async function renderRooms(main) {
  const { rooms } = await api('/api/v1/collab/rooms');

  const hdr = await activityHeader('Room joins, invites and write-backs per day.', [
    { key: 'a', label: 'Joins', match: ['collab.join'] },
    { key: 'b', label: 'Invites', match: ['collab.invite'] },
    { key: 'c', label: 'Write-backs', match: ['collab.quiesce'] },
  ]);
  main.replaceChildren(
    headingWithTip('h1', 'Live rooms', 'Who is collaborating right now, and whether they can write. This view receives display names and counts only.'),
    ...(hdr ? [hdr] : []),
    el('p', {}, el('button', { onclick: () => renderRooms(main) }, 'Refresh')),
    el('div', { class: 'card stack' },
      rooms.length
        ? dataTable(
            ['Session', 'Tool', 'Members', { label: 'Edits', num: true }, { label: 'Started', sort: 'date' }],
            rooms.map((r) => el('tr', {},
              el('td', r.sessionLabel ? { title: r.sessionId } : { class: 'mono', title: r.sessionId }, r.sessionLabel || r.sessionId),
              el('td', {}, el('span', { class: 'chip' }, r.toolId)),
              el('td', {}, el('span', { class: 'chips' }, ...r.members.map(memberChip))),
              numCell(r.opsApplied),
              whenCell(new Date(r.startedAt).toISOString()))))
        : el('p', { class: 'empty' }, 'No one is collaborating live right now. A room appears here the moment a second person joins a shared session.')));
}

function linkRow(l) {
  const err = errSpan();
  // Revoking kills live guest sessions immediately — two-click arm/confirm like
  // every other destructive row action (was a single-click revoke).
  const revokeBtn = l.status === 'live'
    ? armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
        err.textContent = '';
        revokeBtn.disabled = true;
        try { await api(`/api/v1/links/${l.id}/revoke`, { method: 'POST' }); toast('Link revoked'); route(); }
        catch (e) { err.textContent = e.message; revokeBtn.disabled = false; disarm(); }
      })
    : null;
  // The full signed URL travels with every link now — show it (mono, truncated,
  // full value on hover) with a one-click copy that shares the Contractors copy.
  const copy = copyButton(() => l.url, 'Copy');
  return el('tr', {},
    el('td', {}, el('span', { class: 'chip' }, l.kind)),
    el('td', {}, l.target.toolId ?? l.target.assetId ?? (l.target.collectionId ? `collection: ${l.target.collectionId}` : null) ?? l.target.sessionId ?? '—', l.protected ? [' ', el('span', { class: 'chip', title: 'Opening this link needs a password' }, 'password')] : null),
    el('td', { class: 'mono url-cell', title: l.url }, l.url),
    el('td', {}, el('span', { class: `status ${l.status}` }, l.status)),
    whenCell(l.expiresAt),
    el('td', { class: 'mono', title: l.id }, l.id),
    el('td', {}, el('div', { class: 'lc-actions' }, copy, revokeBtn), err));
}

async function viewLinks(main) {
  const { links } = await api('/api/v1/links?all=1');
  const hdr = await activityHeader('Minted and revoked per day, across every link kind.', [
    { key: 'a', label: 'Minted', match: ['link.create'] },
    { key: 'b', label: 'Revoked', match: ['link.revoke'] },
  ]);
  main.replaceChildren(
    headingWithTip('h1', 'Share links', 'Every share, embed, download and guest link from this deployment. Revoking a link ends it at once, with any live guest session.'),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Minted links'),
      links.length
        ? dataTable(['Kind', 'Target', { label: 'URL', w: '240px', sort: false }, 'Status', { label: 'Expires', sort: 'date' }, { label: 'Id', w: '150px', sort: false }, { label: 'Actions', w: '1%', sort: false }], links.map(linkRow), { sortable: true, filter: true })
        : el('p', { class: 'empty' }, 'No links yet. Links minted from the shells and the API will appear here.')),
  );
}

// ── placements: one public address per piece ────────────────────────────────
const PLACEMENT_WORD = { live: 'Live', ended: 'Ended', withdrawn: 'Withdrawn' };

async function viewPlacements(main) {
  const [{ placements }, index] = await Promise.all([api('/api/v1/placements'), loadCatalogAssetIndex()]);
  const pictures = (index.assets ?? []).filter((a) => catalogPreviewUrl(a) && (a.formats ?? []).some((f) => CATALOG_IMG_FORMATS.has(String(f?.format ?? '').toLowerCase().split('@')[0])));
  const nameOf = new Map((index.assets ?? []).map((a) => [a.id, a.name ?? a.id]));
  const host = el('div', {});
  const open = (p) => openPlacement(host, p, pictures, nameOf);
  const row = (p) => el('li', { class: 'placement-row', 'data-text': `${p.name} ${nameOf.get(p.assetId) ?? p.assetId} ${p.sites.map((s) => s.host).join(' ')}`.toLowerCase() },
    // `preview` keeps the console's own pictures out of the totals.
    el('img', { class: 'placement-thumb', src: `/p/${p.id}?preview=${p.revision}`, alt: '', loading: 'lazy' }),
    el('div', { class: 'placement-text' }, el('strong', {}, p.name),
      el('span', { class: 'sec' }, el('span', { class: `status ${p.state === 'live' ? 'live' : 'expired'}` }, PLACEMENT_WORD[p.state]),
        p.loads ? el('span', {}, `${fmt(p.loads)} load${p.loads === 1 ? '' : 's'}`) : null,
        p.sites.length ? el('span', {}, p.sites.length === 1 ? p.sites[0].host : `${p.sites.length} sites`) : null,
        p.endsAt && p.state === 'live' ? el('span', {}, `Ends ${new Date(p.endsAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}`) : null)),
    el('div', { class: 'lc-actions' }, copyButton(() => p.embed, 'Copy embed'),
      el('button', { 'aria-label': `Edit ${p.name}`, onclick: () => open(p) }, 'Edit')));
  const list = el('ul', { class: 'placement-list' }, ...placements.map(row));
  const find = placements.length > 10 ? el('input', { type: 'search', placeholder: 'Find a placement', 'aria-label': 'Find a placement', oninput: () => {
    for (const item of list.children) item.hidden = !item.dataset.text.includes(find.value.trim().toLowerCase());
  } }) : null;
  main.replaceChildren(
    headingWithTip('h1', 'Placements', 'A public address that always shows the current approved version of a piece. Changes show within a minute.'),
    el('div', { class: 'placement-bar' }, el('button', { class: 'primary', onclick: () => open(null) }, 'New placement'), find),
    placements.length ? list : el('p', { class: 'empty' }, 'No placements yet.'),
    host);
}

function openPlacement(host, p, pictures, nameOf) {
  const opener = document.activeElement;
  const err = errSpan();
  const label = (id) => `${nameOf.get(id) ?? id} (${id})`;
  const options = pictures.map((a) => ({ value: a.id, label: label(a.id) }));
  const known = new Set(options.map((o) => o.value));
  for (const id of [p?.assetId, p?.replacementAssetId]) if (id && !known.has(id)) { known.add(id); options.push({ value: id, label: label(id) }); }
  let assetId = p?.assetId ?? '', replacement = p?.replacementAssetId ?? '';
  const preview = el('img', { class: 'placement-preview', alt: '' });
  const show = () => {
    const url = catalogPreviewUrl(pictures.find((a) => a.id === assetId));
    preview.hidden = !url;
    if (url) preview.src = url;
  };
  const piece = searchSelect(options, { placeholder: 'Find a piece', value: assetId, strict: true, onchange: (v) => { assetId = v; show(); } });
  const fallback = searchSelect(options, { placeholder: 'A plain notice', value: replacement, strict: true, onchange: (v) => { replacement = v; } });
  const name = el('input', { value: p?.name ?? '', maxlength: '120' });
  const alt = el('textarea', { rows: '2', maxlength: '1000' });
  alt.value = p?.alt ?? '';
  const ends = el('input', { type: 'date', value: localDateValue(p?.endsAt) });
  show();

  const dialog = el('dialog', { class: 'detail-sheet placement-sheet', 'aria-label': p ? p.name : 'New placement' });
  const close = () => {
    window.removeEventListener('hashchange', close);
    if (dialog.open) dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
  };
  const send = async (button, body, said) => {
    err.textContent = '';
    button.disabled = true;
    try {
      await api(p ? `/api/v1/placements/${p.id}` : '/api/v1/placements', { method: p ? 'PATCH' : 'POST', body: { ...body, ...(p ? { revision: p.revision } : {}) } });
      close(); toast(said); route();
    } catch (e) { err.textContent = e.message; button.disabled = false; }
  };
  const saveBtn = el('button', { class: 'primary', type: 'button', onclick: () => {
    // Text that names no piece is not a choice; an emptied box is.
    if (piece.input.value.trim() !== (assetId ? label(assetId) : '')) { err.textContent = 'Choose a piece from the list.'; piece.input.focus(); return; }
    if (fallback.input.value.trim() !== (replacement ? label(replacement) : '')) { err.textContent = 'Choose a replacement from the list.'; fallback.input.focus(); return; }
    if (!name.value.trim() || !assetId) { err.textContent = 'Give the placement a name and a piece.'; (name.value.trim() ? piece.input : name).focus(); return; }
    const endsAt = ends.value === localDateValue(p?.endsAt) ? p?.endsAt ?? null : dayBound(ends.value, 'end');
    void send(saveBtn, { name: name.value.trim(), assetId, alt: alt.value.trim(), endsAt, replacementAssetId: replacement || null }, 'Placement saved');
  } }, 'Save');
  const stateBtn = !p ? null : p.state === 'withdrawn'
    ? el('button', { type: 'button', onclick: () => send(stateBtn, { withdrawn: false }, 'Placement restored') }, 'Restore')
    : armConfirmButton({ type: 'button' }, 'Withdraw', 'Really withdraw?', () => send(stateBtn, { withdrawn: true }, 'Placement withdrawn'));
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  dialog.append(
    el('div', { class: 'account-header' }, el('div', { class: 'account-title' }, el('h2', { class: 'flush' }, p ? p.name : 'New placement')),
      el('button', { type: 'button', onclick: close }, 'Close')),
    el('div', { class: 'account-content' }, el('div', { class: 'stack' },
      preview,
      field('Name', name), field('Piece', piece.node),
      field('Alt text', alt, 'What the picture shows, for people who cannot see it. Leave this empty for decoration.'),
      field('Ends', ends),
      field('After that, show', fallback.node),
      p ? el('div', { class: 'lc-actions' }, copyButton(() => p.url, 'Copy address')) : null,
      p?.sites.length ? el('div', {}, el('h3', {}, 'Used on'),
        el('dl', { class: 'placement-sites' }, ...p.sites.flatMap((s) => [el('dt', {}, s.host), el('dd', {}, fmt(s.loads))]))) : null)),
    el('div', { class: 'account-footer' }, stateBtn ?? el('span', {}), el('div', { class: 'account-footer-actions' }, err, saveBtn)));
  host.replaceChildren(dialog);
  window.addEventListener('hashchange', close);
  dialog.showModal();
  (p ? piece.input : name).focus();
}

// ── catalog lifecycle ───────────────────────────────────────────────────────
/** Reuses the shared .status dot styling: live green, revoked red; scheduled
 *  shares the amber 'expired' dot (both mean "not currently visible, for a
 *  date reason") — the word always disambiguates which one it is. */
function catalogStateChip(state) {
  const cls = state === 'live' ? 'live' : state === 'revoked' ? 'revoked' : 'expired';
  return el('span', { class: `status ${cls}` }, state);
}

// Image-ish formats we can paint straight into an <img>; everything else
// (tokens/json, fonts, octet-stream) falls back to the neutral placeholder.
const CATALOG_IMG_FORMATS = new Set(['svg', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'avif']);
// A served /catalog path stays as-is; a bare relative ref is rooted under
// /catalog/ (mirrors pickLogoFromIndex). Air-gap: only ever the instance's own
// gated /catalog/… paths, never a remote/upstream URL.
const catalogUrl = (u) => (typeof u === 'string' && u ? (u.startsWith('/') ? u : `/catalog/${u}`) : null);

/** Best-effort in-instance preview URL for an asset index entry (or the inspect
 *  detail — same shape): a provider thumbnail path, an entry-named preview, else
 *  the first image/svg format's own gated path. null → nothing paintable. */
function catalogPreviewUrl(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const thumb = catalogUrl(entry.thumbnail) ?? catalogUrl(entry.preview);
  if (thumb) return thumb;
  // format may carry a density suffix (e.g. 'png@2x') — match on the base token.
  const baseFmt = (f) => String(f.format ?? '').toLowerCase().split('@')[0];
  const fmts = Array.isArray(entry.formats) ? entry.formats : [];
  const img = fmts.find((f) => f && CATALOG_IMG_FORMATS.has(baseFmt(f)) && f.url);
  return img ? catalogUrl(img.url) : null;
}

/** A square asset preview: a lazy <img> from the asset's own gated path when one
 *  exists, degrading to a neutral placeholder tile on none/onerror (air-gapped —
 *  no remote fetch). `onOpen` makes the tile a keyboard-reachable inspect trigger. */
function catalogThumb(entry, size, onOpen) {
  // A served entry lists format objects; the submissions view lists bare names.
  const first = entry?.formats?.[0];
  const label = (typeof first === 'string' ? first : first?.format) ?? entry?.contentType ?? '';
  const ph = () => el('span', { class: 'cat-thumb-ph', 'aria-hidden': 'true' },
    el('span', { class: 'cat-thumb-ext' }, (String(label).split('/').pop().split(/[@+;]/)[0] || '').slice(0, 4) || null));
  const box = el(onOpen ? 'button' : 'div', {
    class: `cat-thumb${onOpen ? ' cat-thumb--btn' : ''}`,
    style: `--cat-thumb:${size}px`,
    ...(onOpen ? { type: 'button', 'aria-label': `Inspect ${entry?.id ?? 'asset'}`, onclick: onOpen } : {}),
  });
  const url = catalogPreviewUrl(entry);
  if (!url) { box.append(ph()); return box; }
  const img = el('img', { class: 'cat-thumb-img', src: url, alt: '', loading: 'lazy', decoding: 'async' });
  img.addEventListener('error', () => { img.remove(); box.append(ph()); });
  box.append(img);
  return box;
}

/** The dates / Revoke lifecycle controls for one asset, shared by the
 *  catalog row and the inspect panel so the two surfaces can never drift — both
 *  PUT the same endpoint and re-render the whole view (route()) on success.
 *  Dates are whole days in the admin's own time zone (lifecycle-dates.js): an end
 *  date closes at the end of that day, not at the start of it in UTC. The inspect
 *  panel also offers a start date (`withStart`); the table row keeps one input.
 *  Returns { node, err } for the caller to place. */
function lifecycleControls(entry, { withStart = false } = {}) {
  if (!canAction('catalog.expire')) return { node: null, err: null };
  const err = errSpan();
  const fromInput = withStart ? el('input', { type: 'date', 'aria-label': `Start date for ${entry.id}`, value: localDateValue(entry.validFrom) }) : null;
  const dateInput = el('input', { type: 'date', 'aria-label': `End date for ${entry.id}`, value: localDateValue(entry.validUntil) });
  const setBtn = el('button', { onclick: async () => {
    const validFrom = fromInput ? dayBound(fromInput.value, 'start') : null;
    const validUntil = dayBound(dateInput.value, 'end');
    if (!validFrom && !validUntil) { err.textContent = withStart ? 'Pick a start or an end date first.' : 'Pick a date first.'; return; }
    if (validFrom && validUntil && validFrom > validUntil) { err.textContent = 'The end date is before the start date.'; return; }
    err.textContent = '';
    setBtn.disabled = true;
    try {
      await api(`/api/v1/catalog/lifecycle/${entry.id}`, { method: 'PUT', body: { ...(validFrom ? { validFrom } : {}), ...(validUntil ? { validUntil } : {}) } });
      route();
    } catch (e) { err.textContent = e.message; setBtn.disabled = false; }
  } }, withStart ? 'Set dates' : 'Set end date');
  const revokeBtn = armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
    err.textContent = '';
    revokeBtn.disabled = true;
    try {
      await api(`/api/v1/catalog/lifecycle/${entry.id}`, { method: 'PUT', body: { revoke: true } });
      route();
    } catch (e) { err.textContent = e.message; revokeBtn.disabled = false; disarm(); }
  });
  const zone = zoneName();
  if (!withStart) return { node: el('div', { class: 'lc-actions' }, dateInput, setBtn, revokeBtn), err };
  return {
    node: el('div', { class: 'stack' },
      el('div', { class: 'lc-actions lc-actions--dates' },
        el('label', {}, 'Starts ', fromInput), el('label', {}, 'Ends ', dateInput), setBtn, revokeBtn),
      zone ? el('p', { class: 'muted flush' }, `Whole days, ${zone} time.`) : null),
    err,
  };
}

/**
 * Controls for the org's own metadata fields (plans/31 section 4), built from
 * the DEFINITIONS the instance published: text, select, date and url each get
 * the control that kind deserves, and a required field is marked.
 *
 * One editor, two homes: the served-asset inspect panel and the submit review
 * queue. Its read() returns only what MOVED, because the server merges a sparse
 * patch onto the stored values - so re-sending an untouched field could only
 * ever be a way for two open panels to overwrite each other.
 */
function orgFieldEditor(defs, values) {
  const current = (id) => String(values?.[id] ?? '');
  const inputs = new Map();
  const rows = (defs ?? []).map((def) => {
    let control;
    if (def.kind === 'select') {
      control = el('select', {},
        el('option', { value: '' }, def.required ? 'Choose one' : '(none)'),
        ...(def.options ?? []).map((o) => el('option', { value: o }, o)));
      control.value = current(def.id);
    } else {
      control = el('input', {
        type: def.kind === 'date' ? 'date' : def.kind === 'url' ? 'url' : 'text',
        value: current(def.id),
        ...(def.kind === 'url' ? { placeholder: 'https://…' } : {}),
      });
    }
    inputs.set(def.id, control);
    return field(def.required ? `${def.label} (required)` : def.label, control);
  });
  return {
    node: rows.length ? el('div', { class: 'formrow' }, ...rows) : null,
    read() {
      const patch = {};
      for (const [id, control] of inputs) {
        const next = control.value.trim();
        if (next !== current(id)) patch[id] = next;
      }
      return patch;
    },
  };
}

/** The org's own metadata as read-only chips, for a caller who may look but not
 *  edit. Absent definitions render nothing at all. */
function orgFieldRows(defs, values) {
  const set = (defs ?? []).filter((d) => values?.[d.id]);
  if (!set.length) return el('span', { class: 'muted' }, 'none');
  return el('div', { class: 'chips' }, ...set.map((d) => el('span', { class: 'chip' }, `${d.label}: ${values[d.id]}`)));
}

/**
 * The review panel for one pending submission (plans/31 section 3): the preview
 * a reviewer decides on, the declared metadata as an editable form, and the
 * decision itself with its comment. It sits below the queue table exactly as
 * the asset inspect panel sits below the served-assets table, so the two
 * catalog surfaces read the same way.
 *
 * Approve saves a dirty form FIRST, then decides. A reviewer who fixes a
 * mistyped name and hits Approve means both, and losing the fix on the way to
 * publishing it would be the worst of the three possible behaviours; the edit
 * stays its own audited call either way.
 */
/** A template or user tool, in words: "Template for Design, 12 values". */
function dataSubmissionSummary(d) {
  const tool = d.toolName ? `${d.toolName} (${d.toolId})` : d.toolId;
  const what = d.kind === 'template' ? `Template for ${tool}` : `Tool built on ${tool}`;
  const values = `${d.valueCount} value${d.valueCount === 1 ? '' : 's'}`;
  const extra = d.undeclared ? `, ${d.undeclared} not declared by the tool` : '';
  return `${what}, ${values}${extra}`;
}

// Object URLs for the submission on screen, and the loads still under way. Both
// end when another submission opens or the panel closes: a pending load is
// aborted, and one that finishes anyway keeps nothing.
let submissionFileUrls = [];
let submissionLoads = [];
const releaseSubmissionFiles = () => {
  for (const loading of submissionLoads) loading.abort();
  submissionLoads = [];
  for (const url of submissionFileUrls) URL.revokeObjectURL(url);
  submissionFileUrls = [];
};

// A submission whose bytes are not a picture is drawn as its placeholder, so the
// table does not fetch a whole video for an <img> that cannot draw one.
const submissionThumbEntry = (s) => (s.previewKind && s.previewKind !== 'image' ? { ...s, preview: null } : s);

// What the served bytes must be for each kind of stage. The bytes route answers
// with the type of what the asset holds now, which a later version can change,
// so the answer is checked rather than the type recorded at submission.
const SUBMISSION_STAGE_TYPES = { video: /^video\//i, audio: /^audio\//i, pdf: /^application\/pdf\s*(?:;|$)/i };

/**
 * What a reviewer sees of a submission's bytes: a video or audio player, or a
 * link that opens a PDF, the way an export review's file is shown. The console
 * plays media from blob: URLs only, so the bytes are fetched first, at once up to
 * the same size an export review loads by itself and on a click above that.
 * Null for a picture, which keeps its thumbnail, and for a file with no preview.
 *
 * A blob: URL opened in a tab has this origin and none of the bytes route's
 * sandbox, so only a real PDF is ever opened that way: the response must say
 * application/pdf, the bytes must open with %PDF-, and the blob is typed as a
 * PDF whatever the response said. Anything else, an SVG or HTML above all, gets
 * no link. A player only ever plays, so it needs the matching media type alone.
 */
function submissionStage(s) {
  const kind = s.previewKind === 'document' && /^application\/pdf\b/i.test(s.contentType ?? '') ? 'pdf' : s.previewKind;
  if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') return null;
  const stage = el('div', { class: 'appr-file-stage sub-file-stage' });
  const say = (text, role) => { stage.replaceChildren(el('p', { class: 'muted', ...(role ? { role } : {}) }, text)); };
  const label = `${kind === 'video' ? 'Video' : kind === 'audio' ? 'Sound' : 'PDF'} submitted as ${s.name ?? s.id}`;
  const changed = 'This file is no longer the kind it was submitted as, so the console does not show the file here. Download the file to check what it holds.';
  const load = async () => {
    const loading = new AbortController();
    submissionLoads.push(loading);
    say('Loading the file…', 'status');
    let res, blob;
    try {
      res = await fetch(s.preview, { signal: loading.signal });
      if (res.ok) blob = await res.blob();
    } catch {
      if (!loading.signal.aborted) say('The file could not be loaded. Reload to try again.', 'alert');
      return;
    }
    if (loading.signal.aborted) return;
    if (!res.ok) { say(res.status === 410 ? 'This file is no longer available.' : 'The file could not be loaded. Reload to try again.', 'alert'); return; }
    if (!SUBMISSION_STAGE_TYPES[kind].test(res.headers.get('content-type') ?? '')) { say(changed, 'alert'); return; }
    if (kind === 'pdf') {
      const head = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
      if (loading.signal.aborted) return;
      if (String.fromCharCode(...head) !== '%PDF-') { say(changed, 'alert'); return; }
      blob = new Blob([blob], { type: 'application/pdf' });
    }
    const url = URL.createObjectURL(blob);
    submissionFileUrls.push(url);
    if (kind === 'pdf') stage.replaceChildren(el('a', { href: url, target: '_blank', rel: 'noopener', class: 'btn' }, 'Open the PDF in a new tab'));
    else stage.replaceChildren(el(kind, { src: url, controls: '', preload: 'metadata', 'aria-label': label }));
  };
  if (typeof s.size === 'number' && s.size > ARTWORK_AUTOLOAD_BYTES) {
    stage.replaceChildren(el('button', { class: 'btn', onclick: load }, `Load the file (${fmtBytes(s.size)})`));
  } else void load();
  return stage;
}

function renderSubmissionReview(s, host, opener, fieldDefs, collections = null) {
  releaseSubmissionFiles();
  const short = String(s.id).replace(/^inst\//, '');
  const err = errSpan();
  const mine = s.relation === 'mine';
  // Only a submission still waiting can be edited or decided. A settled one is
  // shown as the record it now is: the server refuses both, and offering a
  // control that always fails would be worse than not offering it.
  const pending = s.state === 'submitted';

  const nameInput = el('input', { type: 'text', value: s.name ?? '' });
  const typeInput = el('input', { type: 'text', value: s.type ?? '', ...(s.data ? { readonly: '', title: 'A template or user tool keeps its type' } : {}) });
  const tagsInput = el('input', { type: 'text', value: (s.tags ?? []).join(', ') });
  const descInput = el('input', { type: 'text', value: s.description ?? '' });
  const comment = el('input', { type: 'text', placeholder: 'Why (required to return)', 'aria-label': `Comment on ${s.name}` });
  const buttons = [];
  const busy = (on) => { for (const b of buttons) b.disabled = on; };

  // The org's own fields ride the SAME editor the served-asset panel uses and
  // the same overlay, so a reviewer files the asset under the org's taxonomy
  // before publishing it rather than in a second pass afterwards.
  const org = orgFieldEditor(fieldDefs, s.fields);

  // The collection it joins once approved (plan 299). Offered only to a
  // reviewer who may curate collections, and only while it waits.
  const collectionSel = collections && pending && !s.frozen
    ? el('select', { 'aria-label': `Collection for ${s.name}` },
        el('option', { value: '' }, 'No collection'),
        ...collections.map((c) => el('option', { value: c.id, ...(c.id === s.collectionId ? { selected: '' } : {}) }, c.name)))
    : null;

  const edited = () => {
    if (s.frozen) return {};
    const body = {};
    if (nameInput.value.trim() !== (s.name ?? '')) body.name = nameInput.value.trim();
    if (typeInput.value.trim() !== (s.type ?? '')) body.type = typeInput.value.trim();
    if (descInput.value.trim() !== (s.description ?? '')) body.description = descInput.value.trim();
    const tags = tagsInput.value.split(',').map((t) => t.trim()).filter(Boolean);
    if (tags.join(',') !== (s.tags ?? []).join(',')) body.tags = tags;
    const fields = org.read();
    if (Object.keys(fields).length) body.fields = fields;
    if (collectionSel && collectionSel.value !== (s.collectionId ?? '')) body.collectionId = collectionSel.value || null;
    return body;
  };
  const saveEdits = async () => {
    const body = edited();
    if (!Object.keys(body).length) return false;
    await api(`/api/v1/catalog/submissions/${short}`, { method: 'PATCH', body });
    return true;
  };

  const saveBtn = el('button', { onclick: async () => {
    err.textContent = '';
    busy(true);
    try {
      if (!(await saveEdits())) { err.textContent = 'Nothing changed yet.'; busy(false); return; }
      toast(`Updated ${nameInput.value.trim()}`);
      route();
    } catch (e) { err.textContent = e.message; busy(false); }
  } }, 'Save metadata');
  buttons.push(saveBtn);

  const act = async (action, disarm) => {
    if (action === 'reject' && !comment.value.trim()) { err.textContent = 'Say why before returning it.'; disarm?.(); return; }
    err.textContent = '';
    busy(true);
    try {
      if (action === 'approve') await saveEdits();
      await api(`/api/v1/catalog/submissions/${short}/act`, {
        method: 'POST',
        body: {
          action,
          comment: comment.value.trim() || undefined,
          ...(s.subjectRevision !== undefined ? { subjectRevision: s.subjectRevision } : {}),
          ...(s.approvalRevision !== undefined ? { approvalRevision: s.approvalRevision } : {}),
        },
      });
      toast(action === 'approve' ? `Published ${nameInput.value.trim()}` : `Returned ${nameInput.value.trim()}`);
      route();
    } catch (e) { err.textContent = e.message; busy(false); disarm?.(); }
  };
  const approve = el('button', { class: 'primary', onclick: () => act('approve') }, 'Approve');
  const rtn = armConfirmButton({ class: 'danger' }, 'Return', 'Really return?', (disarm) => act('reject', disarm));
  buttons.push(approve, rtn);

  const dims = s.width && s.height ? `${s.width} × ${s.height}` : null;
  const cell = (label, value) => value == null ? null
    : el('div', { class: 'idy' }, el('div', { class: 'idy-l' }, label), el('div', { class: 'idy-v' }, value));
  const heading = el('h2', { class: 'flush', tabindex: '-1' }, s.name ?? s.id);
  requestAnimationFrame(() => heading.focus()); // move focus into the opened panel

  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      heading,
      el('button', { onclick: () => { releaseSubmissionFiles(); host.replaceChildren(); opener?.focus?.(); } }, 'Close')),
    el('div', { class: 'cat-detail' },
      submissionStage(s) ?? catalogThumb(submissionThumbEntry(s), 120, null),
      el('div', { class: 'cat-detail-meta' },
        el('div', { class: 'idy-grid' },
          cell('Id', el('span', { class: 'mono' }, s.id)),
          cell('Submitted by', s.byName),
          s.sharing ? cell('Sharing audience', audienceLabel(s.sharing)) : null,
          s.variationOf ? cell('Variation of', `${s.variationOf.id}, version ${s.variationOf.version}`) : null,
          s.publication === 'direct' ? cell('Publication', 'Published with trusted contributor permission') : null,
          cell('Submitted', when(s.at)),
          cell('File', [s.contentType, dims, fmtBytes(s.size)].filter(Boolean).join(' · ')),
          s.data ? cell('What it is', dataSubmissionSummary(s.data)) : null,
          s.note ? cell('Note from the submitter', s.note) : null,
          s.joinedCollection ? cell('Collection', (collections ?? []).find((c) => c.id === s.joinedCollection)?.name ?? s.joinedCollection) : null,
          cell('Exposure', s.groups === '*' || !s.groups?.length ? 'every member' : s.groups.join(', ')),
          cell('Checksum', el('span', { class: 'mono trunc', title: s.checksum }, String(s.checksum ?? '').slice(0, 16)))))),
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Declared metadata'),
      pending && !s.frozen
        ? el('div', { class: 'stack' },
            el('p', { class: 'sub', style: 'margin:0 0 8px' },
              'Correct it before it is published - name, type, tags and description only. The bytes and the exposure the submitter chose are not editable here, and every change is audited with its before and after.'),
            el('div', { class: 'formrow' }, field('Name', nameInput), field('Type', typeInput)),
            el('div', { class: 'formrow' }, field('Tags (comma-separated)', tagsInput), field('Description', descInput)),
            collectionSel ? el('div', { class: 'formrow' }, field('Add to collection when approved', collectionSel)) : null,
            org.node ? el('h3', { class: 'detail-h' }, 'Org fields') : null,
            org.node,
            el('p', {}, saveBtn))
        : el('div', { class: 'stack' },
            el('p', { class: 'sub', style: 'margin:0 0 8px' },
              `${s.type ?? 'asset'}${s.description ? ` - ${s.description}` : ''}`),
            (s.tags ?? []).length
              ? el('div', { class: 'chips' }, ...s.tags.map((t) => el('span', { class: 'chip' }, t)))
              : el('span', { class: 'muted' }, 'no tags'),
            (fieldDefs ?? []).length ? orgFieldRows(fieldDefs, s.fields) : null)),
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Decision'),
      !pending
        ? el('p', { class: 'sub', style: 'margin:0' },
            s.withdrawn
              ? `Withdrawn by the submitter${s.decidedAt ? ` ${when(s.decidedAt)}` : ''}.`
              : `${s.state === 'live' ? 'Published' : 'Returned'}${s.decidedAt ? ` ${when(s.decidedAt)}` : ''}${s.decidedBy ? ` by ${s.decidedBy.replace(/^user:/, '')}` : ''}${s.comment ? `: “${s.comment}”` : '.'}`)
        : mine
          ? el('p', { class: 'sub', style: 'margin:0' }, s.frozen ? 'This request includes the file, details and sharing audience shown above. Withdraw it and submit a new request to make changes.' : 'This is your own submission, so someone on the review chain decides it. You can still correct its metadata while it waits.')
          : el('div', { class: 'stack' },
              el('p', { class: 'sub', style: 'margin:0 0 8px' },
                'Approving publishes the asset and mints its lifecycle row, so the expire and revoke controls work from that moment. Returning it sends your comment back to the submitter and the bytes never reach the feed.'),
              el('div', { class: 'formrow' }, field('Comment (required to return it)', comment)),
              el('div', { class: 'lc-actions' }, approve, rtn))),
    err);
}

/**
 * The submit review queue (plans/31 section 3). Rows are whatever the server
 * decides this caller may see: their own submissions plus the ones open on a
 * step their groups may act on. Returns null when there is nothing pending, or
 * when the route is not reachable for this caller, so the card simply does not
 * appear rather than showing an error nobody can act on.
 *
 * Approve/return go through the approvals engine server-side, so separation of
 * duties and step eligibility hold here exactly as they do in the Approvals
 * view - this is the ergonomic door, never a second rule set.
 */
async function submissionQueue() {
  const load = async (state) => {
    try {
      return (await api(`/api/v1/catalog/submissions${state ? `?state=${state}` : ''}`)).submissions ?? [];
    } catch { return null; }
  };
  releaseSubmissionFiles();
  const pending = await load('submitted');
  if (!pending?.length) return null;
  // The org's field DEFINITIONS, fetched once for the whole queue: an instance
  // that defines none gets the panel it had before.
  const fieldDefs = await api('/api/v1/catalog/fields').then((r) => r.fields ?? []).catch(() => []);
  // Collections a reviewer may add the asset to on approval (plan 299).
  const collections = canAction('catalog.collection.manage')
    ? await api('/api/v1/catalog/collections').then((r) => r.collections ?? []).catch(() => null)
    : null;

  const panelHost = el('div', { class: 'stack' });
  const open = (s, opener) => {
    panelHost.replaceChildren(renderSubmissionReview(s, panelHost, opener, fieldDefs, collections));
    scrollIntoViewMotionSafe(panelHost);
  };

  const rowFor = (s) => {
    const dims = s.width && s.height ? `${s.width} × ${s.height}` : null;
    const waiting = s.state === 'submitted';
    const openBtn = el('button', { ...(waiting && s.relation === 'inbox' ? { class: 'primary' } : {}), onclick: () => open(s, openBtn) },
      waiting && s.relation === 'inbox' ? 'Review' : 'View');
    return el('tr', {},
      el('td', {}, catalogThumb(submissionThumbEntry(s), 40, () => open(s, openBtn))),
      el('td', {}, s.name, el('div', { class: 'muted mono' }, s.id)),
      el('td', {}, s.byName, el('div', { class: 'muted' }, s.relation === 'mine' ? 'your submission' : 'waiting on you')),
      whenCell(s.at),
      el('td', { class: 'muted' }, s.data ? dataSubmissionSummary(s.data) : [s.contentType, dims, fmtBytes(s.size)].filter(Boolean).join(' · ')),
      el('td', {}, el('span', { class: `status ${s.state === 'live' ? 'live' : s.state === 'returned' ? 'revoked' : 'review'}` }, s.state === 'live' ? 'published' : s.withdrawn ? 'withdrawn' : s.state === 'returned' ? 'returned' : 'waiting on review')),
      el('td', {}, openBtn));
  };

  const table = (rows) => rows.length
    ? dataTable(
        [{ label: '', w: '52px', sort: false }, 'Asset', 'Submitted by', { label: 'Submitted', sort: 'date' },
          { label: 'File', sort: false }, 'State', { label: '', w: '1%', sort: false }],
        rows.map(rowFor), { csvName: 'submissions' })
    : el('p', { class: 'empty' }, 'No submissions in this state yet.');

  // Waiting-on-review is the list someone can act on, so it is what the card
  // opens with; the other states are here so a returned asset's comment and a
  // published one's provenance stay reachable without a trip to the audit log.
  const body = el('div', {}, table(pending));
  const stateSel = el('select', { 'aria-label': 'Which submissions to list' },
    el('option', { value: 'submitted' }, 'Waiting on review'),
    el('option', { value: 'returned' }, 'Returned'),
    el('option', { value: 'live' }, 'Published'),
    el('option', { value: '' }, 'All'));
  stateSel.onchange = async () => {
    stateSel.disabled = true;
    releaseSubmissionFiles();
    panelHost.replaceChildren();
    body.replaceChildren(table((await load(stateSel.value)) ?? []));
    stateSel.disabled = false;
  };

  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      headingWithTip('h2', `Submitted (${pending.length})`,
        'Assets members have submitted to this catalog. Nothing waiting on review is in the feed, servable or linkable yet. Review one to preview its bytes, correct its metadata and publish or return it.'),
      stateSel),
    body,
    panelHost);
}

function catalogRow(entry, onInspect) {
  const { node, err } = lifecycleControls(entry);
  const tagText = entry.tags.length ? entry.tags.join(', ') : '—';
  return el('tr', {},
    el('td', {}, catalogThumb(entry.asset, 40, () => onInspect(entry))),
    el('td', { class: 'mono', title: entry.id }, el('div', { class: 'cell-lines' }, entry.id,
      entry.provider ? el('div', { class: 'muted' }, `via ${entry.provider}`) : null,
      el('div', {}, el('a', { class: 'link-btn', href: '#/catalog', onclick: (e) => { e.preventDefault(); onInspect(entry); } }, 'Inspect')))),
    el('td', {}, entry.type),
    el('td', { class: 'tags' }, el('span', { class: 'trunc', title: tagText }, tagText)),
    el('td', {}, catalogStateChip(entry.state)),
    whenCell(entry.validUntil),
    el('td', {}, node, err));
}

// Inspect panel: fetch the full detail (metadata + formats + lifecycle) for one
// asset and render a larger preview, attribution, tags and lifecycle controls.
function catalogContributionActions(detail, entry, host) {
  const id = detail.id ?? entry.id;
  const panelHost = el('div', { class: 'stack' });
  const buttons = [];
  if (canAction('catalog.submit')) buttons.push(el('button', { type: 'button', onclick: () => {
    const panel = createSubmitPanel({ el, field, toast, assets: [{ id, name: detail.name }], variationOf: id, sharing: detail.sharing,
      directPublish: canAction('catalog.submit.direct'), onClose: () => panelHost.replaceChildren(),
      onSubmitted: () => {} });
    panelHost.replaceChildren(panel.element);
    panel.focus();
  } }, 'Propose variation'));
  if (canAction('link.create')) buttons.push(el('button', { type: 'button', onclick: () => {
    const audience = createAudienceFields({ el, field, initial: detail.sharing, password: true });
    const error = el('p', { class: 'form-err', role: 'status' });
    const result = el('div', { role: 'status' });
    const send = el('button', { type: 'submit', class: 'primary' }, 'Create link');
    const form = el('form', { class: 'card stack' }, el('h3', {}, 'Share asset'),
      detail.sharing ? el('p', { class: 'sub' }, `Approved audience: ${audienceLabel(detail.sharing)}`) : null,
      audience.element, el('p', { class: 'sub' }, 'The link uses the workspace expiry policy. Revoking the asset also stops the link.'),
      send, error, result);
    form.addEventListener('submit', async event => {
      event.preventDefault(); error.textContent = ''; result.replaceChildren(); send.disabled = true;
      try {
        const link = await api('/api/v1/links', { method: 'POST', body: { kind: 'share', target: { assetId: id }, ...audience.read() } });
        result.replaceChildren(el('p', {}, el('a', { href: link.url, target: '_blank', rel: 'noopener' }, 'Open shared asset')), copyButton(() => link.url));
      } catch (e) { error.textContent = e.message; }
      finally { send.disabled = false; }
    });
    panelHost.replaceChildren(form);
  } }, 'Share asset'));
  return el('div', { class: 'stack' },
    detail.variationOf ? el('p', { class: 'sub' }, `Variation of ${detail.variationOf.id}, version ${detail.variationOf.version}. The original asset is unchanged.`) : null,
    el('div', { class: 'lc-actions' }, ...buttons), panelHost);
}

async function openCatalogInspect(entry, host) {
  const opener = document.activeElement; // restore focus here when the panel closes
  host.replaceChildren(el('div', { class: 'card' }, el('p', { class: 'sub flush' }, `Loading ${entry.id}…`)));
  scrollIntoViewMotionSafe(host);
  let detail;
  try {
    detail = await api(`/api/v1/catalog/assets/${entry.id}`);
  } catch (e) {
    host.replaceChildren(el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        el('h2', { class: 'flush' }, entry.id),
        el('button', { onclick: () => { host.replaceChildren(); opener?.focus?.(); } }, 'Close')),
      el('p', { class: 'sub' }, 'Couldn’t load this asset’s details.'),
      el('p', {}, el('button', { class: 'primary', onclick: () => openCatalogInspect(entry, host) }, 'Try again')),
      el('p', { class: 'muted mono', style: 'margin-top:8px;font-size:12px' }, e.message || '')));
    return;
  }
  // Byte history (plans/31 section 6), for instance-owned assets only - a pack
  // file and a federated asset are versioned where they live. A failure here
  // never costs the panel: the rest of the detail still renders.
  let history = null;
  if (String(detail.id ?? entry.id).startsWith('inst/')) {
    try { history = await api(`/api/v1/catalog/assets/${entry.id}/versions`); } catch { history = null; }
  }
  host.replaceChildren(renderCatalogDetail(detail, entry, host, opener, history));
}

/**
 * The version history of one instance asset (plans/31 section 6): what it has
 * served, what it serves now, and the two moves that change it.
 *
 * Rollback points the head at a version that already exists - nothing is copied
 * and nothing is deleted, so it is itself reversible - and deleting a version
 * is refused for the head (roll back first) and for a held asset (a hold only
 * ever preserves availability). Read-only for a caller without catalog.edit,
 * because the history is worth seeing even where it cannot be moved.
 */
function catalogVersionsPanel(detail, entry, host, history) {
  if (!history || !Array.isArray(history.versions) || history.versions.length < 1) return null;
  const id = detail.id ?? entry.id;
  const err = errSpan();
  const act = async (label, fn) => {
    err.textContent = '';
    try {
      await fn();
      toast(label);
      openCatalogInspect(entry, host);
    } catch (e) { err.textContent = e.message; }
  };

  const rows = history.versions.map((v) => {
    const controls = [];
    if (detail.canEdit && !v.head) {
      controls.push(el('button', { onclick: () => act(`${id} now serves version ${v.version}`,
        () => api(`/api/v1/catalog/assets/${id}/head`, { method: 'PUT', body: { version: v.version } })) }, 'Serve this'));
      controls.push(el('button', { onclick: () => act(`Deleted version ${v.version}`,
        () => api(`/api/v1/catalog/assets/${id}/versions/${v.version}`, { method: 'DELETE' })) }, 'Delete'));
    }
    return el('tr', {},
      el('td', { class: 'mono' }, `v${v.version}`, v.head ? el('span', { class: 'chip', style: 'margin-left:6px' }, 'serving') : null),
      whenCell(v.at),
      el('td', { class: 'muted mono' }, String(v.by ?? '').replace(/^user:/, '')),
      el('td', {}, fmtBytes(v.size) || '—'),
      el('td', {}, v.note ?? el('span', { class: 'muted' }, '—')),
      el('td', {}, ...controls));
  });

  return el('div', { class: 'stack' },
    headingWithTip('h3', 'Versions',
      `The id and its URL never change; the bytes behind them do. ${history.keep
        ? `This deployment keeps ${history.keep} versions per asset.`
        : 'This deployment keeps every version.'} A hold refuses deletion, and the served version is never deletable.`,
      { class: 'detail-h' }),
    el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {},
        el('th', {}, 'Version'), el('th', {}, 'When'), el('th', {}, 'By'),
        el('th', {}, 'Size'), el('th', {}, 'Note'), el('th', {}, ''))),
      el('tbody', {}, ...rows)),
    err);
}

/**
 * The metadata editor in the inspect panel (plans/31 section 4). Two halves,
 * one Save, and the halves have different reach on purpose: the org's own
 * fields apply to ANY asset (pack, federated or instance-owned), while name,
 * description and tags are offered only for an `inst/*` asset, because a
 * federated asset keeps its upstream name and a pack asset is a file on disk.
 *
 * Renders read-only for a caller without `catalog.edit`, and renders nothing at
 * all when there is neither a definition to fill in nor an editable record -
 * an instance that has defined no fields sees the panel it had before.
 */
function catalogMetaEditor(detail, entry, host) {
  const id = detail.id ?? entry.id;
  const defs = detail.fieldDefs ?? [];
  const own = String(id).startsWith('inst/');
  const values = detail.fields ?? {};
  if (!defs.length && !own) return null;
  if (!detail.canEdit) {
    return defs.length
      ? el('div', { class: 'stack' }, el('h3', { class: 'detail-h' }, 'Org fields'), orgFieldRows(defs, values))
      : null;
  }

  const err = errSpan();
  const org = orgFieldEditor(defs, values);
  const nameInput = el('input', { type: 'text', value: detail.name ?? '' });
  const descInput = el('input', { type: 'text', value: detail.description ?? '' });
  const tagsInput = el('input', { type: 'text', value: (Array.isArray(detail.tags) ? detail.tags : []).join(', ') });
  // Supersession (plans/31 section 6) is offered for ANY asset, because it
  // names a successor id rather than editing a record this deployment owns.
  const replacedInput = el('input', { type: 'text', value: detail.replacedBy ?? '', placeholder: 'inst/… (leave empty for none)' });

  const saveBtn = el('button', { onclick: async () => {
    err.textContent = '';
    saveBtn.disabled = true;
    const body = {};
    if (own) {
      if (nameInput.value.trim() !== (detail.name ?? '')) body.name = nameInput.value.trim();
      if (descInput.value.trim() !== (detail.description ?? '')) body.description = descInput.value.trim();
      const tags = tagsInput.value.split(',').map((t) => t.trim()).filter(Boolean);
      if (tags.join(',') !== (Array.isArray(detail.tags) ? detail.tags : []).join(',')) body.tags = tags;
    }
    const fields = org.read();
    if (Object.keys(fields).length) body.fields = fields;
    if (replacedInput.value.trim() !== (detail.replacedBy ?? '')) body.replacedBy = replacedInput.value.trim() || null;
    if (!Object.keys(body).length) { err.textContent = 'Nothing changed yet.'; saveBtn.disabled = false; return; }
    try {
      await api(`/api/v1/catalog/assets/${id}/meta`, { method: 'PUT', body });
      toast(`Updated ${detail.name ?? id}`);
      openCatalogInspect(entry, host); // re-read, so the panel shows what was stored
    } catch (e) { err.textContent = e.message; saveBtn.disabled = false; }
  } }, 'Save metadata');

  return el('div', { class: 'stack' },
    headingWithTip('h3', own ? 'Metadata' : 'Org fields',
      own
        ? 'This deployment owns these bytes, so its name, description and tags are editable here alongside the org fields. Every change is audited with its before and after.'
        : 'The org fields apply to any asset. The name and tags come from the source and stay there - this deployment does not own that record.',
      { class: 'detail-h' }),
    own ? el('div', { class: 'formrow' }, field('Name', nameInput), field('Tags (comma-separated)', tagsInput)) : null,
    own ? el('div', { class: 'formrow' }, field('Description', descInput)) : null,
    org.node,
    el('div', { class: 'formrow' },
      field('Replaced by (asset id)', replacedInput,
        'Naming a replacement retires this asset in favour of that one for anything that reads the catalog. It is advice, not a takedown: the asset keeps serving until its lifecycle says otherwise.')),
    el('p', {}, saveBtn),
    err);
}

// The asset page's Licence row (plans/82 M4): the licence this file records,
// where the answer comes from (its own record, your licence record or a mark,
// with who stated it and when), and the controls to record a licence or mark
// the file. Shown to catalog.edit only; the record is your own statement and
// Lolly does not check it.
function catalogLicenceSection(id) {
  if (!(session?.console?.actions ?? []).includes('catalog.edit')) return null;
  const host = el('div', { class: 'stack' }, el('h3', { class: 'detail-h' }, 'Licence'), el('p', { class: 'muted' }, 'Loading…'));
  const draw = async () => {
    let a;
    try { a = await api(`/api/v1/catalog/rights/asset?${new URLSearchParams({ id })}`); }
    catch (e) { host.replaceChildren(el('h3', { class: 'detail-h' }, 'Licence'), el('p', { class: 'form-err' }, e.message)); return; }
    const err = errSpan();
    const reads = a.reads;
    const readsLine = reads.exempt ? 'Always reaches partners: part of the design system or published by your team.'
      : reads.travels ? `${reads.licence}. May reach partners.`
      : `${reads.licence || 'Licence not recorded'}. Held back from partners once the gate is on: ${reads.conditions?.length ? `conditions recorded, not yet interpreted (${reads.conditions.join(', ')})` : reads.detail ?? reads.reason}.`;
    const from = a.source === 'own' ? `Recorded on the file itself: ${a.declared}.`
      : a.source === 'licence-record' ? a.licence.statement
      : a.source === 'mark' ? `${a.mark.statement} Inherited from ${a.mark.scope.startsWith('asset:') ? 'this file' : a.mark.scope.replace(/^folder:/, 'folder ').replace(/^provider:/, 'source ').replace(/^prefix:/, 'ids starting ')}.`
      : 'Nothing recorded.';
    const controls = [];
    if (a.source === 'none' || a.source === 'licence-record') {
      const decl = el('input', { value: a.licence?.declaration ?? '', placeholder: 'CC-BY-NC-4.0', 'aria-label': 'Licence' });
      const credit = el('input', { value: a.licence?.attribution ?? '', placeholder: 'Photo by A. Person', 'aria-label': 'Credit' });
      const save = armConfirmButton({}, a.licence ? 'Change licence record' : 'Record licence', 'Record it as your own record of the licence?', async (disarm) => {
        try { await api('/api/v1/catalog/rights/licences', { method: 'PUT', body: { assetId: id, declaration: decl.value.trim(), ...(credit.value.trim() ? { attribution: credit.value.trim() } : {}) } }); toast('Licence recorded'); draw(); }
        catch (ex) { err.textContent = ex.message; disarm(); }
      });
      controls.push(el('details', { class: 'tbl' }, el('summary', {}, a.licence ? 'Change the licence record' : 'Record its licence'),
        el('div', { class: 'stack' }, el('div', { class: 'grant-fields' }, field('Licence', decl), field('Credit (optional)', credit)),
          el('p', { class: 'sub flush' }, 'Write the licence in the rights holder\u2019s own words. Lolly keeps your text and reads the licence with the same rules as everywhere else.'), el('p', {}, save))));
      if (a.licence) {
        controls.push(armConfirmButton({ class: 'danger' }, 'Remove licence record', 'Remove the record?', async (disarm) => {
          try { await api(`/api/v1/catalog/rights/licences?${new URLSearchParams({ assetId: id })}`, { method: 'DELETE' }); toast('Licence record removed'); draw(); }
          catch (ex) { err.textContent = ex.message; disarm(); }
        }));
      }
    }
    if (a.source === 'none') {
      const scope = el('select', { 'aria-label': 'Mark' }, ...a.markScopes.map((sc) => el('option', { value: sc }, sc.startsWith('asset:') ? 'This file' : sc.replace(/^folder:/, 'Its folder: ').replace(/^provider:/, 'Its whole source: ').replace(/^prefix:/, 'Every id starting '))));
      controls.push(el('div', { class: 'grant-fields' }, field('Mark as your own', scope), el('div', {}, armConfirmButton({}, 'Mark', 'Record it as your own statement?', async (disarm) => {
        try { await api('/api/v1/catalog/rights/marks', { method: 'PUT', body: { scope: scope.value } }); toast('Marked as your own'); draw(); }
        catch (ex) { err.textContent = ex.message; disarm(); }
      }))));
    }
    if (a.source === 'mark') {
      controls.push(armConfirmButton({ class: 'danger' }, 'Unmark', `Withdraw the mark on ${a.mark.scope}?`, async (disarm) => {
        try { await api(`/api/v1/catalog/rights/marks?${new URLSearchParams({ scope: a.mark.scope })}`, { method: 'DELETE' }); toast('Mark withdrawn'); draw(); }
        catch (ex) { err.textContent = ex.message; disarm(); }
      }));
    }
    host.replaceChildren(el('h3', { class: 'detail-h' }, 'Licence'), el('p', {}, readsLine), el('p', { class: 'sub flush' }, from), ...controls, err);
  };
  void draw();
  return host;
}

function renderCatalogDetail(detail, entry, host, opener, history) {
  const state = detail.state ?? entry.state;
  const lc = detail.lifecycle;
  const tags = Array.isArray(detail.tags) ? detail.tags : (entry.tags ?? []);
  const fmts = Array.isArray(detail.formats) ? detail.formats : [];
  const cell = (label, value) => value == null ? null
    : el('div', { class: 'idy' }, el('div', { class: 'idy-l' }, label), el('div', { class: 'idy-v' }, value));

  // Size: sum the per-format sizes the provider reported, else a top-level size.
  const summed = fmts.reduce((a, f) => a + (typeof f.size === 'number' ? f.size : 0), 0);
  const sizeText = fmtBytes(summed || (typeof detail.size === 'number' ? detail.size : NaN));
  const fmtList = fmts.length
    ? el('div', { class: 'chips' }, ...fmts.map((f) => {
        const bits = [String(f.format ?? '?')];
        const b = fmtBytes(typeof f.size === 'number' ? f.size : NaN);
        if (b) bits.push(b);
        return el('span', { class: 'chip', title: f.filename ?? f.url ?? '' }, bits.join(' · '));
      }))
    : null;

  const { node: lcNode, err: lcErr } = lifecycleControls({ ...entry, validFrom: lc?.validFrom ?? entry.validFrom, validUntil: lc?.validUntil ?? entry.validUntil }, { withStart: true });
  const metaSection = catalogMetaEditor(detail, entry, host);
  const versionsSection = catalogVersionsPanel(detail, entry, host, history);

  const heading = el('h2', { class: 'flush', tabindex: '-1' }, detail.name ?? detail.id ?? entry.id);
  requestAnimationFrame(() => heading.focus()); // move focus into the opened panel
  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      heading,
      el('button', { onclick: () => { host.replaceChildren(); opener?.focus?.(); } }, 'Close')),
    el('div', { class: 'cat-detail' },
      catalogThumb(detail, 120, null),
      el('div', { class: 'cat-detail-meta' },
        el('div', { class: 'idy-grid' },
          cell('Id', el('span', { class: 'mono' }, detail.id ?? entry.id)),
          cell('Type', detail.type ?? entry.type),
          cell('Provider', detail.provider ?? entry.provider ?? el('span', { class: 'muted' }, 'pack (local)')),
          cell('State', catalogStateChip(state)),
          cell('Expires', when(lc?.validUntil ?? entry.validUntil)),
          cell('Version', detail.version),
          cell('Size', sizeText),
          cell('Updated', detail.updatedAt ? when(detail.updatedAt) : null)))),
    detail.description ? el('p', { class: 'sub flush' }, detail.description) : null,
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Tags'),
      tags.length ? el('div', { class: 'chips' }, ...tags.map((t) => el('span', { class: 'chip' }, t))) : el('span', { class: 'muted' }, 'none')),
    metaSection,
    catalogLicenceSection(detail.id ?? entry.id),
    detail.replacedBy
      ? el('p', { class: 'sub flush' }, 'Replaced by ', el('span', { class: 'mono' }, detail.replacedBy))
      : null,
    fmtList ? el('div', { class: 'stack' }, el('h3', { class: 'detail-h' }, 'Formats'), fmtList) : null,
    catalogContributionActions(detail, entry, host),
    versionsSection,
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Lifecycle'),
      el('p', { class: 'sub', style: 'margin:0 0 8px' },
        lc
          ? `On expiry: ${lc.onExpiry ?? 'hide'}${lc.validFrom ? ` · valid from ${when(lc.validFrom)}` : ''}${lc.revokedAt ? ` · revoked ${when(lc.revokedAt)}` : ''}`
          : 'No lifecycle rule. This asset is live and served by default.'),
      lcNode, lcErr));
}

// Admins get the same filtered feed everyone else does — NOT an unfiltered
// view — merged with the lifecycle rows list (unfiltered by design: it's the
// admin management surface), so revoked/expired-and-hidden assets that the
// feed itself no longer serves still show up here with their state.
/**
 * Collections (plans/31 section 5): named, ORDERED, group-visible sets of
 * catalog assets, and the links that hand one to somebody outside the org.
 *
 * Returns null when this caller does not hold catalog.collection.manage, so the
 * card simply does not appear rather than showing an error nobody can act on -
 * the same shape the submit review queue uses.
 *
 * The editor is deliberately a list with up/down/remove rather than a
 * drag-and-drop canvas: the order IS the collection (a lookbook is a sequence),
 * and a control that works with a keyboard and a screen reader is worth more
 * here than one that looks like a design tool.
 */
async function collectionsCard(assetIndex) {
  let collections;
  try {
    collections = (await api('/api/v1/catalog/collections')).collections ?? [];
  } catch { return null; }
  // How many files of each a partner or a link holder gets with the licence gate on (plans/82 M4).
  const travel = new Map(((await api('/api/v1/catalog/rights/collections').catch(() => null))?.collections ?? []).map((c) => [c.id, c]));

  const known = (assetIndex.assets ?? []).map((a) => ({ id: a.id, name: a.name ?? a.id }));
  const nameOf = new Map(known.map((a) => [a.id, a.name]));
  const panelHost = el('div', { class: 'stack' });

  const groupsText = (c) => (!c.groups || c.groups === '*' ? 'everyone' : c.groups.join(', '));

  const rowFor = (c) => {
    const editBtn = el('button', { onclick: () => open(c, editBtn) }, 'Edit');
    return el('tr', {},
      el('td', {}, c.name, el('div', { class: 'muted mono' }, c.id)),
      numCell(c.members.length),
      el('td', {}, travel.has(c.id) ? `${travel.get(c.id).travel} of ${travel.get(c.id).files}` : ''),
      el('td', {}, groupsText(c)),
      el('td', { class: 'muted mono' }, (c.curator ?? '').replace(/^user:/, '')),
      whenCell(c.updatedAt),
      el('td', {}, editBtn));
  };

  const open = (c, opener) => {
    panelHost.replaceChildren(renderCollectionEditor(c, known, nameOf, panelHost, opener));
    scrollIntoViewMotionSafe(panelHost);
  };

  const newBtn = el('button', { class: 'primary', onclick: () => open(null, newBtn) }, 'New collection');

  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      headingWithTip('h2', `Collections (${collections.length})`,
        'Named, ordered sets of assets, visible to the groups you name. A collection link gives someone outside the org a page listing that set and a download-all, and nothing else: no search, no browsing past the set, no sign-up. Every asset is re-checked against its lifecycle each time the link is opened.'),
      newBtn),
    collections.length
      ? dataTable(
          ['Collection', { label: 'Assets', num: true }, { label: 'Travel', sort: false }, 'Visible to', 'Curator', { label: 'Updated', sort: 'date' }, { label: '', w: '1%', sort: false }],
          collections.map(rowFor), { csvName: 'collections' })
      : el('p', { class: 'empty' }, 'No collections yet. Assemble one to share a set of assets as a single link.'),
    panelHost);
}

/** The editor for one collection, or a blank one when `existing` is null. */
function renderCollectionEditor(existing, known, nameOf, host, opener) {
  const err = errSpan();
  const creating = !existing;
  const idInput = el('input', { value: existing?.id ?? '', placeholder: 'launch-kit', ...(creating ? {} : { disabled: 'disabled' }) });
  const nameInput = el('input', { value: existing?.name ?? '', placeholder: 'Launch kit' });
  const descInput = el('input', { value: existing?.description ?? '', placeholder: 'What this set is for' });
  const groupsInput = el('input', {
    value: !existing?.groups || existing.groups === '*' ? '' : existing.groups.join(', '),
    placeholder: 'everyone (or: design, sales)',
  });

  // Working model: the ordered member ids. Mutated in place by the row controls.
  const members = [...(existing?.members ?? [])];
  const membersHost = el('div', { class: 'stack' });
  const picker = el('select', { 'aria-label': 'Asset to add' },
    el('option', { value: '' }, 'Add an asset…'),
    ...known.map((a) => el('option', { value: a.id }, `${a.name} (${a.id})`)));

  const renderMembers = () => {
    membersHost.replaceChildren(
      ...members.map((id, i) => el('div', { class: 'formrow' },
        el('div', {},
          el('label', {}, `${i + 1}.`),
          el('div', {}, nameOf.get(id) ?? id, el('div', { class: 'muted mono' }, id))),
        el('div', {}, el('label', {}, ' '),
          el('div', { class: 'lc-actions' },
            el('button', { disabled: i === 0 ? 'disabled' : null, title: 'Move up',
              onclick: () => { members.splice(i - 1, 0, members.splice(i, 1)[0]); renderMembers(); } }, '↑'),
            el('button', { disabled: i === members.length - 1 ? 'disabled' : null, title: 'Move down',
              onclick: () => { members.splice(i + 1, 0, members.splice(i, 1)[0]); renderMembers(); } }, '↓'),
            el('button', { onclick: () => { members.splice(i, 1); renderMembers(); } }, 'Remove')))))
      ,
      ...(members.length ? [] : [el('p', { class: 'empty' }, 'No assets in this set yet.')]));
  };
  renderMembers();
  picker.onchange = () => {
    const id = picker.value;
    picker.value = '';
    if (!id || members.includes(id)) return; // a repeat keeps its first position
    members.push(id);
    renderMembers();
  };

  const linkHost = el('div', { class: 'stack' });
  const showLink = (link, sentence) => linkHost.replaceChildren(
    el('p', { class: 'sub', style: 'margin:0 0 6px' }, sentence(link)),
    el('div', { class: 'lc-actions' },
      el('span', { class: 'mono url-cell', title: link.url }, link.url),
      copyButton(() => link.url, 'Copy')));
  // Licences (plans/82 M4): a dry run first. With nothing held the link is
  // made at once; otherwise the held files are listed with their reasons and
  // the maker chooses to leave them out or to include them anyway, with a note.
  const mintLink = async (btn, kind, sentence) => {
    err.textContent = '';
    btn.disabled = true;
    const body = { kind, target: { collectionId: existing.id } };
    try {
      const dry = await api('/api/v1/links?dryRun=1', { method: 'POST', body });
      if (!dry.held) { showLink(await api('/api/v1/links', { method: 'POST', body }), sentence); btn.disabled = false; return; }
      const note = el('input', { maxlength: '500', placeholder: 'The sponsor asked for the full set', 'aria-label': 'Note' });
      const without = el('button', { onclick: async () => {
        try { showLink(await api('/api/v1/links', { method: 'POST', body }), sentence); } catch (e) { err.textContent = e.message; }
      } }, 'Make the link without them');
      const include = armConfirmButton({}, 'Include them anyway', 'Send the held files with this link?', async (disarm) => {
        try { showLink(await api('/api/v1/links', { method: 'POST', body: { ...body, includeHeld: true, ...(note.value.trim() ? { note: note.value.trim() } : {}) } }), sentence); }
        catch (e) { err.textContent = e.message; disarm(); }
      });
      const held = dry.files.filter((f) => f.travels === false);
      linkHost.replaceChildren(
        el('p', {}, `${dry.travel} of ${dry.files.length} files travel. ${held.length === 1 ? 'This one is' : `These ${held.length} are`} held back by the licence gate, when it is on:`),
        el('ul', {}, ...held.map((f) => el('li', {}, `${f.name}: ${f.licence || 'licence not recorded'}${f.conditions?.length ? ` (conditions recorded, not yet interpreted: ${f.conditions.join(', ')})` : ''}`))),
        el('p', { class: 'sub flush' }, 'Including them is your choice for this link only, remembered against each file as it is now. A file added to the collection later, or a new version, is not included. The ZIP\u2019s credits say the sender chose to carry them.'),
        field('Note (optional)', note),
        el('div', { class: 'lc-actions' }, without, include));
    } catch (e) { err.textContent = e.message; }
    btn.disabled = false;
  };
  const shareBtn = el('button', { onclick: () => mintLink(shareBtn, 'share', (link) => `Anyone with this link sees this collection until ${when(link.expiresAt)}.`) }, 'Create a share link');
  const zipBtn = el('button', { onclick: () => mintLink(zipBtn, 'download', (link) => `This link downloads the whole set as a zip, until ${when(link.expiresAt)}.`) }, 'Create a download-all link');

  const saveBtn = el('button', { class: 'primary', onclick: async () => {
    err.textContent = '';
    const id = (idInput.value || '').trim();
    if (!id) { err.textContent = 'Enter an id: lowercase letters, digits and dashes.'; return; }
    saveBtn.disabled = true;
    const groups = groupsInput.value.split(',').map((g) => g.trim()).filter(Boolean);
    try {
      await api(`/api/v1/catalog/collections/${encodeURIComponent(id)}`, { method: 'PUT', body: {
        name: nameInput.value.trim(),
        description: descInput.value.trim(),
        members,
        groups: groups.length ? groups : '*',
      } });
      toast(creating ? `Created ${id}` : `Saved ${id}`);
      route();
    } catch (e) { err.textContent = e.message; saveBtn.disabled = false; }
  } }, creating ? 'Create collection' : 'Save collection');

  const deleteBtn = creating ? null : armConfirmButton({ class: 'danger' }, 'Delete', 'Really delete?', async (disarm) => {
    err.textContent = '';
    try {
      await api(`/api/v1/catalog/collections/${encodeURIComponent(existing.id)}`, { method: 'DELETE' });
      toast(`Deleted ${existing.id}`);
      route();
    } catch (e) { err.textContent = e.message; disarm(); }
  });

  const heading = el('h2', { class: 'flush', tabindex: '-1' }, creating ? 'New collection' : existing.name);
  requestAnimationFrame(() => heading.focus());
  return el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' }, heading,
      el('button', { onclick: () => { host.replaceChildren(); opener?.focus?.(); } }, 'Close')),
    el('div', { class: 'formrow' }, field('Id', idInput), field('Name', nameInput)),
    el('div', { class: 'formrow' }, field('Description', descInput), field('Visible to (groups)', groupsInput)),
    el('div', { class: 'stack' },
      el('h3', { class: 'detail-h' }, 'Assets, in the order they are shown'),
      el('p', { class: 'sub', style: 'margin:0 0 8px' },
        'You can only add assets you can see yourself. A collection link never reaches further than its curator could.'),
      el('p', {}, picker),
      membersHost),
    creating
      ? null
      : el('div', { class: 'stack' },
          el('h3', { class: 'detail-h' }, 'Share it'),
          el('div', { class: 'lc-actions' }, shareBtn, zipBtn),
          linkHost),
    el('p', {}, el('div', { class: 'lc-actions' }, saveBtn, deleteBtn)),
    err);
}

async function viewCatalog(main) {
  const [index, lifecycle, queue] = await Promise.all([
    loadCatalogAssetIndex(),
    canAction('catalog.expire') ? api('/api/v1/catalog/lifecycle') : Promise.resolve({ rows: [] }),
    submissionQueue(),
  ]);
  const collections = await collectionsCard(index);
  const byId = new Map((index.assets ?? []).map((a) => [a.id, a]));
  const rowsById = new Map(lifecycle.rows.map((r) => [r.assetId, r]));
  const ids = new Set([...byId.keys(), ...rowsById.keys()]);
  const entries = [...ids].map((id) => {
    const asset = byId.get(id);
    const row = rowsById.get(id);
    return { id, type: asset?.type ?? '—', tags: asset?.tags ?? [], provider: asset?.provider ?? null, state: row?.state ?? 'live', validUntil: row?.validUntil ?? null, asset: asset ?? null };
  }).sort((a, b) => a.id.localeCompare(b.id));

  const detailHost = el('div', { class: 'stack' });
  const onInspect = (entry) => openCatalogInspect(entry, detailHost);

  const hdr = await activityHeader('Catalog changes per day.', [
    { key: 'a', label: 'Changes', match: ['catalog.'] },
  ]);
  // Submit (plans/31 section 3, plan 299): the console's own upload door to
  // the route the CLI and the app use. Opens in place above the tables.
  const submitHost = el('div', {});
  const submitAction = canAction('catalog.submit') ? el('button', { class: 'primary page-action', type: 'button', onclick: () => {
    const panel = createSubmitPanel({ el, field, toast, assets: index.assets ?? [], directPublish: canAction('catalog.submit.direct'), onClose: () => { submitHost.replaceChildren(); submitAction.focus(); }, onSubmitted: (r) => { invalidateCatalogAssetIndex(); if (r.state === 'submitted') setTimeout(route, 1500); } });
    submitHost.replaceChildren(panel.element);
    scrollIntoViewMotionSafe(submitHost);
    panel.focus();
  } }, navIcon('catalog'), 'Submit an asset') : null;
  // Hidden tags (plan 299): the census loads only when the card is opened.
  const tagsCard = canAction('policy.edit') ? (() => {
    const panel = createTagPanel('*', { el, field, api, toast });
    const card = el('details', { class: 'card tag-card' }, el('summary', {}, 'Tags'), panel.element);
    let loaded = false;
    card.addEventListener('toggle', () => { if (card.open && !loaded) { loaded = true; void panel.load(); } });
    return card;
  })() : null;
  main.append(
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'Assets', 'Shared assets, their expiry dates and availability.'),
      submitAction),
    ...(hdr ? [hdr] : []),
    submitHost,
    ...(queue ? [queue] : []),
    ...(tagsCard ? [tagsCard] : []),
    ...(collections ? [collections] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Served assets'),
      entries.length
        ? dataTable(
            [{ label: '', w: '52px', sort: false }, { label: 'Asset', w: '200px' }, 'Type', 'Tags', 'State', { label: 'Expires', sort: 'date' }, { label: 'Actions', w: '272px', sort: false }],
            entries,
            {
              renderRow: (e) => catalogRow(e, onInspect),
              sortValues: (e) => ['', `${e.asset?.name ?? ''} ${e.id}`.trim(), e.type, (e.tags ?? []).join(' '), e.state, e.validUntil ?? '', ''],
              csvValues: (e) => ['', e.id, e.type, (e.tags ?? []).join(', '), e.state, e.validUntil ? when(e.validUntil) : '—', ''],
              searchText: (e) => `${e.asset?.name ?? ''} ${e.id} ${e.type} ${(e.tags ?? []).join(' ')} ${e.provider ?? ''} ${e.state}`.toLowerCase(),
            })
        : el('p', { class: 'empty' }, 'No catalog assets found. Mount a brand pack to populate this table.')),
    detailHost,
  );
}

// ── tool policy (plans/03 §4) ───────────────────────────────────────────────
// Governance for tools and their inputs: visibility, locking, presets, choice
// restriction. Gated on policy.edit — admins by default, brand teams via a
// group grant — so the brand team can steward inputs without the admin role.

const showValue = (v) => v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);

/** One tool's governance summary row + expandable editor. */
// The tool's own small SVG tile icon (from its manifest, served in the tools
// index) — the same glyph the gallery shows — falling back to the tools nav
// glyph. Pack-authored, admin-only view; injected inline like the shell does.
function toolTileIcon(svg) {
  const span = el('span', { class: 'tool-tile-icon', 'aria-hidden': 'true' });
  if (typeof svg === 'string' && /^\s*<svg[\s>]/i.test(svg)) {
    span.innerHTML = svg;
    const s = span.querySelector('svg');
    if (s) { s.setAttribute('width', '22'); s.setAttribute('height', '22'); }
    return span;
  }
  span.append(navIcon('tools'));
  return span;
}

function toolPolicyRow(tool, expandHost) {
  const ov = tool.overlay;
  const governed = ov?.inputAccess ? Object.keys(ov.inputAccess).length : 0;
  const visibility = ov?.visibility?.groups?.length ? ov.visibility.groups.join(', ') : 'everyone';
  return el('tr', {},
    el('td', {}, toolTileIcon(tool.icon)),
    el('td', {}, el('div', {}, tool.name), el('div', { class: 'muted mono' }, tool.id)),
    el('td', {}, visibility),
    el('td', { class: 'num' }, governed ? String(governed) : '—'),
    el('td', {}, ov?.enforce?.watermark ?? el('span', { class: 'muted' }, 'no rule')),
    el('td', { class: 'num' }, ov ? `v${ov.version}` : el('span', { class: 'muted' }, 'ungoverned'),
      ov?.defaults && !Array.isArray(ov.defaults) && Object.keys(ov.defaults).length ? el('div', { class: 'muted' }, 'Old defaults, not applied') : null),
    el('td', {}, el('button', { onclick: () => renderToolPolicyEditor(tool, expandHost) }, 'Edit')));
}

let activeToolPolicyEditor = null;
let activeAccountInspector = null;
let renderedRouteHash = '';

let _toolPolicyEditorFactory = null;
function renderToolPolicyEditor(tool, host) {
  const mount = (factory) => {
    activeToolPolicyEditor?.dispose();
    const close = () => { activeToolPolicyEditor?.dispose(); activeToolPolicyEditor = null; host.replaceChildren(); };
    activeToolPolicyEditor = factory(tool, { el, field, api, announce, chains: () => api('/api/v1/chains').then((reply) => reply.chains),
      onClose: close,
      onSaved: () => { close(); toast(`Policy saved for ${tool.name}`); void route(); },
    });
    host.replaceChildren(activeToolPolicyEditor.element);
    scrollIntoViewMotionSafe(host);
    const heading = host.querySelector('h2');
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  };
  const open = () => {
    const syncFactory = _toolPolicyEditorFactory || (typeof createToolPolicyEditor === 'function' ? createToolPolicyEditor : null);
    if (syncFactory) { mount(syncFactory); return; }
    import('./tool-policy-editor.js').then((mod) => {
      _toolPolicyEditorFactory = mod.createToolPolicyEditor;
      mount(_toolPolicyEditorFactory);
    }).catch((err) => {
      host.replaceChildren(el('p', { class: 'form-err', role: 'alert' }, err?.message || 'Could not load tool policy editor.'));
    });
  };
  if (activeToolPolicyEditor) activeToolPolicyEditor.requestDiscard(open);
  else open();
}

async function viewTools(main) {
  const { tools } = await api('/api/v1/policy/tools');
  const expandHost = el('div', {});
  const hdr = await activityHeader('Tool policy (overlay) edits per day.', [
    { key: 'a', label: 'Policy edits', match: ['policy.overlay.edit'] },
  ]);
  main.append(
    headingWithTip('h1', 'Tools', 'Choose who sees each tool and which inputs they can change.'),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Tools and their policies'),
      tools.length
        ? dataTable(
            [{ label: '', w: '1%' }, 'Tool', 'Visible to', { label: 'Governed inputs', num: true }, 'Watermark', { label: 'Policy', num: true }, { label: 'Actions', w: '1%' }],
            tools.map((t) => toolPolicyRow(t, expandHost)))
        : el('p', { class: 'empty' }, 'No tools found. Mount a brand pack with tools to govern them here.')),
    expandHost,
  );
}

// ── catalog providers (plans/17) ────────────────────────────────────────────
// Federated third-party sources. Credentials are write-only: the console sends
// a secret once and only ever renders the fingerprint that comes back.
function providerStatusChip(p) {
  if (!p.enabled) return el('span', { class: 'status expired' }, 'disabled');
  if (p.state.lastError) return el('span', { class: 'status revoked' }, 'error');
  return el('span', { class: 'status live' }, 'enabled');
}

function providerRow(p, panels) {
  const guidedOAuth = p.kind === 'gdrive' && p.guidedSetupAvailable;
  const err = errSpan();
  const busy = (btn, fn, done) => async () => {
    err.textContent = '';
    btn.disabled = true;
    try { await fn(); if (done) toast(done); route(); } catch (e) { err.textContent = e.message; btn.disabled = false; }
  };
  const syncBtn = el('button', {}, 'Sync');
  syncBtn.onclick = busy(syncBtn, () => api(`/api/v1/catalog/providers/${p.id}/sync`, { method: 'POST' }), `Synced ${p.label}`);
  const toggleBtn = el('button', { class: p.enabled ? 'danger' : '' }, p.enabled ? 'Disable' : 'Enable');
  toggleBtn.onclick = busy(toggleBtn, () => api(`/api/v1/catalog/providers/${p.id}/${p.enabled ? 'disable' : 'enable'}`, { method: 'POST' }), p.enabled ? `Disabled ${p.label}` : `Enabled ${p.label}`);
  const keyBtn = el('button', { onclick: () => panels.showCredential(p) }, p.credential ? 'Replace key' : 'Set key');
  const tagsBtn = el('button', { onclick: () => panels.showTags(p) }, 'Tags');

  // Two-click arm/confirm delete, disabled-only server-side anyway.
  const delBtn = armConfirmButton({ class: 'danger' }, 'Delete', 'Really delete?', async (disarm) => {
    err.textContent = '';
    delBtn.disabled = true;
    try { await api(`/api/v1/catalog/providers/${p.id}`, { method: 'DELETE' }); toast(`Deleted ${p.label}`); route(); }
    catch (e) { err.textContent = e.message; delBtn.disabled = false; disarm(); }
  });

  const managed = p.managedBy === 'config';
  return el('tr', {},
    el('td', {}, el('div', {}, p.label, managed ? el('span', { class: 'muted' }, ' [config]') : null),
      el('div', { class: 'muted mono' }, p.id)),
    el('td', {}, p.kind),
    el('td', {}, providerStatusChip(p), p.state.lastError ? el('div', { class: 'muted', title: p.state.lastError }, el('span', { class: 'trunc' }, p.state.lastError)) : null),
    el('td', { class: 'num' }, fmt(p.state.assetCount)),
    el('td', {}, when(p.state.lastSyncAt)),
    el('td', { class: 'mono' }, p.credential ? p.credential.fingerprint : '—',
      // Expiry chip (plans/36 §2): the operator stated the vendor's schedule,
      // so the row says it before a failing sync has to.
      typeof p.credential?.expiresInDays === 'number' && p.credential.expiresInDays <= 14
        ? el('span', { class: 'chip', style: 'margin-left:6px' },
            p.credential.expiresInDays <= 0 ? 'cred EXPIRED' : `expires in ${p.credential.expiresInDays}d`)
        : null),
    el('td', {}, managed
      ? el('div', { class: 'lc-actions' }, el('span', { class: 'muted' }, 'via instance.json'),
          canAction('catalog.provider.manage') ? tagsBtn : null)
      : el('div', { class: 'lc-actions' },
          canAction('catalog.provider.manage') ? tagsBtn : null,
          canAction('catalog.provider.manage') ? syncBtn : null,
          guidedOAuth && canAction('catalog.provider.manage') ? el('button', { onclick: () => panels.showGuided(p) }, p.enabled ? 'Review setup' : 'Continue setup') : null,
          canAction('catalog.provider.credential') ? (guidedOAuth ? (p.enabled ? toggleBtn : null) : [keyBtn, toggleBtn]) : null,
          canAction('catalog.provider.manage') ? delBtn : null), err));
}

// The supported integrations, rendered as connect cards. `kind` is the exact
// provider kind the endpoints already accept; the copy + options hint are UI
// only. Mock is the dev source. (Was a single generic 'kind' dropdown.)
// Ordering + naming are deliberate: open and sovereign options lead, protocol
// names over vendor names (the drivers already speak the open protocol — the
// git driver is any git host, the s3 driver is any SigV4 store). Proprietary
// SaaS sources follow, plainly labelled.
// `unconfirmed` names what a driver still takes from the vendor's documentation and
// recorded fixtures, never from a live service. Remove it only when that kind's guide
// drops its "Not yet confirmed live" note; tests/provider-config-contract.test.ts holds
// the list to the maintainer runbooks.
const PROVIDER_INTEGRATIONS = [
  { kind: 'git', name: 'Git repository', blurb: 'Sync design assets from any git host (Forgejo, Gitea, GitLab, Codeberg, GitHub) through a repository manifest.', options: '{"rawBase": "https://git.your-host.example/org/brand/raw/branch/main", "manifestPath": "lolly-catalog.json"}' },
  { kind: 's3', name: 'S3-compatible storage', blurb: 'A bucket from any S3-compatible object store: MinIO, Ceph, Garage, Mulga Spinifex S3 or a public cloud.', options: '{"bucket": "…", "prefix": "brand/", "endpoint": "https://s3.your-host.example", "region": "us-east-1"}' },
  { kind: 'webdav', name: 'WebDAV storage', unconfirmed: 'paths and property names', blurb: 'Any WebDAV server you run, such as Nextcloud, ownCloud or Apache mod_dav. Read-only.', options: '{"baseUrl": "https://cloud.your-host.example", "flavor": "nextcloud", "root": "Brand"}' },
  { kind: 'penpot', name: 'Penpot', unconfirmed: 'command and field names', blurb: 'Open, self-hostable design tool. The design system reads your DTCG tokens from Penpot, and boards import as catalog media.', options: '{"baseUrl": "https://design.your-host.example", "teamId": "…"}', mapping: '{"typeMap": {"tokens": "tokens", "board": "image"}, "defaultType": "image"}' },
  { kind: 'gdrive', name: 'Google Drive', blurb: 'Pull a shared Drive folder into the catalog.', options: '{"folderId": "…"}' },
  { kind: 'dropbox', name: 'Dropbox', blurb: 'Mirror a Dropbox folder of approved assets.', options: '{"path": "/Brand"}' },
  { kind: 'o365', name: 'Microsoft 365 / SharePoint', blurb: 'Read a SharePoint library or OneDrive path.', options: '{"driveId": "…", "itemPath": "Brand/Approved"}' },
  { kind: 'brandfolder', name: 'Brandfolder', blurb: 'Connect a Brandfolder DAM as a read-only source.', options: '{"brandfolderId": "…"}' },
  { kind: 'optimizely-cmp', name: 'Optimizely CMP', unconfirmed: 'endpoints and field names', blurb: 'Optimizely CMP web DAM. Read-only, with optional publishing of Lolly-made media back out.', options: '{"publish": true}' },
  { kind: 'imagerelay', name: 'Image Relay', unconfirmed: 'endpoints and field names', blurb: 'Image Relay DAM. Read-only, with the exit path (materialize → cut over) for off-boarding.', options: '{"folderId": "…", "recursive": true}' },
  { kind: 'canto', name: 'Canto', unconfirmed: 'endpoints and field names', blurb: 'Canto DAM. Read-only, with the exit path (materialize → cut over) for off-boarding.', options: '{"tenant": "acme", "approvedStates": ["approved"]}' },
  { kind: 'acquia-dam', name: 'Acquia DAM / Widen', unconfirmed: 'endpoints and field names', blurb: 'The Widen enterprise DAM. Read-only, with native release and expiry dates and approval.', options: '{"query": "…", "approvedStatuses": ["active"]}' },
  { kind: 'intelligencebank', name: 'IntelligenceBank', unconfirmed: 'endpoints and field names', blurb: 'IntelligenceBank over the v3 Graph API. Read-only, with the exit path for off-boarding.', options: '{"platformUrl": "https://acme.intelligencebank.com", "approvedStates": ["Approved"]}' },
  { kind: 'cloudinary', name: 'Cloudinary', unconfirmed: 'access, metadata and file fidelity', blurb: 'Read a shared media library by stable asset ID. Original downloads stay behind Work access checks.', options: '{"cloudName": "your-cloud", "assetFolder": "Brand/Approved", "region": "us"}' },
  { kind: 'orange-logic', name: 'Orange Logic', unconfirmed: 'fields, sign-in and storage hosts', blurb: 'Search an organisation DAM and use permitted renditions. Protected originals require a separate API.', options: '{"baseUrl": "https://dam.your-host.example", "query": "ParentFolderIdentifier:APPROVED", "formats": ["TR1", "WebHigh"]}' },
  { kind: 'mock', name: 'Mock (dev)', blurb: 'A synthetic in-memory source for local development.', options: '{}' },
];

// ── Brand pages ─ one public address for a design system. The console lists what is
//    published and takes a page down. A folder is made elsewhere (Lolly, the CLI) and
//    arrives here finished, so this view has no editor and no publish form.
const BRAND_PAGE_STATE = {
  live: ['live', 'Live'], pending: ['review', 'Waiting for approval'], superseded: ['', 'Replaced'], unpublished: ['revoked', 'Unpublished'],
  rejected: ['revoked', 'Rejected'], withdrawn: ['', 'Withdrawn'], failed: ['revoked', 'Did not finish'], staged: ['review', 'Storing'], none: ['', 'Not published'],
};
const brandPageChip = (state) => {
  const [cls, label] = BRAND_PAGE_STATE[state] ?? ['', state];
  return el('span', { class: `status ${cls}`.trim() }, label);
};
const newTabLink = (href, label, attrs = {}) => el('a', { href, target: '_blank', rel: 'noopener noreferrer', ...attrs }, label);

/** What to check on the owner's own account before relying on a source, or null. */
const providerUnconfirmed = (integration) => integration.unconfirmed
  ? el('p', { class: 'connect-unconfirmed' }, el('strong', {}, 'Check on your account first.'), ` Not yet confirmed live: ${integration.unconfirmed}. `,
      newTabLink(resolveDocHref('provider-tenant-check'), 'How to check', { 'aria-label': `How to check ${integration.name} on your account` }))
  : null;

function brandPageHistory(page) {
  const body = el('div', { class: 'bp-history' }, el('p', { class: 'muted' }, 'Loading…'));
  let loaded = false;
  const details = el('details', { class: 'bp-details', ontoggle: async () => {
    if (!details.open || loaded) return;
    loaded = true;
    try {
      const { revisions } = await api(`/api/v1/brand-pages/${encodeURIComponent(page.slug)}/revisions`);
      body.replaceChildren(...revisions.map((row) => el('div', { class: 'bp-revision' },
        el('div', { class: 'bp-revision-main' },
          el('strong', {}, `Revision ${row.n}`), brandPageChip(row.state),
          row.preview ? newTabLink(row.preview, 'Preview', { class: 'link-btn', 'aria-label': `Preview revision ${row.n} of ${page.name}` }) : el('span', { class: 'muted' }, 'Files removed')),
        el('div', { class: 'bp-revision-meta muted' },
          `${row.publishedByName ?? row.publishedBy} · ${relTime(row.createdAt)} · ${row.fileCount} files · ${fmtBytes(row.size)}`),
        el('div', { class: 'mono bp-digest' }, `SHA-256 ${row.digest}`))));
    } catch (e) { body.replaceChildren(el('p', { class: 'form-err', role: 'status' }, e.message)); loaded = false; }
  } }, el('summary', {}, 'History'), body);
  return details;
}

function brandPageCard(page) {
  const err = errSpan();
  const live = page.state === 'live';
  const preview = page.revision?.preview;
  const removeFiles = el('input', { type: 'checkbox', id: `bp-remove-${page.slug}` });
  const actions = el('div', { class: 'bp-actions' },
    live ? newTabLink(page.url, 'Open', { class: 'btn', 'aria-label': `Open the public page for ${page.name}` }) : null,
    preview ? newTabLink(preview, 'Preview', { class: 'btn', 'aria-label': `Preview ${page.name}` }) : null);
  const takeDown = live ? el('div', { class: 'bp-takedown' },
    el('label', { class: 'bp-remove', for: removeFiles.id }, removeFiles, 'Also remove its files'),
    armConfirmButton({ class: 'danger', 'aria-label': `Unpublish ${page.name}` }, 'Unpublish', 'Really unpublish?', async (disarm) => {
      err.textContent = '';
      try {
        await api(`/api/v1/brand-pages/${encodeURIComponent(page.slug)}/unpublish`, { method: 'POST', body: { removeFiles: removeFiles.checked } });
        toast(`Unpublished ${page.name}`);
        route();
      } catch (e) { err.textContent = e.message; disarm(); }
    })) : null;
  return el('div', { class: 'bp-card' },
    el('div', { class: page.logo ? 'bp-art' : 'bp-art bp-art-empty' }, page.logo ? el('img', { src: page.logo, alt: '', loading: 'lazy' }) : el('span', { class: 'muted' }, 'No logo')),
    el('div', { class: 'bp-body' },
      el('div', { class: 'bp-head' },
        el('h3', { class: 'flush' }, page.name),
        brandPageChip(page.state)),
      live ? el('p', { class: 'bp-url' }, newTabLink(page.url, page.url, { class: 'link-btn' })) : el('p', { class: 'mono' }, `/brand/${page.slug}/`),
      el('p', { class: 'muted' }, page.state === 'unpublished'
        ? `Unpublished ${relTime(page.unpublishedAt)}${page.unpublishedByName ? ` by ${page.unpublishedByName}` : ''}. Its address answers 410.`
        : page.revision ? `Revision ${page.revision.n} · ${page.revision.fileCount} files · ${fmtBytes(page.revision.size)} · ${relTime(page.revision.liveAt ?? page.revision.createdAt)}` : ''),
      page.pending && page.state === 'live' ? el('p', { class: 'muted' }, `Revision ${page.pending} is waiting for approval.`) : null,
      el('div', { class: 'bp-foot' }, actions, takeDown),
      err,
      brandPageHistory(page)));
}

async function viewBrandPages(main) {
  let answer;
  try { answer = await api('/api/v1/brand-pages'); }
  catch (e) {
    if (e.status !== 404) throw e;
    main.append(el('h1', {}, 'Brand pages'), el('div', { class: 'card stack' },
      el('h2', { class: 'flush' }, 'Brand pages are off'),
      el('p', {}, 'A brand page puts one design system at a public address, for people and for agents.'),
      el('p', { class: 'sub' }, 'Turn this on with brandPages.enabled in the instance config. A published page is public even when this instance needs a sign-in.')));
    return;
  }
  const { pages, limits, approvalChain } = answer;
  main.append(el('h1', {}, 'Brand pages'), el('div', { class: 'card stack' },
    el('div', { class: 'list-bar' },
      headingWithTip('h2', 'Published pages', [
        'Each page is public, even when this instance needs a sign-in. Anyone can read its files and its read-only MCP endpoint.',
        ...(approvalChain ? ['A new revision goes live when its approval chain approves it.'] : []),
      ]),
      el('span', { class: 'muted' }, `${fmtBytes(limits.usedBytes) || '0 B'} of ${fmtBytes(limits.instanceBudgetBytes)} used`)),
    pages.length
      ? el('div', { class: 'bp-list' }, ...pages.map(brandPageCard))
      : el('p', { class: 'empty' }, 'No brand pages yet.'),
    el('details', { class: 'bp-details' },
      el('summary', {}, 'Publish a page'),
      el('p', {}, 'Make the folder in Lolly, then send it to this instance.'),
      el('pre', { class: 'mono bp-command' }, 'lolly system publish --out ./brand-page\nlw brand-pages publish ./brand-page'))));
}

async function viewProviders(main, params = new URLSearchParams()) {
  const [{ providers }, setup] = await Promise.all([api('/api/v1/catalog/providers'), api('/api/v1/catalog/providers/setup')]);
  const panelHost = el('div', {});
  const openPanel = (render) => {
    const open = () => { activeToolPolicyEditor?.dispose(); activeToolPolicyEditor = null; render(); };
    if (activeToolPolicyEditor) activeToolPolicyEditor.requestDiscard(open); else open();
  };

  // Write-only credential panel: secret in, fingerprint + health out.
  const showCredential = (p) => openPanel(() => {
    const secretInput = el('input', { type: 'password', autocomplete: 'off', placeholder: 'API key / token' });
    // Operator-stated expiry (plans/36 §2) — the vendor's schedule, optional.
    const expiresInput = el('input', { type: 'date', 'aria-label': 'Credential expiry (optional)' });
    const status = errSpan();
    const saveBtn = el('button', { class: 'primary', onclick: async () => {
      if (!secretInput.value) { status.textContent = 'Enter the secret first.'; return; }
      status.textContent = '';
      saveBtn.disabled = true;
      try {
        const r = await api(`/api/v1/catalog/providers/${p.id}/credential`, { method: 'PUT', body: { secret: secretInput.value, ...(expiresInput.value ? { expiresAt: expiresInput.value } : {}) } });
        secretInput.value = '';
        status.textContent = `Stored (${r.fingerprint}). Health ok.`;
        setTimeout(route, 900);
      } catch (e) { status.textContent = e.message; saveBtn.disabled = false; }
    } }, 'Verify & store');
    panelHost.replaceChildren(el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        headingWithTip('h2', `Credential: ${p.label}`,
          'The key is verified against the provider and sealed at rest. Only its fingerprint is shown again. Replacing it runs the same check first.'),
        el('button', { onclick: () => panelHost.replaceChildren() }, 'Close')),
      el('div', { class: 'formrow' },
        field('Secret', secretInput),
        field('Expires (optional)', expiresInput)),
      el('p', {}, saveBtn),
      status));
    secretInput.focus();
    scrollIntoViewMotionSafe(panelHost);
  });
  const showGuided = (p, outcome) => openPanel(() => {
    const descriptor = setup.providers.find(provider => provider.kind === p.kind);
    if (!descriptor || descriptor.authKind !== 'oauth') return;
    const close = () => {
      activeToolPolicyEditor?.dispose(); activeToolPolicyEditor = null; panelHost.replaceChildren();
      history.replaceState(null, '', '#/providers'); void route();
    };
    activeToolPolicyEditor = createOAuthProviderSetup(descriptor, { el, field, api, existing: p.id ? p : undefined,
      oauth: setup.oauth, outcome, canStoreCredentials: canAction('catalog.provider.credential'), credentialStorageAvailable: setup.credentialStorageAvailable,
      onClose: close, onSaved: () => toast('Source synced and enabled'),
    });
    panelHost.replaceChildren(activeToolPolicyEditor.element);
    scrollIntoViewMotionSafe(panelHost);
    panelHost.querySelector('h2').focus({ preventScroll: true });
  });
  // Hidden tags for one provider (plan 299): the same panel the Catalog view
  // opens for the whole instance, scoped to this provider's assets.
  const showTags = (p) => openPanel(() => {
    const panel = createTagPanel(`provider:${p.id}`, { el, field, api, toast, onClose: () => panelHost.replaceChildren() });
    panelHost.replaceChildren(panel.element);
    scrollIntoViewMotionSafe(panelHost);
    panel.focus();
    void panel.load();
  });
  const panels = { showCredential, showGuided, showTags };

  // Configure → test (dry-run preview, nothing persisted) → create, prefilled
  // for the integration the admin picked. This is exactly the old add-form logic
  // — the only change is the kind is fixed by the card, not chosen in a dropdown.
  const showConnect = (integration) => {
    if (setup.providers.find(provider => provider.kind === integration.kind)?.authKind === 'oauth') return showGuided(integration);
    openPanel(() => {
    const descriptor = setup.providers.find(provider => provider.kind === integration.kind);
    if (descriptor) {
      const close = () => { activeToolPolicyEditor?.dispose(); activeToolPolicyEditor = null; panelHost.replaceChildren(); void route(); };
      activeToolPolicyEditor = createProviderSetup(descriptor, { el, field, api,
        canStoreCredentials: canAction('catalog.provider.credential'), credentialStorageAvailable: setup.credentialStorageAvailable,
        onClose: close, onSaved: () => toast('Source synced and enabled'),
      });
      panelHost.replaceChildren(activeToolPolicyEditor.element);
      scrollIntoViewMotionSafe(panelHost);
      panelHost.querySelector('h2').focus({ preventScroll: true });
      return;
    }
    const idInput = el('input', { placeholder: 'brand-dam (lowercase slug)' });
    const labelInput = el('input', { value: integration.name, placeholder: integration.name });
    const optionsInput = el('textarea', { rows: 2, placeholder: integration.options });
    // Mapping is how a source's native types land in the catalog (e.g. Penpot's
    // tokens → the `tokens` type). Prefilled from the card when it ships a default.
    const mappingInput = el('textarea', { rows: 2, placeholder: '{"defaultType": "image", "typeMap": {"Color": "palette"}}' });
    if (integration.mapping) mappingInput.value = integration.mapping;
    const exposureInput = el('textarea', { rows: 2, placeholder: '{"groups": ["design"], "requireApproved": true}' });
    const secretInput = el('input', { type: 'password', autocomplete: 'off', placeholder: integration.kind === 'mock' ? 'not required for mock' : 'secret (used for the test, not stored)' });
    const addErr = errSpan();
    const testResult = el('div', {});
    const parseJson = (input, name) => {
      if (!input.value.trim()) return {};
      try { return JSON.parse(input.value); } catch { throw new Error(`${name} is not valid JSON`); }
    };
    const bodyOf = () => ({
      kind: integration.kind, label: labelInput.value || idInput.value,
      options: parseJson(optionsInput, 'Options'), mapping: parseJson(mappingInput, 'Mapping'), exposure: parseJson(exposureInput, 'Exposure'),
    });
    const testBtn = el('button', { onclick: async () => {
      addErr.textContent = '';
      testResult.replaceChildren();
      testBtn.disabled = true;
      try {
        const r = await api('/api/v1/catalog/providers/preview', { method: 'POST', body: { ...bodyOf(), secret: secretInput.value || undefined } });
        // A tenant that answers the health check but fails the listing is a
        // FAILURE here, not "connection ok with an empty sample": sampleError
        // carries the driver's own live-verify message, and dropping it is the
        // one thing this dry run exists to prevent. skipped/notes ride along
        // for the same reason - a source that maps 0 of 100 must say so.
        const fail = !r.health.ok || r.sampleError;
        const detail = r.health.ok ? r.sampleError : (r.health.detail ?? '');
        const notes = [
          ...(r.excludedByExposure ? [`${r.excludedByExposure} asset(s) excluded by the exposure slice`] : []),
          ...(r.skipped ? [`${r.skipped} record(s) skipped - the driver could not map them`] : []),
          ...(r.notes ?? []),
        ];
        testResult.replaceChildren(fail
          ? el('div', {},
              el('p', {}, el('span', { class: 'status revoked' }, 'failed'), ` ${detail ?? ''}`),
              ...notes.map((n) => el('p', { class: 'muted' }, n)))
          : el('div', {},
              el('p', {}, el('span', { class: 'status live' }, 'connection ok'), ` Sample of ${r.sample.length} mapped asset${r.sample.length === 1 ? '' : 's'}:`),
              el('ul', {}, ...r.sample.map((s) => el('li', {}, `${s.name} `, el('span', { class: 'muted' }, `(${s.type}${s.tags?.length ? ` · ${s.tags.join(', ')}` : ''})`)))),
              ...notes.map((n) => el('p', { class: 'muted' }, n))));
      } catch (e) { addErr.textContent = e.message; }
      testBtn.disabled = false;
    } }, 'Test connection');
    const createBtn = el('button', { class: 'primary', onclick: async () => {
      addErr.textContent = '';
      createBtn.disabled = true;
      try {
        await api('/api/v1/catalog/providers', { method: 'POST', body: { id: idInput.value.trim(), ...bodyOf() } });
        route();
      } catch (e) { addErr.textContent = e.message; createBtn.disabled = false; }
    } }, 'Create source');

    panelHost.replaceChildren(el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        headingWithTip('h2', `Connect ${integration.name}`,
          'Test the connection first. The test checks the key and previews how assets will map, and saves nothing. A new source starts disabled: set a key on its row, then enable.'),
        el('button', { onclick: () => panelHost.replaceChildren() }, 'Close')),
      providerUnconfirmed(integration),
      el('div', { class: 'formrow' },
        field('Id', idInput),
        field('Label', labelInput)),
      el('div', { class: 'formrow' },
        field('Options (JSON)', optionsInput),
        field(integration.kind === 'mock' ? 'Secret (optional)' : 'Secret for test', secretInput)),
      el('details', { class: 'compose-section' },
        el('summary', {}, el('span', { class: 'section-h' }, 'Advanced mapping & exposure (JSON)')),
        el('div', { class: 'formrow' },
          field('Mapping (JSON)', mappingInput),
          field('Exposure (JSON)', exposureInput))),
      el('p', {}, testBtn, ' ', createBtn),
      addErr,
      testResult));
    idInput.focus();
    scrollIntoViewMotionSafe(panelHost);
    });
  };

  const connectGrid = el('div', { class: 'grid connect-grid' },
    ...PROVIDER_INTEGRATIONS.map((intg) => el('div', { class: 'card connect-card' },
      el('div', { class: 'connect-card-body' },
        el('div', { class: 'connect-name' }, intg.name),
        el('div', { class: 'connect-kind mono' }, intg.kind),
        el('p', { class: 'connect-blurb' }, intg.blurb),
        providerUnconfirmed(intg)),
      canAction('catalog.provider.manage') ? el('button', { onclick: () => showConnect(intg) }, setup.providers.some(provider => provider.kind === intg.kind) ? 'Guided connection' : 'Connect') : null)));

  // Search-and-import (plans/30 §3.1): live-search the enabled sources and import a
  // single result into the catalog as an instance-owned snapshot. The curation gate —
  // experimentation stays upstream (e.g. in Penpot), only picked assets land here.
  const searchImportPanel = () => {
    const qInput = el('input', { placeholder: 'Search connected sources' });
    const out = el('div', {});
    const status = errSpan();
    const run = async () => {
      const q = qInput.value.trim();
      if (!q) return;
      status.textContent = '';
      out.replaceChildren(el('p', { class: 'sub' }, 'Searching…'));
      try {
        const r = await api(`/api/v1/catalog/search?q=${encodeURIComponent(q)}&limit=30`);
        const rows = (r.results ?? []).filter((a) => a.provider);
        if (!rows.length) {
          out.replaceChildren(el('p', { class: 'muted' }, 'No importable source results.'));
        } else {
          out.replaceChildren(el('ul', { class: 'stack flush' }, ...rows.map((a) => {
            const remoteId = a.id.slice(`ext/${a.provider}/`.length);
            const importBtn = el('button', { onclick: async () => {
              importBtn.disabled = true; status.textContent = '';
              try {
                const res = await api(`/api/v1/catalog/providers/${a.provider}/import`, { method: 'POST', body: { remoteId } });
                importBtn.replaceWith(el('span', { class: 'status live' }, `imported → ${res.imported.id}`));
              } catch (e) { importBtn.disabled = false; status.textContent = e.message; }
            } }, 'Import');
            return el('li', { class: 'list-bar' },
              el('span', {}, `${a.name} `, el('span', { class: 'muted mono' }, `${a.type} · ${a.provider}`)),
              importBtn);
          })));
        }
        if (r.providersUnavailable?.length) status.textContent = `Some sources didn’t respond: ${r.providersUnavailable.join(', ')}`;
      } catch (e) { out.replaceChildren(); status.textContent = e.message; }
    };
    qInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') run(); });
    return el('div', { class: 'card stack' },
      headingWithTip('h2', 'Search & import', 'Search connected sources and import a result into the catalog as a copy this instance owns.'),
      el('div', { class: 'form-inline' }, field('Query', qInput), el('button', { class: 'primary', onclick: run }, 'Search')),
      out, status);
  };

  const enabled = providers.filter((p) => p.enabled).length;
  const errored = providers.filter((p) => p.state?.lastError).length;
  const assets = providers.reduce((a, p) => a + (p.state?.assetCount ?? 0), 0);
  const hdr = await activityHeader('Provider configuration changes and sync runs per day.', [
    { key: 'a', label: 'Config changes', match: ['catalog.provider.create', 'catalog.provider.update', 'catalog.provider.delete', 'catalog.provider.enable', 'catalog.provider.disable', 'catalog.provider.credential'] },
    { key: 'b', label: 'Syncs', match: ['catalog.provider.sync', 'catalog.provider.preview'] },
  ]);
  const connections = el('details', { class: 'card provider-connect', open: providers.length ? null : 'true' },
    el('summary', {}, 'Connect an asset source'), connectGrid);
  const connectAction = canAction('catalog.provider.manage') ? el('button', { class: 'primary page-action', type: 'button', onclick: () => {
    connections.open = true; scrollIntoViewMotionSafe(connections); connections.querySelector('button')?.focus();
  } }, navIcon('providers'), 'Connect a source') : null;
  main.append(...[
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'Asset sources', 'Connect asset libraries and manage what your workspace can use.'),
      connectAction),
    ...(hdr ? [hdr] : []),
    providers.length
      ? el('div', { class: 'grid tiles' },
          tile('Sources', fmt(providers.length)),
          tile('Enabled', fmt(enabled)),
          tile('Errored', fmt(errored)),
          tile('Assets synced', fmt(assets)))
      : null,
    panelHost,
    el('div', { class: 'card stack' },
      el('h2', {}, 'Configured sources'),
      providers.length
        ? dataTable(
            ['Provider', 'Kind', { label: 'Status', sort: false }, { label: 'Assets', num: true }, { label: 'Last sync', sort: false }, { label: 'Credential', sort: false }, { label: 'Actions', w: '300px', sort: false }],
            providers.map((p) => providerRow(p, panels)), { sortable: true })
        : el('p', { class: 'empty' }, 'No sources connected yet. Connect an asset source below to make its approved assets available in Lolly.')),
    connections,
    el('details', { class: 'card provider-search' }, el('summary', {}, 'Search connected sources & import'), searchImportPanel()),
  ].filter(node => node !== null));
  const resumed = providers.find(provider => provider.id === params.get('setup'));
  if (resumed?.kind === 'gdrive' && resumed.guidedSetupAvailable && canAction('catalog.provider.manage')) showGuided(resumed, params.get('oauth'));
  else if (params.has('oauth')) panelHost.replaceChildren(el('p', { role: 'status' }, 'Provider consent was not completed. Sign in as the connecting owner and continue setup from the saved source row.'));
}

// ── approvals ─────────────────────────────────────────────────────────────
/** State token: one visual language for the whole column — every state is a
 *  status-dot + label, never colour alone. approved=good, rejected=critical,
 *  in-progress=accent, withdrawn=muted. */
function stateChip(state) {
  const [cls, label] = state === 'approved' ? ['live', 'approved']
    : state === 'rejected' ? ['revoked', 'rejected']
    : state === 'withdrawn' ? ['', 'withdrawn']
    : state === 'waiting_for_proof' ? ['warn', 'waiting for preview']
    : state === 'changes_requested' ? ['warn', 'changes requested']
    : state === 'submitted' ? ['review', 'submitted']
    : ['review', 'in review'];
  return el('span', { class: `status ${cls}`.trim() }, label);
}

// Compact relative time ("3h ago"), falling back to an absolute stamp past a
// month so old approvals still read exactly.
function relTime(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 45) return 'just now';
  const m = s / 60; if (m < 60) return `${Math.round(m)}m ago`;
  const h = m / 60; if (h < 24) return `${Math.round(h)}h ago`;
  const d = h / 24; if (d < 30) return `${Math.round(d)}d ago`;
  return when(iso);
}

// A step's clearance rule as a legible badge: any → 'Any one approves',
// {quorum:n} → 'Any n approve', all → 'All approve'.
function ruleLabel(rule) {
  if (rule === 'all') return 'All approve';
  if (rule && typeof rule === 'object' && rule.quorum) return `Any ${rule.quorum} approve`;
  return 'Any one approves';
}

// The full ordered step list, tolerating an older payload that only carried the
// current step (so the console never crashes mid-deploy).
function stepsOf(a) {
  if (Array.isArray(a.steps) && a.steps.length) return a.steps;
  const n = Math.max(1, a.stepCount || 1);
  return Array.from({ length: n }, (_, i) => ({
    name: i === a.stepIndex ? (a.stepName || `Step ${i + 1}`) : `Step ${i + 1}`,
    rule: i === a.stepIndex ? (a.stepRule ?? 'any') : 'any',
    groups: [],
  }));
}

// Per-node state derived from the approval's position + terminal state. Status
// colours (done/rejected) express STATE, never brand; the current-node ring is
// the only accent (wayfinding chrome).
function nodeState(a, i) {
  if (a.state === 'rejected') {
    const rej = [...a.actions].reverse().find((x) => x.action === 'reject');
    const at = rej ? rej.step : a.stepIndex;
    return i === at ? 'rejected' : i < at ? 'done' : 'unreached';
  }
  if (a.state === 'approved') return 'done';
  if (a.state === 'withdrawn') return i < a.stepIndex ? 'done' : i === a.stepIndex ? 'frozen' : 'unreached';
  // in-progress (submitted / in_review)
  return i < a.stepIndex ? 'done' : i === a.stepIndex ? 'current' : 'pending';
}

// A ~26px circular marker: ✓ for done, × for rejected, the ordinal otherwise.
function stepMarker(state, ordinal) {
  const svg = el('svg:svg', { class: `smark smark-${state}`, viewBox: '0 0 26 26', width: 26, height: 26, 'aria-hidden': 'true' });
  svg.append(el('circle:svg', { class: 'smark-ring', cx: 13, cy: 13, r: 11 }));
  if (state === 'done') svg.append(el('path:svg', { class: 'smark-glyph', d: 'M7.5 13.5l3.4 3.4L18.5 9.3', fill: 'none' }));
  else if (state === 'rejected') svg.append(el('path:svg', { class: 'smark-glyph', d: 'M9 9l8 8M17 9l-8 8', fill: 'none' }));
  else svg.append(el('text:svg', { class: 'smark-num', x: 13, y: 17, 'text-anchor': 'middle' }, String(ordinal)));
  return svg;
}

// One quote block per act on a node — rejection reasons are prominent (they
// drive the redo); approve notes are muted.
function actQuote(x) {
  return el('div', { class: `step-act${x.action === 'reject' ? ' reject' : ''}` },
    el('div', { class: 'step-act-who' },
      el('strong', {}, x.action === 'reject' ? 'Rejected' : 'Approved'),
      ' by ', x.actorName ?? x.actor,
      x.at ? el('span', { class: 'muted' }, ' · ', relTime(x.at)) : null),
    x.comment ? el('blockquote', { class: 'step-quote' }, x.comment) : null);
}

// A single stepper node.
function renderStep(a, i, { actionable }) {
  const step = stepsOf(a)[i];
  const st = nodeState(a, i);
  // A withdrawal is shown on the terminal cap, not on the step it froze.
  const acts = (a.actions || []).filter((x) => x.step === i && x.action !== 'withdraw');
  const approvedCount = new Set(acts.filter((x) => x.action === 'approve').map((x) => x.actor)).size;
  const quorum = step.rule && typeof step.rule === 'object' ? step.rule.quorum : null;
  // People read group names; the raw ids stay in the title attribute.
  const groupIds = (step.groups || []).join(', ');
  const groups = (step.groups || []).map(groupLabel).join(', ');
  const aria = `Step ${i + 1} of ${stepsOf(a).length}, ${step.name}, ${st}` + (groups ? `, ${groups}` : '');

  const body = el('div', { class: 'step-body' },
    el('div', { class: 'step-name' }, step.name,
      st === 'current' && actionable ? el('span', { class: 'turn-badge' }, 'Your turn') : null),
    el('div', { class: 'step-sub' },
      groups ? el('span', { class: 'muted', title: groupIds }, groups) : null,
      el('span', { class: 'rule-badge' }, ruleLabel(step.rule)),
      quorum ? el('span', { class: 'muted' }, `${approvedCount} of ${quorum} approved`) : null),
    // Who acted, with comments, on this node.
    ...acts.map(actQuote),
    // Current, in-progress node on a request card: who we're waiting on.
    st === 'current' && !actionable && groups ? el('div', { class: 'step-wait muted', title: groupIds }, `Waiting on ${groups}`) : null,
    // Routing targets pinged for the current step (nomination = routing, not exclusivity).
    st === 'current' && a.nomineeNames?.length ? el('div', { class: 'step-routed muted' }, `routed to: ${a.nomineeNames.join(', ')}`) : null,
  );

  return el('li', { class: `step ${st}`, 'aria-label': aria, ...(st === 'current' ? { 'aria-current': 'step' } : {}) },
    el('div', { class: 'step-rail' }, stepMarker(st, i + 1)),
    body);
}

// Shared horizontal stepper used identically in both sections. Approved and
// withdrawn append a terminal cap; a rejected node is itself the terminus.
function renderStepper(a, opts) {
  const steps = stepsOf(a);
  const nodes = steps.map((_, i) => renderStep(a, i, opts));
  if (a.state === 'approved') {
    const final = [...(a.actions || [])].reverse().find((x) => x.action === 'approve');
    nodes.push(el('li', { class: 'step cap-done', 'aria-label': 'Approved' },
      el('div', { class: 'step-rail' }, stepMarker('done', '✓')),
      el('div', { class: 'step-body' },
        el('div', { class: 'step-name' }, 'Approved'),
        final ? el('div', { class: 'step-sub' }, el('span', { class: 'muted' }, `by ${final.actorName ?? final.actor}`)) : null)));
  } else if (a.state === 'withdrawn') {
    const by = [...(a.actions || [])].reverse().find((x) => x.action === 'withdraw');
    nodes.push(el('li', { class: 'step cap-withdrawn', 'aria-label': 'Withdrawn' },
      el('div', { class: 'step-rail' }, stepMarker('frozen', '–')),
      el('div', { class: 'step-body' }, el('div', { class: 'step-name muted' }, 'Withdrawn'),
        by ? el('div', { class: 'step-sub' }, el('span', { class: 'muted' }, `by ${by.actorName ?? by.actor}`)) : null)));
  }
  return el('ol', { class: 'stepper' }, ...nodes);
}

// Inbox footer. At rest the row is Approve then Reject (plus Request preview when
// no file is attached). Reject swaps the row for a reason field, Reject request
// and Cancel, because a rejection needs a reason. `review` is the export review's
// panel state: approving a file needs that panel to have loaded the file, because
// the token that proves it comes with the bytes.
function approvalFooter(a, review) {
  const err = errSpan();
  const fileless = namesToolOnly(a);
  const reason = el('input', {
    class: 'cmt', placeholder: 'Reason for rejecting', 'aria-label': 'Reason for rejecting',
    oninput: () => clearNeed(),
    onkeydown: (event) => {
      if (event.key === 'Enter') { event.preventDefault(); void reject(); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); showRest(true); }
    },
  });
  const clearNeed = () => { reason.classList.remove('need'); reason.removeAttribute('aria-invalid'); };
  // A success calls route(), which rebuilds this view and refreshes the rail count.
  const act = async (action, comment) => {
    err.textContent = '';
    try {
      await api(`/api/v1/approvals/${a.id}/act`, { method: 'POST', body: { action, comment: comment || undefined, ...(a.sourceReview ? { sourceFingerprint: a.sourceReview.fingerprint } : {}), ...(a.brandPage ? { brandPageDigest: a.brandPage.digest } : {}), ...(a.brandEdit ? { brandEditDigest: a.brandEdit.digest } : {}), ...(a.exportReview ? { artifactFingerprint: a.exportReview.fingerprint, ...(review?.token ? { reviewToken: review.token } : {}) } : {}) } });
      toast(action === 'approve' ? `Approved “${a.title}”` : `Rejected “${a.title}”`);
      route();
      return true;
    } catch (e) { err.textContent = e.message; return false; }
  };
  const approve = el('button', { type: 'button', class: fileless ? null : 'primary', onclick: () => act('approve') }, 'Approve');
  if (review) {
    approve.disabled = !review.token;
    review.onReady = () => { approve.disabled = false; };
    review.onRequestPreview = (prefill) => requestReason(prefill);
  }
  const rejectBtn = el('button', { type: 'button', onclick: () => showReason() }, 'Reject');
  const confirm = el('button', { type: 'button', class: 'danger', onclick: () => reject() }, 'Reject request');
  const cancel = el('button', { type: 'button', onclick: () => showRest(true) }, 'Cancel');
  const row = el('div', { class: 'appr-act' });
  let busy = false;
  const setBusy = (on) => {
    busy = on;
    confirm.disabled = on; cancel.disabled = on;
    if (on) confirm.setAttribute('aria-busy', 'true'); else confirm.removeAttribute('aria-busy');
  };
  const showRest = (focus) => {
    if (busy) return;
    reason.value = ''; clearNeed(); err.textContent = '';
    row.replaceChildren(approve, rejectBtn);
    if (focus) rejectBtn.focus();
  };
  const showReason = () => {
    err.textContent = '';
    row.replaceChildren(reason, confirm, cancel);
    reason.focus();
  };
  const requestReason = (prefill = '') => {
    if (busy) return;
    err.textContent = '';
    clearNeed();
    reason.value = prefill;
    const consequence = el('p', { class: 'muted flush' }, 'Rejecting closes this request. Ask the requester to submit a new review with the preview attached.');
    row.replaceChildren(consequence, reason, confirm, cancel);
    reason.focus();
  };
  const reject = async () => {
    if (busy) return;
    const text = reason.value.trim();
    if (!text) { reason.classList.add('need'); reason.setAttribute('aria-invalid', 'true'); err.textContent = 'Add a reason before rejecting.'; reason.focus(); return; }
    clearNeed();
    setBusy(true);
    if (!await act('reject', text)) { setBusy(false); reason.focus(); }
  };
  showRest(false);
  return { element: el('div', { class: 'appr-foot' }, row, err), requestReason };
}

// Object URLs for the files on screen, released when the view is built again.
let approvalFileUrls = [];
const ARTWORK_AUTOLOAD_BYTES = 16 * 1024 * 1024;

const hexOf = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

// Why an approved file holds no approval record, in plain words. Each ends with the
// same fact: the approved file is the file as reviewed.
const APPROVAL_NOT_RECORDED = {
  'opted-out': 'The requester chose not to record this approval in the file.',
  'not-offered': 'This approval is not recorded in the file.',
  'instance-off': 'This instance does not record approvals in files.',
  'no-signing-identity': 'This server has no signing identity, so the approval is not in the file.',
  'engine-unsupported': 'This server cannot record approvals in files yet.',
  'too-large': 'This file is too large to update, so the approval is not in the file.',
  'no-route': 'This format cannot carry the record yet, so the approval is not in the file.',
  'no-credential': 'The reviewed file has no Content Credentials to update, so the approval is not in the file.',
};

// One line on what this approval does to the file. "Recorded" appears only once the
// server has read the write back; before a decision it says what will be attempted.
function approvalRecordLine(a, x) {
  const record = x.credentialRecord;
  if (record?.state === 'recorded') return 'The approval is recorded in this file\'s Content Credentials: the approval id, the date and the reviewed digest.';
  if (record) return `${APPROVAL_NOT_RECORDED[record.reason] ?? 'The approval could not be recorded in the file.'} The approved file is the file as reviewed.`;
  if (a.state === 'approved' || a.state === 'rejected' || a.state === 'withdrawn') return null;
  if (x.recordInCredentials === true) return 'If approved, the file\'s Content Credentials record the approval id, the date and this digest. Nothing else changes.';
  if (x.recordInCredentials === false) return 'The requester chose not to record this approval in the file.';
  return null;
}

// The file an export review is about, or the plain facts when this person cannot
// have it yet. The artwork on screen is drawn from the bytes the digest was checked
// against, so what a reviewer sees is what the record names.
// A request that covers a template's variants (plans/82 M7) says so before the
// file: the reviewer sees one file and decides for every file from that version.
function variantCoverLine(x) {
  if (x.covers !== 'template-variants' || !x.templateRef) return null;
  const name = x.templateRef.name || x.templateRef.id;
  return el('p', { class: 'appr-file-covers' }, `Approves ${name} v${x.templateRef.version} as ${x.format.toUpperCase()} for every price, logo and contact. This file is one example.`);
}

function exportReviewPanel(a, { actionable }) {
  const x = a.exportReview;
  const state = { token: null, onReady: null, onRequestPreview: null };
  const recorded = x.credentialRecord?.state === 'recorded';
  const recordLine = approvalRecordLine(a, x);
  const figures = [x.format.toUpperCase(), x.widthPx && x.heightPx ? `${x.widthPx} × ${x.heightPx}` : null, fmtBytes(x.size), x.toolVersion ? `${x.toolId} ${x.toolVersion}` : x.toolId].filter(Boolean).join(' · ');
  const facts = el('div', { class: 'appr-file-facts' },
    el('p', {}, figures),
    el('p', { class: 'mono', title: x.sha256 }, `${recorded ? 'Reviewed SHA-256' : 'SHA-256'} ${x.sha256.slice(0, 12)}…${x.sha256.slice(-8)}`),
    recorded ? el('p', { class: 'mono', title: x.credentialRecord.sha256 }, `Approved file SHA-256 ${x.credentialRecord.sha256.slice(0, 12)}…${x.credentialRecord.sha256.slice(-8)}`) : null,
    recordLine ? el('p', {}, recordLine) : null,
    // A token's request (plans/82 M7): the file is the agent's own render, frozen as Work made it.
    x.origin === 'service-token' ? el('p', { class: 'appr-file-agent' }, 'An agent asked. This file is its own render, kept exactly as Lolly Work made it.') : null);
  const stage = el('div', { class: 'appr-file-stage' });
  const actions = el('div', { class: 'appr-file-actions' });
  const panel = el('div', { class: 'appr-file' }, variantCoverLine(x), stage, facts, actions);
  const say = (text, role) => { stage.replaceChildren(el('p', { class: 'muted', ...(role ? { role } : {}) }, text)); };
  const mine = a.relation === 'mine';
  const showExpiredRecovery = () => {
    const items = [
      actionable && a.state !== 'approved' && a.state !== 'rejected' && a.state !== 'withdrawn'
        ? el('button', {
            type: 'button',
            class: 'primary btn-sm',
            onclick: () => state.onRequestPreview?.('The attached preview file has expired; please send a fresh export for review.'),
          }, 'Return for a new preview')
        : null,
      x.sessionId ? el('a', { class: 'btn btn-sm', href: lollySessionHref(x.sessionId) }, 'Open session in Lolly') : null,
    ].filter(Boolean);
    actions.replaceChildren(...items);
  };
  if (x.removedAt) {
    say(x.removedBecause === 'withdrawn' ? 'This request was withdrawn, so its file was removed.' : 'This file was removed under the retention policy. Its digest stays on the record.');
    if (x.removedBecause !== 'withdrawn') showExpiredRecovery();
    return { element: panel, state };
  }
  if (mine && a.state !== 'approved') {
    say(a.state === 'rejected' ? 'This request was rejected, so the file is not released.' : 'Reviewers see this file. It is released to you once approved.');
    return { element: panel, state };
  }
  const load = async () => {
    say('Loading the file…', 'status');
    actions.replaceChildren();
    let res;
    try { res = await fetch(x.artifactUrl); } catch { say('The file could not be loaded. Reload to try again.', 'alert'); return; }
    if (!res.ok) {
      say(res.status === 410 ? 'This request no longer holds its file.' : 'The file could not be loaded. Reload to try again.', 'alert');
      if (res.status === 410) showExpiredRecovery();
      return;
    }
    const blob = await res.blob();
    let checked = null;
    // An approved file may be the signed update. The route states its digest, and it
    // is checked here the same way. Before a decision only the reviewed digest counts.
    const stated = /^sha-256=:(.+):$/.exec(res.headers.get('repr-digest') ?? '')?.[1];
    const expected = a.state === 'approved' && stated ? [...atob(stated)].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('') : x.sha256;
    if (globalThis.crypto?.subtle) checked = hexOf(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())) === expected;
    if (checked === false) { say('This file does not match its recorded digest. Reject it, or ask for it to be sent again.', 'alert'); return; }
    const url = URL.createObjectURL(blob);
    approvalFileUrls.push(url);
    const label = `File for ${a.title}`;
    if (x.preview === 'image') stage.replaceChildren(el('img', { src: url, alt: label }));
    else if (x.preview === 'video') stage.replaceChildren(el('video', { src: url, controls: '', 'aria-label': label }));
    else if (x.preview === 'audio') stage.replaceChildren(el('audio', { src: url, controls: '', 'aria-label': label }));
    else if (x.preview === 'pdf') stage.replaceChildren(el('a', { href: url, target: '_blank', rel: 'noopener', class: 'btn' }, 'Open the PDF in a new tab'));
    else stage.replaceChildren(el('p', { class: 'muted' }, 'This format has no preview here. Download the file to check it.'));
    // replaceChildren writes a null out as the text "null", so the absent link is left out.
    actions.replaceChildren(...[
      el('a', { href: url, download: x.name, class: mine ? 'btn primary' : 'btn' }, a.state === 'approved' ? 'Download approved file' : 'Download'),
      recorded ? el('a', { href: `${x.artifactUrl}?file=reviewed`, download: x.name, class: 'btn' }, 'Download reviewed file') : null,
      checked === null ? el('span', { class: 'muted' }, 'This browser could not check the digest.') : el('span', { class: 'muted' }, 'Digest checked.')].filter(Boolean));
    if (actionable) {
      state.token = res.headers.get('x-lolly-review-token');
      if (state.token) state.onReady?.();
    }
  };
  if (x.size <= ARTWORK_AUTOLOAD_BYTES) void load();
  else stage.replaceChildren(el('button', { class: 'btn', onclick: load }, `Load the file (${fmtBytes(x.size)})`));
  return { element: panel, state };
}

// An older request names a tool or a session, not a file. Say so where a file would
// be. A catalog submission's subject is the asset itself, which has its own review.
const namesToolOnly = (a) => !a.exportReview && a.subjectType === 'asset' && !/^inst\//.test(a.subjectRef ?? '');
const isCatalogSubmissionSubject = (a) => !a.exportReview && a.subjectType === 'asset' && /^inst\//.test(a.subjectRef ?? '');

function approvalSubjectLollyHref(subjectRef) {
  const ref = String(subjectRef ?? '').trim();
  if (!ref || /^inst\//.test(ref)) return null;
  const directSes = /^(?:session:)?(ses_[A-Za-z0-9_-]+)$/.exec(ref);
  if (directSes) return lollySessionHref(directSes[1]);
  const toolSes = /^([a-z0-9][a-z0-9-]*)\/(ses_[A-Za-z0-9_-]+)$/.exec(ref);
  if (toolSes) return lollySessionHref(toolSes[2]);
  const toolMatch = /^(?:tool:)?([a-z0-9][a-z0-9-]*)(?:\/|$)/.exec(ref);
  if (toolMatch) return lollyHref(`/#/tool/${encodeURIComponent(toolMatch[1])}`);
  return null;
}

function noFileApprovalCallout(a, { actionable, onRequestPreview } = {}) {
  const openHref = approvalSubjectLollyHref(a.subjectRef);
  const actions = [
    actionable && onRequestPreview
      ? el('button', { type: 'button', class: 'primary btn-sm', onclick: () => onRequestPreview('Please attach a rendered preview file for visual sign-off.') }, 'Return for a preview')
      : null,
    openHref ? el('a', { class: 'btn btn-sm', href: openHref }, 'Open in Lolly') : null,
  ].filter(Boolean);
  return el('div', { class: 'appr-nofile-box' },
    el('p', { class: 'appr-nofile' }, 'No file is attached to this request.'),
    el('p', { class: 'muted flush' }, 'Approving signs off the request metadata without viewing a rendered file.'),
    actions.length ? el('div', { class: 'appr-file-actions' }, ...actions) : null);
}

function catalogSubmissionPreviewPanel(a) {
  const shortId = String(a.subjectRef ?? '').replace(/^inst\//, '');
  const bytesUrl = `/api/v1/catalog/submissions/${encodeURIComponent(shortId)}/bytes`;
  const stage = el('div', { class: 'appr-file-stage' });
  const img = el('img', {
    src: bytesUrl,
    alt: `Submitted file for ${a.title}`,
    loading: 'lazy',
    onerror: () => {
      stage.replaceChildren(el('p', { class: 'muted' }, 'Open this submission in Assets to inspect its file and metadata.'));
    },
  });
  stage.append(img);
  return el('div', { class: 'appr-file' },
    stage,
    el('div', { class: 'appr-file-actions' },
      el('span', { class: 'mono muted' }, a.subjectRef),
      el('a', { class: 'btn btn-sm', href: '#/catalog' }, 'Inspect submitted file in Assets')));
}

// One approval card, identical visual grammar in both sections — only the
// action affordance differs (inbox: act footer; requests: read-only).
// A brand page request: what would go public, and the page itself to open first.
// Approve stays off until the reviewer has opened the page, as it does for a file.
function brandPageReviewPanel(a, { actionable }) {
  const state = { token: false, onReady: null };
  const page = a.brandPage;
  const element = el('div', { class: 'appr-brand-page' },
    el('p', {}, `${page.name}, revision ${page.revision}: ${page.files} files, ${fmtBytes(page.size)}${page.held ? `, ${page.held} held back` : ''}.`),
    el('p', { class: 'mono bp-digest' }, `SHA-256 ${page.digest}`),
    el('p', {}, newTabLink(page.preview, actionable ? 'Open the page to review it' : 'Open the page', {
      class: 'link-btn',
      onclick: () => { state.token = true; state.onReady?.(); },
    })),
    actionable ? el('p', { class: 'muted' }, 'Approving makes this page public, even when this instance needs a sign-in.') : null);
  return { element, state };
}

function brandEditReviewPanel(a, { actionable }) {
  const state = { token: true, onReady: null };
  const edit = a.brandEdit;
  const lines = el('div', { class: 'bedit-lines' }, el('p', { class: 'muted' }, 'Loading what changed…'));
  void api(edit.detail).then(detail => lines.replaceChildren(...detail.lines.map(line => brandEditLine(el, line)))).catch(error => lines.replaceChildren(el('p', { class: 'form-err', role: 'status' }, error.message)));
  const element = el('div', { class: 'appr-brand-page' },
    el('p', {}, `Revision ${edit.revision}: ${edit.changes} ${edit.changes === 1 ? 'change' : 'changes'}.`), lines,
    el('p', { class: 'mono bp-digest' }, `SHA-256 ${edit.digest}`),
    actionable ? el('p', { class: 'muted' }, 'Approving changes the colours everyone on this instance draws with, with no redeploy.') : null);
  return { element, state };
}

function renderApprovalCard(a, { actionable, focused = false }) {
  const review = a.exportReview ? exportReviewPanel(a, { actionable }) : a.brandPage ? brandPageReviewPanel(a, { actionable }) : a.brandEdit ? brandEditReviewPanel(a, { actionable }) : null;
  const footer = actionable ? approvalFooter(a, review?.state) : null;
  return el('div', {
    class: focused ? 'appr-card is-focused-item' : 'appr-card',
    'data-approval-id': a.id,
    ...(focused ? { 'data-doc-anchor': 'true' } : {}),
  },
    el('div', { class: 'appr-head' },
      el('div', { class: 'appr-headmain' },
        // The subject path stays reachable on hover over the title.
        el('div', { class: 'appr-title', title: a.subjectRef && !a.exportReview && !a.brandPage && !a.brandEdit ? a.subjectRef : null }, a.title),
        el('div', { class: 'appr-meta' },
          [a.exportReview ? 'Exported file' : a.brandPage ? 'Brand page' : a.brandEdit ? 'Design system edit' : keyWords(a.subjectType),
            a.chainName,
            a.mine ? 'raised by you' : `raised by ${a.createdByName ?? a.createdBy}`,
            relTime(a.createdAt)].filter(Boolean).join(' · '))),
      stateChip(a.state)),
    review ? review.element : null,
    isCatalogSubmissionSubject(a) ? catalogSubmissionPreviewPanel(a) : null,
    namesToolOnly(a) ? noFileApprovalCallout(a, { actionable, onRequestPreview: footer?.requestReason }) : null,
    a.sourceReview ? el('div', { class: 'appr-meta' },
      el('p', {}, `${a.sourceReview.purpose} · ${a.sourceReview.target}`),
      ...a.sourceReview.files.map(file => el('p', { class: 'mono' }, `${file.assetId} · version ${file.version} · ${file.format} · SHA-256 ${file.sha256} `,
        el('a', { href: `/catalog/${file.assetId}/${encodeURIComponent(file.format)}?v=${file.version}`, download: `review-v${file.version}.${file.format}` }, 'Download reviewed original'))),
      el('p', { class: 'muted' }, 'Review covers this frozen source set. Source access, historical attributes and final delivery approval remain separate.')) : null,
    // The actionable inbox stays fully expanded; a request you've only raised
    // collapses its stepper behind a one-line progress summary (it's reference,
    // not something you act on) so "Your requests" scans at a glance.
    actionable
      ? renderStepper(a, { actionable })
      : el('details', { class: 'appr-steps', open: a.state === 'rejected' ? 'true' : null },
          el('summary', {}, a.state === 'approved' ? 'Approved, see the steps'
            : a.state === 'rejected' ? 'Rejected, see why'
            : a.state === 'withdrawn' ? 'Withdrawn, see the steps'
            : `In review, step ${Math.min(a.stepIndex + 1, stepsOf(a).length)} of ${stepsOf(a).length}`),
          renderStepper(a, { actionable })),
    footer ? footer.element : null);
}

async function viewApprovals(main, params) {
  const focusId = params?.get?.('focus') || '';
  for (const url of approvalFileUrls) URL.revokeObjectURL(url);
  approvalFileUrls = [];
  const hasConvHelper = typeof renderReviewConversationCard === 'function' && typeof hasReviewConversationCapability === 'function';
  const sessionHasConv = hasConvHelper && hasReviewConversationCapability(session);
  const resp = await api(sessionHasConv ? '/api/v1/approvals?includeWaiting=1' : '/api/v1/approvals');
  const approvals = resp?.approvals ?? [];
  const useConversations = hasConvHelper && (sessionHasConv || hasReviewConversationCapability(resp));
  const canApproveItem = (a) => (typeof isItemApprovable === 'function' ? isItemApprovable(a) : (a.state === 'submitted' || a.state === 'in_review'));
  const inbox = approvals.filter((a) => a.relation === 'inbox' && canApproveItem(a));
  const waitingOnRequester = useConversations ? approvals.filter((a) => a.relation === 'waiting') : [];
  noteWaitingCount(approvals);
  // Open requests first: a member tracking a live request should not scan past
  // finished history to reach it (the server orders on createdAt alone, so the
  // one in-review row sorts last, under four resolved ones).
  const OPEN = new Set(['submitted', 'in_review', 'waiting_for_proof', 'changes_requested']);
  const mine = approvals.filter((a) => a.relation === 'mine')
    .sort((x, y) => (OPEN.has(y.state) ? 1 : 0) - (OPEN.has(x.state) ? 1 : 0));

  let directItem = null;
  if (focusId && !approvals.some((a) => a.id === focusId)) {
    directItem = await api(`/api/v1/approvals/${encodeURIComponent(focusId)}`).catch(() => null);
  }

  const renderCard = (a, { actionable, focused = false }) => {
    const card = useConversations
      ? renderReviewConversationCard(a, {
          el,
          api,
          toast,
          relTime,
          fmtBytes,
          brandEditLine: typeof brandEditLine === 'function' ? brandEditLine : undefined,
          objectUrls: approvalFileUrls,
          actionable,
          focused,
          onChanged: () => route(),
        })
      : renderApprovalCard(a, { actionable, focused });
    // Save queue scroll position only when leaving the queue view (not on focus/detail pages).
    if (!focusId && typeof saveQueuePosition === 'function') {
      card.addEventListener('click', (ev) => {
        const link = ev.target?.closest?.('a[href]');
        if (!link) return;
        saveQueuePosition({ focusId: a.id, scrollY: window.scrollY || 0, returnHref: '#/approvals' });
      });
    }
    return card;
  };

  const hdr = await activityHeader('Submissions, decisions and withdrawals per day.', [
    { key: 'a', label: 'Submitted', match: ['approval.submit'] },
    { key: 'b', label: 'Decided', match: ['approval.approve', 'approval.reject'] },
    { key: 'c', label: 'Withdrawn', match: ['approval.withdraw'] },
  ]);

  const savedPos = !focusId && typeof restoreQueuePosition === 'function' ? restoreQueuePosition() : null;
  const returnBanner = focusId
    ? el('div', { class: 'rv-return-bar' },
        el('a', {
          class: 'btn btn-sm',
          href: '#/approvals',
        }, 'Back to approvals queue'))
    : null;

  main.append(
    headingWithTip('h1', 'Approvals', 'Someone else always reviews your own requests.'),
    ...(returnBanner ? [returnBanner] : []),
    ...(directItem ? [el('div', { class: 'card' },
      el('h2', {}, 'Linked review'),
      el('div', { class: 'appr-list' }, renderCard(directItem, { actionable: directItem.relation === 'inbox' && canApproveItem(directItem), focused: true })))] : []),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Waiting on you'),
      inbox.length
        ? el('div', { class: 'appr-list' }, ...inbox.map((a) => renderCard(a, { actionable: true, focused: Boolean(focusId && a.id === focusId) })))
        : el('p', { class: 'empty' }, 'Nothing needs your review right now.')),
    ...(waitingOnRequester.length ? [el('div', { class: 'card stack' },
      el('h2', {}, 'Waiting on requester'),
      el('div', { class: 'appr-list' }, ...waitingOnRequester.map((a) => renderCard(a, { actionable: false, focused: Boolean(focusId && a.id === focusId) }))))] : []),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Your requests'),
      mine.length
        ? el('div', { class: 'appr-list' }, ...mine.map((a) => renderCard(a, { actionable: false, focused: Boolean(focusId && a.id === focusId) })))
        : el('p', { class: 'empty' }, 'You have not raised any approvals yet.')),
  );

  // Restore exact queue position on return when no explicit focus query is set.
  if (savedPos && (savedPos.focusId || savedPos.scrollY > 0)) {
    const targetCard = savedPos.focusId
      ? main.querySelector(`[data-approval-id="${CSS.escape ? CSS.escape(savedPos.focusId) : savedPos.focusId}"]`)
      : null;
    if (targetCard) targetCard.classList.add('is-focused-item');
    requestAnimationFrame(() => {
      if (savedPos.scrollY > 0 && typeof window.scrollTo === 'function') window.scrollTo(0, savedPos.scrollY);
      else if (targetCard) scrollIntoViewMotionSafe(targetCard);
    });
    if (typeof clearQueuePosition === 'function') clearQueuePosition();
  }
}

/** Humanise a message audience object into small chips instead of raw JSON.
 *  {} / no targeting → a single muted 'Everyone'; groups/shells/engine/users
 *  each become a readable chip. */
function humanizeAudience(a) {
  // "Everyone" is a deliberate no-constraint state — render it as a distinct
  // hollow chip so it sits on the same baseline as the constraint chips instead
  // of reading as stray plain text beside them.
  const everyone = () => el('span', { class: 'chips' }, el('span', { class: 'chip chip-all' }, 'Everyone'));
  if (!a || typeof a !== 'object') return everyone();
  const chips = [];
  for (const g of Array.isArray(a.groups) ? a.groups : []) chips.push(g);
  for (const s of Array.isArray(a.shells) ? a.shells : []) chips.push(`${s} shells`);
  if (a.maxEngine) chips.push(`engine ≤ ${a.maxEngine}`);
  const users = Array.isArray(a.users) ? a.users.length : 0;
  if (users) chips.push(`${users} ${users === 1 ? 'person' : 'people'}`);
  if (!chips.length) return everyone();
  return el('span', { class: 'chips' }, ...chips.map((c) => el('span', { class: 'chip' }, c)));
}

/** Severity as a status-dot so it reads at a glance like the Kind chip beside
 *  it — chrome accent for action, warning for blocking, neutral for info. */
function severityChip(sev) {
  const cls = sev === 'blocking' ? 'expired' : sev === 'action' ? 'review' : '';
  return el('span', { class: `status ${cls}`.trim() }, sev);
}

async function viewMessages(main, params) {
  const focusId = params?.get?.('focus') || '';
  const { messages } = await api('/api/v1/messages');
  const sendErr = errSpan();
  const sendBtn = el('button', { class: 'primary' }, 'Send message');
  const form = el('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const audience = {};
    if (f.get('groups')) audience.groups = String(f.get('groups')).split(',').map((s) => s.trim()).filter(Boolean);
    if (f.get('shells')) audience.shells = String(f.get('shells')).split(',').map((s) => s.trim()).filter(Boolean);
    if (f.get('maxEngine')) audience.maxEngine = f.get('maxEngine');
    sendErr.textContent = '';
    sendBtn.disabled = true; // guard against double-posting the same broadcast
    try {
      await api('/api/v1/messages', { method: 'POST', body: {
        title: f.get('title'), body: f.get('body') || undefined,
        kind: f.get('kind'), severity: f.get('severity'), audience,
        endsAt: f.get('endsAt') ? new Date(String(f.get('endsAt'))).toISOString() : undefined,
      } });
      toast('Message sent');
      route();
    } catch (err) {
      sendErr.textContent = err.message;
      sendBtn.disabled = false;
    }
  } },
    field('Title', el('input', { name: 'title', required: 'true', maxlength: 200, placeholder: 'e.g. Brand pack v2026.3 is live' })),
    field('Body (optional)', el('textarea', { name: 'body', rows: 2 })),
    el('div', { class: 'formrow' },
      field('Kind', el('select', { name: 'kind' }, ...['announcement', 'upgrade', 'policy'].map((k) => el('option', {}, k)))),
      field('Severity', el('select', { name: 'severity' }, ...['info', 'action', 'blocking'].map((k) => el('option', {}, k)))),
      field('Groups', el('input', { name: 'groups', placeholder: 'marketing, brand-team' }), 'Leave blank to reach everyone, or enter comma-separated group names.'),
      field('Shells', el('input', { name: 'shells', placeholder: 'tauri, web' }), 'Optional comma-separated shell targets, such as tauri or web.'),
      field('Max engine version', el('input', { name: 'maxEngine', placeholder: '1.52.99' }), 'Only reach shells running this engine version or older.'),
      field('Ends', el('input', { name: 'endsAt', type: 'date' })),
    ),
    el('p', {}, sendBtn, sendErr),
  );
  const hdr = await activityHeader('Messages sent per day.', [
    { key: 'a', label: 'Sent', match: ['message.send'] },
  ]);
  main.append(
    headingWithTip('h1', 'Messages', 'Notices sent to people in their Lolly apps.'),
    ...(hdr ? [hdr] : []),
    // Lead with the sent-log; composing is a deliberate action one click away.
    el('div', { class: 'card stack' },
      el('h2', {}, 'Sent'),
      messages.length
        ? dataTable(
            ['Title', 'Kind', 'Severity', 'Audience', { label: 'Seen by', num: true }],
            messages.map((m) => el('tr', {
              'data-message-id': m.id,
              class: focusId && m.id === focusId ? 'is-focused-item' : null,
              ...(focusId && m.id === focusId ? { 'data-doc-anchor': 'true' } : {}),
            },
              el('td', {}, m.title),
              el('td', {}, el('span', { class: 'chip' }, m.kind)),
              el('td', {}, severityChip(m.severity)),
              el('td', {}, humanizeAudience(m.audience)),
              numCell(m.acks))), { sortable: true, filter: messages.length > 8 })
        : el('p', { class: 'empty' }, 'No messages sent yet.')),
    el('details', { class: 'compose-section', open: messages.length === 0 ? 'true' : null },
      el('summary', {}, el('span', { class: 'section-h' }, 'Send a message')),
      form),
  );
}

async function viewAudit(main, params) {
  if (params?.has('team') || params?.has('snapshot')) return renderTeamAudit(main, params, { el, api, canAction });
  const before = Number(params?.get?.('before') ?? 0) || 0;
  const filters = new URLSearchParams();
  for (const key of ['actor', 'action', 'subject', 'since', 'until']) if (params?.get?.(key)) filters.set(key, params.get(key));
  const query = new URLSearchParams(filters); query.set('limit', '60'); if (before) query.set('before', String(before));
  const { chain, total, matched, events, nextBefore } = await api(`/api/v1/audit?${query}`);
  const href = before => { const query = new URLSearchParams(filters); if (before) query.set('before', String(before)); return `#/audit?${query}`; };
  const controls = Object.fromEntries(['actor', 'action', 'subject', 'since', 'until'].map(key => [key,
    el('input', { name: key, type: key === 'since' || key === 'until' ? 'date' : 'text',
      value: key === 'since' || key === 'until' ? (filters.get(key) ?? '').slice(0, 10) : filters.get(key) ?? '' })]));
  const hasSecondaryAuditFilters = Boolean(filters.get('subject') || filters.get('since') || filters.get('until'));
  const search = el('form', { class: 'card audit-filters-card', onsubmit: event => {
    event.preventDefault(); const query = new URLSearchParams();
    for (const [key, input] of Object.entries(controls)) if (input.value.trim()) query.set(key,
      key === 'since' ? `${input.value}T00:00:00.000Z` : key === 'until' ? `${input.value}T23:59:59.999Z` : input.value.trim());
    location.hash = `#/audit?${query}`;
  } },
    headingWithTip('h2', 'Filter audit history', 'Match exact actor IDs, action keys, subjects, or UTC date ranges across the full history.'),
    el('div', { class: 'formrow' },
      field('Actor ID (exact)', controls.actor),
      field('Action (exact)', controls.action)),
    el('details', { class: 'ov-section filters-more', open: hasSecondaryAuditFilters ? 'true' : null },
      el('summary', {}, el('span', { class: 'detail-h section-h' }, hasSecondaryAuditFilters ? 'Subject & UTC date range (active)' : 'Subject & UTC date range')),
      el('div', { class: 'formrow' },
        field('Subject (exact)', controls.subject),
        field('From (UTC)', controls.since),
        field('Through (UTC)', controls.until))),
    el('p', {}, el('button', { type: 'submit', class: 'primary' }, 'Search'), ' ', el('a', { href: '#/audit' }, 'Clear filters')));
  const pager = el('p', { class: 'sub' },
    before ? el('a', { href: href(0) }, '← Newest') : null,
    before && nextBefore ? ' · ' : null,
    nextBefore ? el('a', { href: href(nextBefore) }, 'Older events →') : null);
  // A retired-key boundary (server/src/audit/retire.ts): the older rows were
  // MAC'd under a session secret since rotated away. The chain still links
  // through them, so it reads intact and says how many and up to when.
  const retiredNote = chain.retiredKeyRows
    ? ` (${fmt(chain.retiredKeyRows)} ${chain.retiredKeyRows === 1 ? 'row' : 'rows'} signed with a retired key before ${new Date(chain.retiredBefore).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })})`
    : '';
  // Rows written before keyed signatures existed carry none. Only leading rows
  // may (a later one without a signature breaks the chain), but say how many.
  const unkeyedNote = chain.unkeyed
    ? ` · ${fmt(chain.unkeyed)} early ${chain.unkeyed === 1 ? 'entry carries' : 'entries carry'} no signature`
    : '';
  const strip = el('div', { class: 'chain', role: 'img', 'aria-label': `audit chain, ${total} events, ${chain.ok ? `intact${retiredNote}${unkeyedNote}` : `broken at ${chain.badSeq}`}` },
    ...events.map((evt) => {
      let tipHtml = '';
      return el('div', {
        class: `seg${chain.ok === false && evt.seq >= (chain.badSeq ?? 0) ? ' bad' : ''}`,
        onmousemove: (e) => {
          if (!tipHtml) tipHtml = `<div class="t-title">#${evt.seq} · ${when(evt.at)}</div><div>${evt.actor}</div><div><b>${evt.action}</b> → ${evt.subject}</div>`;
          showTip(e, tipHtml);
        },
        onmouseleave: hideTip,
      });
    }));
  const hdr = await activityHeader('Every audited event per day, all actions.', [
    { key: 'a', label: 'Events', match: ['*'] },
  ]);
  main.append(
    headingWithTip('h1', 'Audit', 'A tamper-evident record of every governed action. Entries are added and never edited or deleted.'),
    el('a', { class: 'btn', href: '#/home?task=audit-team' }, 'Audit a team'),
    el('div', { class: 'card audit-health-card' },
      el('div', { class: 'heading-with-tip' },
        el('div', { class: 'chain-badge' },
          chain.ok ? el('span', { class: 'ok' }, `● Chain intact${retiredNote}${unkeyedNote}`) : el('span', { class: 'broken' }, `● Chain broken at #${chain.badSeq}`),
          el('span', {}, ` · ${fmt(total)} events, ${before ? `${events.length} older than #${before}` : `latest ${events.length}`} shown`)),
        helpTip([
          'Each entry is stamped with a cryptographic hash computed from its own contents plus the hash of the entry before it, linking every entry back to a fixed genesis value.',
          'Changing, deleting or reordering any past entry breaks every hash after it. Chain intact means no entry has been altered since it was written; Chain broken at #N pinpoints the first mismatch.',
          'To detect truncation by someone with direct database access, record the latest head hash externally via GET /api/v1/audit/head or lw audit head.',
          'Each entry also carries a keyed signature derived from the session secret; rotated secrets are pinned by a signed retired-key boundary entry.',
        ], 'hash-chained integrity')),
      strip),
    search,
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card stack' },
      el('div', { class: 'list-bar' },
        el('h2', { class: 'flush' }, 'Events'),
        el('span', { class: 'muted' }, `${matched ?? total} matching · ${events.length} on this page`)),
      pager,
      dataTable(
        [{ label: '#', num: true, w: '1%' }, { label: 'When', sort: 'date' }, 'Actor', 'Action', 'Subject', { label: 'Hash', sort: false }],
        events.slice().reverse().map((evt) => el('tr', {},
          numCell(evt.seq),
          whenCell(evt.at),
          el('td', {}, evt.actor),
          el('td', {}, evt.action),
          el('td', {}, evt.subject),
          el('td', { class: 'mono', title: evt.hash }, evt.hash.slice(0, 12)))), { sortable: true, filter: false })),
  );
}

// ── people directory (plans/02) ─────────────────────────────────────────────
// Scales to thousands: every search/filter/sort/page hits the paginated
// /api/v1/users endpoint and re-renders ONLY the results container, so the
// filter controls (which live outside it) keep focus across fetches. A row
// opens an inline detail panel: identity, group membership, per-user tool
// grants, and instant lockout.
const ROLE_CHOICES = ['owner', 'admin', 'brand-manager', 'approver', 'author', 'member', 'viewer'];

// A search box over a fixed option set (native <datalist> — air-gapped, no
// library). options: [{ value, label }]. Calls onchange(value) with the resolved
// option value ('' = cleared). strict:true only fires on an exact/unique label
// match (for id-valued filters like a person); non-strict passes free text
// through (for name-valued filters like a group). Returns { node, input, set,
// add }: add(option) offers one more option, as an exact match from then on.
let dlSeq = 0;
function searchSelect(initial, { placeholder = 'Search…', value = '', strict = false, onchange }) {
  const id = `dl-${++dlSeq}`;
  const options = [...initial];
  const byLabel = new Map(options.map((o) => [o.label.toLowerCase(), o]));
  const cur = options.find((o) => o.value === value);
  const input = el('input', { list: id, placeholder, autocomplete: 'off', value: cur ? cur.label : '' });
  const datalist = el('datalist', { id }, ...options.map((o) => el('option', { value: o.label })));
  input.onchange = () => {
    const t = input.value.trim();
    if (!t) return onchange('');
    const exact = byLabel.get(t.toLowerCase());
    if (exact) return onchange(exact.value);
    const partial = options.filter((o) => o.label.toLowerCase().includes(t.toLowerCase()));
    if (partial.length === 1) { input.value = partial[0].label; return onchange(partial[0].value); }
    if (strict) return;              // unresolved id → keep the previous selection
    onchange(t);                     // free text (value === label, e.g. a group name)
  };
  const add = (o) => {
    if (byLabel.has(o.label.toLowerCase())) return;
    options.push(o);
    byLabel.set(o.label.toLowerCase(), o);
    datalist.append(el('option', { value: o.label }));
  };
  return { node: el('span', { class: 'search-select' }, input, datalist), input, set: (v) => { input.value = v; }, add };
}

// ── password sign-in links (plans/74) ─────────────────────────────────────────
// With email and password sign-in on, a person sets their password from a
// one-time link an admin issues here. Nothing is emailed: the button asks the
// server for a link, copies it, and shows it to pass on by chat or email.
const passwordSignInOn = () => (authConfig?.providers ?? []).some((p) => p.kind === 'password');

/** Issue a link for `email`, copy it, and show it in `host`. Throws on a
 *  refusal (the caller shows the message). */
async function issuePasswordLink(email, purpose, host) {
  const r = await api('/api/v1/admin/password-links', { method: 'POST', body: { email, purpose } });
  const copied = await copyToClipboard(r.url);
  const input = el('input', { type: 'text', readonly: 'true', class: 'mono', value: r.url, 'aria-label': `Sign-in link for ${email}`, onfocus: (e) => e.target.select() });
  host.replaceChildren(el('div', { class: 'card mint-out stack' },
    el('div', { class: 'list-bar' },
      el('span', {}, `${purpose === 'reset' ? 'Password link' : 'Sign-in link'} for ${email}`),
      copyButton(() => r.url)),
    input,
    el('p', { class: 'sub flush' }, `Works once, until ${when(r.expiresAt)}.`, copied ? ' Copied to the clipboard.' : ' Copy it from the field above.')));
  // The field may sit below the fold (a long invitation list, a phone):
  // bring it into view and focus it, which also selects the link.
  scrollIntoViewMotionSafe(host);
  input.focus({ preventScroll: true });
  announce(copied ? 'Sign-in link copied to clipboard' : 'Sign-in link ready to copy');
}

// ── invitations (plans/74 W-ID-2, invite spec 4.1 and 4.2) ───────────────────
// "Invite people" on the People view: email addresses plus the local groups
// each person joins at their first sign-in. Nothing is emailed from here:
// every invitation has its own link, and the card builds the invite message
// for the admin to send. One active invitation per address: inviting
// someone again keeps the invitation already there.
const INVITE_EXPIRY_CHOICES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '', label: 'No expiry' },
];
const INVITE_STATUS_CLASS = { pending: 'review', accepted: 'live', expired: 'expired', revoked: 'revoked' };
// The list order: what still needs doing first.
const INVITE_STATUS_RANK = { pending: 0, expired: 1, accepted: 2, revoked: 3 };
const PROJECT_ROLE_LABEL = { viewer: 'Viewer', editor: 'Editor', manager: 'Manager' };
const projectRoleLabel = (role) => PROJECT_ROLE_LABEL[role] ?? role;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// "2 Nov" and "Fri 10 Oct 2026" in the viewer's time zone, spelled the same
// on every browser: the invite message is English, like the server pages.
const dayMonth = (iso) => { const d = new Date(iso); return `${d.getDate()} ${MONTHS[d.getMonth()]}`; };
const fullDay = (iso) => { const d = new Date(iso); return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };
// "Google", "Google or GitHub", "Google, GitHub or Okta".
const orList = (names) => (names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`);
const emailDomain = (email) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();
// Buttons and links in one row, a space between each.
const spaced = (nodes) => nodes.filter(Boolean).flatMap((n, i) => (i ? [' ', n] : [n]));
// The workspace name first, everywhere (plans/75 C6).
const workspaceName = () => authConfig?.instanceName || instanceName;

// The caller's org-config (its invite limits), read at most once a minute.
// Null when it does not load; every reader has a fallback.
let orgConfigMemo = null;
function orgConfigSoon() {
  if (!orgConfigMemo || Date.now() - orgConfigMemo.at > 60_000) {
    orgConfigMemo = { at: Date.now(), p: api('/api/v1/org-config').catch(() => null) };
  }
  return orgConfigMemo.p;
}

/** What the invite messages and sentences need: GET /api/v1/invitations
 *  context (R16) and the org-config, each part with a fallback. The provider
 *  names leave out the password sign-in, which the message mentions on its
 *  own line when the invitation can set a password. */
function inviteContext(data, orgConfig) {
  const passwordNames = new Set((authConfig?.providers ?? []).filter((p) => p.kind === 'password').map((p) => p.name));
  const names = Array.isArray(data?.providers) ? data.providers : (authConfig?.providers ?? []).map((p) => p.name);
  return {
    workspace: workspaceName(),
    providers: names.filter((n) => typeof n === 'string' && n && !passwordNames.has(n)),
    inviteNote: typeof data?.inviteNote === 'string' ? data.inviteNote.trim() : '',
    passwordDomains: (data?.passwordDomains ?? orgConfig?.invites?.passwordDomains ?? []).map((d) => String(d).toLowerCase()),
    domains: orgConfig?.invites?.domains ?? [],
    projectRoles: orgConfig?.invites?.projectRoles?.length ? orgConfig.invites.projectRoles : ['viewer', 'editor', 'manager'],
    signInUrl: data?.signInUrl ?? '',
  };
}

/** The invite message an admin copies and sends (invite spec 4.1), from an
 *  invitation wire. English, like the server pages (plans/75 C20). */
function inviteMessage(inv, ctx) {
  const projects = inv.projects ?? [];
  const one = projects.length === 1 ? projects[0] : null;
  const inviter = one?.invitedBy?.name || inv.inviter?.name;
  const opener = inviter ? `${inviter} invited you to` : 'You are invited to';
  const projectName = (p) => p.name || 'a project';
  const lines = [one
    ? `${opener} ${projectName(one)} on ${ctx.workspace}. Your role: ${projectRoleLabel(one.role)}.`
    : `${opener} ${ctx.workspace}.`];
  if (projects.length > 1) lines.push(`Projects: ${projects.map((p) => `${projectName(p)} (${projectRoleLabel(p.role)})`).join(', ')}.`);
  lines.push(inv.link || ctx.signInUrl);
  lines.push(ctx.providers.length ? `Sign in as ${inv.email} with ${orList(ctx.providers)}.` : `Sign in as ${inv.email}.`);
  if (inv.passwordSetup && inv.password !== 'set') lines.push('Open the link to set your password.');
  if (inv.expiresAt) lines.push(`This invitation ends on ${fullDay(inv.expiresAt)}.`);
  if (ctx.inviteNote) lines.push(ctx.inviteNote);
  return lines.join('\n');
}

/** Who can use an invitation's link. A link that can set a password is a
 *  credential until the password is set. */
function inviteBearerLine(inv) {
  return inv.passwordSetup && inv.password !== 'set'
    ? `Anyone with this link can set the password for ${inv.email} until it is used. Send the link privately.`
    : `The link works only for someone who signs in as ${inv.email}.`;
}

/** Why an address was not invited, one sentence per reason. */
function inviteRefusal(reason, ctx) {
  switch (reason) {
    case 'invites-not-allowed': return 'Not invited. Your role cannot invite new people.';
    case 'domain-not-allowed': return ctx.domains.length
      ? `Not invited. ${ctx.workspace} only invites addresses at ${orList(ctx.domains)}.`
      : `Not invited. ${ctx.workspace} does not invite addresses at that domain.`;
    case 'self': return 'Not invited. That is your own account.';
    case 'account-disabled': return 'Not invited. That account is turned off. Turn the account on first.';
    case 'owner-only': return 'Not invited. Only an owner can change an owner’s groups.';
    default: return 'Not invited.';
  }
}

/** "Copy message": the text to the clipboard. When the clipboard refuses,
 *  the text goes into a read-only box in `host`, already selected. */
function copyMessageButton(getText, host, copiedNote = 'Invite message copied', label = 'Copy message') {
  const btn = el('button', { type: 'button', onclick: async () => {
    const text = getText();
    if (await copyToClipboard(text)) {
      announce(copiedNote);
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = label; }, 1600);
      return;
    }
    const box = el('textarea', { readonly: 'true', rows: String(text.split('\n').length + 1), 'aria-label': 'Message to copy', onfocus: (e) => e.target.select() });
    box.value = text;
    host.replaceChildren(el('div', { class: 'stack' },
      el('p', { class: 'sub flush' }, 'The clipboard is not available here. Copy the message from this box.'),
      box));
    scrollIntoViewMotionSafe(host);
    box.focus({ preventScroll: true });
    box.select();
    announce('Message ready to copy');
  } }, label);
  return btn;
}

/** One row per address after Invite, Invite again or an approved request
 *  (invite spec 4.1). `r` is an invitation wire with `created`, or an
 *  `already`, `applied` or `refused` result. */
function inviteResultRow(r, ctx) {
  const line = (text, ...actions) => el('div', { class: 'list-bar' },
    el('span', {}, text),
    actions.length ? el('span', {}, ...spaced(actions)) : null);
  if (r.status === 'refused') return line(`${r.email} · ${inviteRefusal(r.reason, ctx)}`);
  if (r.status === 'already') return line(`${r.email} · Already on ${ctx.workspace}`);
  if (r.status === 'applied') return line(`${r.email} · Already on ${ctx.workspace} · joined the groups now`);
  const ends = r.expiresAt ? ` · ends ${dayMonth(r.expiresAt)}` : '';
  const out = el('div');
  const message = copyMessageButton(() => inviteMessage(r, ctx), out);
  return el('div', { class: 'stack' },
    r.created
      ? line(`${r.email} · Invitation ready${ends}`, message, copyButton(() => r.link || ctx.signInUrl))
      : line(`${r.email} · Already invited${ends}`, message),
    el('p', { class: 'sub flush' }, inviteBearerLine(r)),
    out);
}

/** Split pasted text into addresses: commas, semicolons, spaces and new lines
 *  all separate, and surrounding angle brackets or quotes are dropped. The
 *  server checks what is left. */
function parseInviteEmails(text) {
  return [...new Set(String(text).split(/[\s,;]+/)
    .map((s) => s.replace(/^[<"']+|[>"']+$/g, '').trim().toLowerCase())
    .filter(Boolean))];
}

/**
 * Up to two letters for an avatar.
 *
 * A name gives the first letter of each of its first two words. A qualifier in
 * brackets is not part of the name, so "Ada (Admin) Ops" is AO and never "A(".
 * Each word is read from its first letter or digit, so a quote or a dash in
 * front of a word never shows. An account with no name uses the part of its
 * email before the @, and the domain never supplies a letter.
 */
function initialsOf(name, email) {
  const words = (text) => String(text ?? '')
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, ' ')
    .split(/[\s.@_+-]+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+/u, ''))
    .filter(Boolean);
  const first = (word) => Array.from(word)[0] ?? '';
  const named = words(name);
  if (named.length >= 2) return (first(named[0]) + first(named[1])).toUpperCase();
  if (named.length === 1) return first(named[0]).toUpperCase();
  const local = words(String(email ?? '').split('@')[0]);
  if (local.length >= 2) return (first(local[0]) + first(local[1])).toUpperCase();
  if (local.length === 1) return Array.from(local[0]).slice(0, 2).join('').toUpperCase();
  return '?';
}

/** groupOptions: the groups this viewer may invite into, as names or
 *  {name, source} rows, or null when the viewer may not attach groups at all
 *  (attaching groups needs grant.edit, like editing a person's groups). An
 *  owner is also offered IdP groups: on a provider that sends no groups the
 *  owner group exists only as the first owner's IdP group, and inviting into
 *  it is how a second owner joins. */
async function invitationsSection(groupOptions) {
  let data;
  let orgConfig;
  try { [data, orgConfig] = await Promise.all([api('/api/v1/invitations'), orgConfigSoon()]); }
  catch (e) { return el('div', { class: 'card' }, el('h2', {}, 'Invite people'), el('p', { class: 'form-err', role: 'status' }, e.message)); }
  const ctx = inviteContext(data, orgConfig);
  const listHost = el('div', { class: 'stack' });

  // ── the form ──
  const emailsInput = el('textarea', { rows: '3', autocomplete: 'off', spellcheck: 'false', placeholder: 'ana@example.com, bo@example.com' });
  const canGroup = Array.isArray(groupOptions);
  const groupBoxes = (groupOptions ?? []).map((g) => {
    const name = typeof g === 'string' ? g : g.name;
    const fromIdp = typeof g === 'object' && g.source === 'idp';
    const cb = el('input', { type: 'checkbox', value: name });
    return { name, cb, node: el('label', { class: 'chk' }, cb, el('span', { title: name }, groupLabel(name)),
      ...(fromIdp ? [' ', el('span', { class: 'muted' }, '· from sign-in provider')] : [])) };
  });
  const expirySel = el('select', {}, ...INVITE_EXPIRY_CHOICES.map((c) => el('option', { value: c.value, ...(c.value === '30' ? { selected: 'selected' } : {}) }, c.label)));
  const err = errSpan();
  const result = el('div');
  const sendBtn = el('button', { class: 'primary' }, 'Invite');

  // The password tick (invite spec 4.1, M4): the invite link can then set
  // the password for its address, once. It starts ticked while every address
  // typed is in policy.invites.passwordDomains, until the admin changes it.
  // The server honours it only for an admin or owner, and each result says
  // whether the invitation took it.
  let pwTouched = false;
  const pwBox = passwordSignInOn() && data.passwordSignIn !== false
    ? el('input', { type: 'checkbox', onchange: () => { pwTouched = true; } })
    : null;
  const syncPwBox = () => {
    if (!pwBox || pwTouched) return;
    const emails = parseInviteEmails(emailsInput.value);
    pwBox.checked = emails.length > 0 && emails.every((e) => ctx.passwordDomains.includes(emailDomain(e)));
  };
  emailsInput.addEventListener('input', syncPwBox);
  const pwField = pwBox
    ? el('div', { class: 'heading-with-tip' },
        el('label', { class: 'chk' }, pwBox, el('span', {}, 'Let them set a password from the invite link')),
        helpTip(`Anyone with the link can then set the password for that address, once. Send the link privately. Use this for people who cannot use ${ctx.providers.length ? orList(ctx.providers) : 'your other sign-ins'}.`, 'password setup link'))
    : null;

  const admissionNote = !data.admission?.policy
    ? el('p', { class: 'sub' }, 'This instance has no sign-in rule yet, so anyone your identity provider signs in is admitted. Invitations still add their groups at the first sign-in.')
    : data.admission.invitations === false
      ? el('p', { class: 'form-err', role: 'status' }, 'Invitations are switched off in this instance’s configuration (idp.admission.invitations is false), so an invitation does not let anyone sign in.')
      : null;

  const form = el('form', { class: 'card stack', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    result.replaceChildren();
    const emails = parseInviteEmails(emailsInput.value);
    if (!emails.length) { err.textContent = 'Enter at least one email address.'; emailsInput.focus(); return; }
    const days = expirySel.value ? Number(expirySel.value) : 0;
    const body = {
      emails,
      groups: groupBoxes.filter((g) => g.cb.checked).map((g) => g.name),
      ...(days ? { expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() } : {}),
      ...(pwBox ? { passwordSetup: pwBox.checked } : {}),
    };
    sendBtn.disabled = true;
    try {
      const r = await api('/api/v1/invitations', { method: 'POST', body });
      const rows = r.invitations ?? [];
      const made = rows.filter((i) => i.created).length;
      emailsInput.value = '';
      if (pwBox) { pwTouched = false; pwBox.checked = false; }
      result.replaceChildren(el('div', { class: 'card mint-out' }, ...rows.map((row) => inviteResultRow(row, ctx))));
      toast(made ? `Invited ${made} ${made === 1 ? 'person' : 'people'}` : 'Nothing new to invite');
      refreshList();
    } catch (e2) { err.textContent = e2.message; }
    sendBtn.disabled = false;
  } },
    headingWithTip('h2', 'Invite people', [
      'Add the email addresses of the people who may sign in. Each person joins the groups you tick at their first sign-in. Invite again makes a new link and ends the old one.',
      `${ctx.workspace} does not send email. Copy each invite message and send the message yourself.`,
    ]),
    admissionNote,
    field('Email addresses', emailsInput),
    el('div', { role: 'group', 'aria-labelledby': 'invite-groups-h' },
      el('div', { class: 'gr-label', id: 'invite-groups-h' }, 'Groups ', el('span', { class: 'muted' }, '· joined at first sign-in')),
      !canGroup
        ? el('p', { class: 'muted' }, 'Inviting into groups needs permission to edit groups. An invitation without groups still lets the person sign in.')
        : groupBoxes.length
          ? el('div', { class: 'chk-list' }, ...groupBoxes.map((g) => g.node))
          : el('p', { class: 'muted' }, 'No local groups yet. Open a person below and create one under Groups, or invite without groups.')),
    pwField,
    el('div', { class: 'formrow' }, field('Expires after', expirySel)),
    el('p', {}, sendBtn),
    err,
    result);

  // ── the list ──
  // One place under the table for what a row's button produces: a sign-in
  // link, an invitation made again, or a message the clipboard refused.
  const linkOut = el('div');
  const showOut = (node) => {
    linkOut.replaceChildren(el('div', { class: 'card mint-out' }, node));
    scrollIntoViewMotionSafe(linkOut);
  };
  const madeFrom = (inv) => {
    if (inv.createdVia === 'request') return 'Request';
    if (inv.createdVia !== 'project') return 'Console';
    const p = inv.projects?.[0];
    if (!p) return 'A project';
    return p.invitedBy?.name ? `${p.name || 'A project'} (${p.invitedBy.name})` : p.name || 'A project';
  };
  let currentInvitations = [], visibleInvitations = [], query = '', statusFilter = 'all', bulkBusy = false;
  const selected = new Set();
  const rowChecks = new Map();
  const selectionNote = el('span', { role: 'status', class: 'sub' });
  const bulkError = el('p', { class: 'form-err', role: 'status' });
  const selectVisible = el('input', { type: 'checkbox', 'aria-label': 'Select matching invitations', onchange: () => {
    for (const inv of visibleInvitations) { if (selectVisible.checked) selected.add(inv.id); else selected.delete(inv.id); }
    syncSelection();
  } });
  const selectedRows = () => currentInvitations.filter(inv => selected.has(inv.id));
  function syncSelection() {
    for (const [id, check] of rowChecks) { check.checked = selected.has(id); check.disabled = bulkBusy; }
    const visibleSelected = visibleInvitations.filter(inv => selected.has(inv.id)).length;
    selectVisible.checked = visibleInvitations.length > 0 && visibleSelected === visibleInvitations.length;
    selectVisible.indeterminate = visibleSelected > 0 && visibleSelected < visibleInvitations.length;
    selectVisible.disabled = bulkBusy || !visibleInvitations.length;
    const rows = selectedRows(), pending = rows.filter(inv => inv.status === 'pending').length;
    selectionNote.textContent = rows.length ? `${rows.length} selected · ${pending} waiting` : 'Select invitations to manage them together.';
    bulkCopy.disabled = bulkBusy || !pending;
    bulkReplace.disabled = bulkBusy || !pending;
    bulkRevoke.disabled = bulkBusy || !rows.some(inv => inv.status === 'pending' || inv.status === 'accepted');
    bulkAgain.disabled = bulkBusy || !rows.some(inv => inv.status === 'expired' || inv.status === 'revoked');
  }
  async function bulkRun(action, eligible, disarm = () => {}) {
    const rows = selectedRows().filter(eligible);
    if (!rows.length || bulkBusy) { disarm(); return; }
    bulkBusy = true; bulkError.textContent = ''; syncSelection();
    let completed = 0; const failures = [], results = [];
    for (const inv of rows) {
      const id = encodeURIComponent(inv.id);
      try {
        const answer = await api(`/api/v1/invitations/${id}${action === 'replace' ? '/link' : action === 'again' ? '/reinvite' : ''}`, { method: action === 'revoke' ? 'DELETE' : 'POST', ...(action === 'revoke' ? {} : { body: {} }) });
        completed++; selected.delete(inv.id);
        if (action === 'again' && answer?.invitation) results.push(inviteResultRow({ ...answer.invitation, created: true }, ctx));
      } catch (error) { failures.push(`${inv.email}: ${error.message}`); }
    }
    bulkBusy = false; disarm();
    if (results.length) showOut(el('div', { class: 'stack' }, ...results));
    await refreshList(); syncSelection();
    if (failures.length) bulkError.textContent = `${completed} completed. ${failures.join(' ')}`;
    toast(`${completed} invitation${completed === 1 ? '' : 's'} ${action === 'revoke' ? 'revoked' : action === 'replace' ? 'updated with new links' : 'created again'}.`);
  }
  const bulkCopy = copyMessageButton(() => selectedRows().filter(inv => inv.status === 'pending').map(inv => inviteMessage(inv, ctx)).join('\n\n'), linkOut, 'Selected invite messages copied', 'Copy selected messages');
  bulkCopy.title = 'Copy a separate invitation message for each selected waiting invitation';
  const bulkReplace = armConfirmButton({}, 'Replace links', 'Replace selected links?', disarm => bulkRun('replace', inv => inv.status === 'pending', disarm));
  bulkReplace.title = 'Replace links for selected waiting invitations. Earlier links stop working.';
  const bulkRevoke = armConfirmButton({ class: 'danger' }, 'Revoke invitations', 'Revoke selected invitations?', disarm => bulkRun('revoke', inv => inv.status === 'pending' || inv.status === 'accepted', disarm));
  bulkRevoke.title = 'Stop waiting invitations being accepted. Accepted invitations stop granting future sign-in; existing sessions stay open.';
  const bulkAgain = el('button', { type: 'button', title: 'Create fresh invitations for selected expired or revoked invitations', onclick: () => bulkRun('again', inv => inv.status === 'expired' || inv.status === 'revoked') }, 'Invite selected again');
  const bulk = el('div', { class: 'invite-bulk' }, selectionNote, el('div', { class: 'invite-bulk-actions' }, bulkCopy, bulkReplace, bulkAgain, bulkRevoke), bulkError);
  const search = el('input', { type: 'search', placeholder: 'Search invitations', 'aria-label': 'Search invitations', oninput: () => { query = search.value.toLowerCase().trim(); renderList(currentInvitations); } });
  const status = el('select', { 'aria-label': 'Invitation status', onchange: () => { statusFilter = status.value; renderList(currentInvitations); } }, ...['all', 'pending', 'accepted', 'expired', 'revoked'].map(value => el('option', { value }, value === 'all' ? 'All statuses' : value === 'pending' ? 'Waiting' : value[0].toUpperCase() + value.slice(1))));
  const filters = el('div', { class: 'invite-filters' }, search, status);
  const listBody = el('div', { class: 'stack' });
  listHost.append(el('div', { class: 'card stack invitations-card' },
    headingWithTip('h2', 'Invitations', [
      ...(passwordSignInOn()
        ? ['Copy sign-in link gives the person a link to set a password, for when they cannot use your other sign-ins. It works once, for seven days, and a new link replaces the last one.']
        : []),
      'Revoking a pending invitation stops it being used. Revoking an accepted one blocks that person’s next sign-in unless your sign-in rule lists their email or domain. It does not end a session that is already open: use Disable access on the person for that.',
    ]),
    filters, el('label', { class: 'chk invite-select-all' }, selectVisible, 'Select matching invitations'), bulk, listBody));
  const actionIcon = (node, glyph, tip) => {
    if (!node) return null;
    node.classList.add('invite-action'); node.dataset.actionIcon = glyph;
    node.setAttribute('aria-label', node.textContent); node.title = tip;
    return node;
  };
  function invitationRow(inv) {
    const rowErr = errSpan();
    const id = encodeURIComponent(inv.id);
    const pending = inv.status === 'pending';
    const statusText = pending ? (inv.openedAt ? `Opened ${relTime(inv.openedAt)}` : 'Waiting')
      : inv.status === 'accepted' ? `Accepted as ${inv.acceptedUser?.email ?? inv.email}`
        : inv.status === 'expired' ? 'Expired' : 'Revoked';
    const passwordText = inv.password === 'set' ? 'Password set' : pending && inv.passwordSetup ? 'Can set a password' : null;

    const newLink = pending
      ? armConfirmButton({}, 'New link', 'Old links stop working?', async (disarm) => {
          rowErr.textContent = '';
          newLink.disabled = true;
          try {
            await api(`/api/v1/invitations/${id}/link`, { method: 'POST', body: {} });
            toast(`New link for ${inv.email}. Earlier links no longer work.`);
            refreshList();
          } catch (e) { rowErr.textContent = e.message; newLink.disabled = false; disarm(); }
        })
      : null;
    const signInLink = pending && passwordSignInOn()
      ? el('button', { type: 'button', onclick: async () => {
          rowErr.textContent = '';
          signInLink.disabled = true;
          try { await issuePasswordLink(inv.email, 'setup', linkOut); } catch (e) { rowErr.textContent = e.message; }
          signInLink.disabled = false;
        } }, 'Copy sign-in link')
      : null;
    // Invite again (R14): a new invitation and link for an expired or revoked
    // row. A 409 carries the address's live invitation, shown instead.
    const again = inv.status === 'expired' || inv.status === 'revoked'
      ? el('button', { type: 'button', onclick: async () => {
          rowErr.textContent = '';
          again.disabled = true;
          try {
            const r = await api(`/api/v1/invitations/${id}/reinvite`, { method: 'POST', body: {} });
            showOut(inviteResultRow({ ...r.invitation, created: true }, ctx));
            toast(`Invited ${inv.email} again`);
            refreshList();
          } catch (e) {
            const live = e.body?.error?.invitation ?? e.body?.invitation;
            if (e.status === 409 && live) showOut(inviteResultRow({ ...live, created: false }, ctx));
            else rowErr.textContent = e.message;
          }
          again.disabled = false;
        } }, 'Invite again')
      : null;
    const revoke = pending || inv.status === 'accepted'
      ? armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
          rowErr.textContent = '';
          revoke.disabled = true;
          try {
            await api(`/api/v1/invitations/${id}`, { method: 'DELETE' });
            toast(`Invitation for ${inv.email} revoked`);
            refreshList();
          } catch (e) { rowErr.textContent = e.message; revoke.disabled = false; disarm(); }
        })
      : null;
    const actions = [
      pending ? copyMessageButton(() => inviteMessage(inv, ctx), linkOut) : null,
      pending ? copyButton(() => inv.link || ctx.signInUrl) : null,
      newLink,
      signInLink,
      again,
      inv.status === 'accepted' && inv.acceptedUserId
        ? el('a', { href: `#/users?focus=${encodeURIComponent(inv.acceptedUserId)}` }, 'Open person')
        : null,
      revoke,
    ];
    const descriptions = [
      ['message', 'Copy this invitation message'], ['copy', 'Copy the invitation link'],
      ['refresh', 'Replace this link. Earlier links stop working.'], ['key', 'Create a one-time password sign-in link'],
      ['send', 'Invite this person again'], ['person', 'Open this person’s account'], ['revoke', 'Revoke this invitation'],
    ];
    actions.forEach((node, index) => actionIcon(node, ...descriptions[index]));
    const check = el('input', { type: 'checkbox', 'aria-label': `Select invitation for ${inv.email}`, checked: selected.has(inv.id) ? 'checked' : null, onchange: () => {
      if (check.checked) selected.add(inv.id); else selected.delete(inv.id); syncSelection();
    } }); rowChecks.set(inv.id, check);
    const avatar = el('span', { class: 'invite-avatar', 'aria-hidden': 'true' }, initialsOf('', inv.email));
    const projects = inv.projects ?? [];
    return el('tr', { 'data-invitation-id': inv.id },
      el('td', {}, check),
      el('td', { title: inv.email }, el('div', { class: 'invite-account' }, avatar, el('span', {}, inv.email)),
        el('div', { class: 'invite-provenance muted' }, `Invited by ${inv.inviter?.name ?? '—'} · ${madeFrom(inv)}`),
        inv.groups?.length ? [' ', el('div', { class: 'muted' }, `Groups: ${inv.groups.map(groupLabel).join(', ')}`)] : null),
      el('td', {}, projects.length
        ? projects.map((p) => `${p.name || 'A removed project'} (${projectRoleLabel(p.role)})`).join(', ')
        : el('span', { class: 'muted' }, 'none')),
      el('td', { 'data-sort': String(INVITE_STATUS_RANK[inv.status] ?? 9) },
        el('span', { class: `status ${INVITE_STATUS_CLASS[inv.status] ?? ''}` }, statusText),
        passwordText ? [' ', el('div', { class: 'muted' }, passwordText)] : null),
      whenCell(inv.status === 'accepted' ? inv.acceptedAt : inv.expiresAt),
      el('td', {}, el('div', { class: 'invite-row-actions' }, ...actions.filter(Boolean)), rowErr));
  }
  function renderList(invitations) {
    currentInvitations = invitations; rowChecks.clear();
    for (const id of selected) if (!invitations.some(inv => inv.id === id)) selected.delete(id);
    // Pending first, then expired (Invite again), then accepted, each newest
    // first; revoked rows fold away under their own heading.
    const ordered = invitations.slice().sort((a, b) =>
      (INVITE_STATUS_RANK[a.status] ?? 9) - (INVITE_STATUS_RANK[b.status] ?? 9) || String(b.createdAt).localeCompare(String(a.createdAt)));
    const filtered = ordered.filter(inv => (statusFilter === 'all' || inv.status === statusFilter) && (!query || [inv.email, inv.status, inv.inviter?.name, ...(inv.projects ?? []).map(p => p.name)].filter(Boolean).join(' ').toLowerCase().includes(query)));
    visibleInvitations = filtered;
    const live = filtered.filter(i => i.status !== 'revoked');
    const revoked = filtered.filter(i => i.status === 'revoked');
    const table = (rows) => dataTable(
      [{ label: 'Select', sort: false, w: '1%' }, 'Account', 'Projects', 'Status', { label: 'Ends or accepted', sort: 'date' }, { label: 'Actions', w: '1%', sort: false }],
      rows.map(invitationRow), { sortable: true, filter: false, csv: true, csvName: 'invitations' });
    const bearer = live.some((i) => i.status === 'pending' && i.passwordSetup && i.password !== 'set');
    const card = el('div', { class: 'stack' },
      live.length
        ? table(live)
        : el('p', { class: 'empty' }, 'No open invitations. Invite someone above.'),
      linkOut,
      revoked.length
        ? el('details', { class: 'ov-section', ...(statusFilter === 'revoked' || query ? { open: 'true' } : {}) },
            el('summary', {}, el('span', { class: 'detail-h section-h' }, `Revoked (${revoked.length})`)),
            table(revoked))
        : null,
      bearer
        ? el('p', { class: 'sub flush' }, 'Anyone with the link of an invitation that can set a password can set that password until it is used. Send those links privately.')
        : null);
    listBody.replaceChildren(card); syncSelection();
  }
  async function refreshList() {
    try { renderList((await api('/api/v1/invitations')).invitations ?? []); }
    catch { /* keep the current list on a transient error */ }
  }
  renderList(data.invitations ?? []); syncSelection();
  return el('div', { class: 'stack invitations-workspace' },
    el('details', { class: 'invite-compose' }, el('summary', {}, navIcon('users'), 'Invite people'), form), listHost);
}

// ── access requests (plans/74 invite spec 4.3) ───────────────────────────────
// Requests to join the workspace, to use another account for an invitation,
// and to open or edit a project, listed for the people who may answer them
// (GET /api/v1/access-requests, R10). The server checks the approver again
// on every answer, and a request someone else answered first comes back as
// 409 with who answered it.
const REQUEST_ANSWERED_DAYS = 7;
// The 409s that close a request as expired, in words.
const REQUEST_ENDED = {
  REQUESTER_UNAVAILABLE: 'Not approved. Their account is turned off, so the request is closed.',
  INVITATION_ENDED: 'Not approved. The invitation has ended, so the request is closed.',
  PROJECT_ARCHIVED: 'Not approved. The project is archived, so the request is closed.',
};
const requesterName = (req) => req.name || req.email;

/** What a request asks for, as the Asks for column says it. */
function requestAsksFor(req, workspace) {
  if (req.kind === 'join') return `Join ${workspace}`;
  if (req.kind === 'switch') {
    return `Use this account for ${req.invitation?.maskedEmail ?? 'another address'}’s invitation${req.project ? ` (${req.project.name})` : ''}`;
  }
  const verb = req.role === 'editor' ? 'Edit' : req.role === 'manager' ? 'Manage' : 'View';
  const via = req.session ? ` (from the ${req.session.name ? `${req.session.name} link` : 'session link'})` : '';
  return `${verb} ${req.project?.name ?? 'a project'}${via}`;
}

/** How a request was answered, for a row whose actions are done. */
function requestAnswer(r) {
  if (!r) return 'Someone else already answered this request.';
  const who = r.answeredBy?.name ?? 'Someone';
  const at = r.answeredAt ? ` ${relTime(r.answeredAt)}` : '';
  switch (r.status) {
    case 'approved': return `${who} approved this${at}${r.answerRole ? ` as ${projectRoleLabel(r.answerRole)}` : ''}`;
    case 'declined': return `${who} declined this${at}`;
    case 'withdrawn': return `They withdrew this${at}`;
    case 'superseded': return `They got access another way${at}`;
    case 'expired': return 'Expired before anyone answered';
    default: return 'Waiting';
  }
}

/** The Requests card at the top of People, or null when there is nothing
 *  to show: no request to answer and no permission to invite. */
async function requestsSection(canInvite, focusRequestId = '') {
  const since = new Date(Date.now() - REQUEST_ANSWERED_DAYS * 86_400_000).toISOString();
  let open;
  let answered;
  let orgConfig;
  try {
    [open, answered, orgConfig] = await Promise.all([
      api('/api/v1/access-requests?status=open').then((r) => r.requests ?? []),
      api(`/api/v1/access-requests?status=answered&since=${encodeURIComponent(since)}`).then((r) => r.requests ?? []).catch(() => []),
      orgConfigSoon(),
    ]);
  } catch (e) {
    // 404: a server without request routes. Without user.invite the card is
    // only for requests, so a failure hides it.
    if (e.status === 404 || !canInvite) return null;
    return el('div', { class: 'card' }, el('h2', {}, 'Requests'), el('p', { class: 'form-err', role: 'status' }, e.message));
  }
  if (!open.length && !answered.length && !canInvite) return null;
  const ctx = inviteContext(null, orgConfig);
  // Approving a join can also add the person to a project the approver
  // manages; the list loads only when a join request is waiting.
  const manageable = open.some((r) => r.kind === 'join')
    ? await api('/api/v1/projects').then((r) => (r.projects ?? []).filter((p) => p.myRole === 'manager' || p.myRole === 'owner')).catch(() => [])
    : [];

  open.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  answered = answered.filter((r) => !r.answeredAt || r.answeredAt >= since)
    .sort((a, b) => String(b.answeredAt ?? '').localeCompare(String(a.answeredAt ?? '')));
  let waiting = open.length;
  const count = el('span', { class: 'muted' });
  const syncCount = () => {
    count.textContent = waiting ? ` (${waiting} waiting)` : '';
    count.dispatchEvent(new CustomEvent('requests-count', { bubbles: true, detail: waiting }));
  };
  syncCount();
  const resultHost = el('div');

  const roleSelect = (label, selected) => el('select', { 'aria-label': label },
    ...ctx.projectRoles.map((r) => el('option', { value: r, ...(r === selected ? { selected: 'selected' } : {}) }, projectRoleLabel(r))));
  const whoCell = (req) => el('td', { title: req.email },
    el('div', {}, requesterName(req)),
    req.name ? [' ', el('div', { class: 'muted' }, req.email)] : null,
    req.provider ? [' ', el('span', { class: 'chip' }, req.provider)] : null);
  const asksCell = (req) => el('td', {}, requestAsksFor(req, ctx.workspace),
    req.kind === 'switch'
      ? [' ', el('p', { class: 'sub flush' }, `Someone with the invitation for ${req.invitation?.maskedEmail ?? 'another address'} signed in as ${req.email}. Approve only if you know the address belongs to the same person.`)]
      : null);
  const askedCell = (req) => el('td', { 'data-sort': req.createdAt ?? '', title: when(req.createdAt) }, relTime(req.createdAt));

  /** After an approved join or switch the person has no account to tell
   *  them, so the approver gets the message to send. */
  function showApproved(req, r) {
    if (req.kind === 'project' || r.outcome === 'added') return;
    const text = r.message?.text || (r.invitation ? inviteMessage({ ...r.invitation, link: r.link ?? r.invitation.link }, ctx) : '');
    if (!text) return;
    const out = el('div');
    resultHost.replaceChildren(el('div', { class: 'card mint-out' },
      el('p', { class: 'flush' }, `Approved. Tell ${req.email}:`),
      el('p', { class: 'mono url-line', style: 'white-space:pre-line' }, text),
      el('p', { class: 'flush' }, copyMessageButton(() => text, out, 'Message copied')),
      out));
    scrollIntoViewMotionSafe(resultHost);
  }

  function openRow(req) {
    const cell = el('td');
    const err = errSpan();
    const name = requesterName(req);
    const roleSel = req.kind === 'project'
      ? roleSelect(`Role for ${name}`, ctx.projectRoles.includes(req.role) ? req.role : ctx.projectRoles[0])
      : null;
    const projectSel = req.kind === 'join' && manageable.length
      ? el('select', { 'aria-label': `Also add ${name} to a project` },
          el('option', { value: '' }, 'No project'),
          ...manageable.map((p) => el('option', { value: p.id }, p.name)))
      : null;
    const joinRoleSel = projectSel
      ? roleSelect(`Project role for ${name}`, ctx.projectRoles.includes('editor') ? 'editor' : ctx.projectRoles[0])
      : null;
    if (joinRoleSel) {
      joinRoleSel.disabled = true;
      projectSel.addEventListener('change', () => { joinRoleSel.disabled = !projectSel.value; });
    }
    const settle = (node) => {
      cell.replaceChildren(node);
      waiting = Math.max(0, waiting - 1);
      syncCount();
    };
    const answer = async (verb) => {
      err.textContent = '';
      approveBtn.disabled = true;
      declineBtn.disabled = true;
      const body = verb === 'decline' ? {}
        : roleSel ? { role: roleSel.value }
          : projectSel?.value ? { projectId: projectSel.value, role: joinRoleSel.value } : {};
      try {
        const r = await api(`/api/v1/access-requests/${encodeURIComponent(req.id)}/${verb}`, { method: 'POST', body });
        settle(el('span', {}, requestAnswer(r.request ?? { status: verb === 'approve' ? 'approved' : 'declined' })));
        if (verb === 'approve') showApproved(req, r);
        toast(verb === 'approve' ? `Approved the request from ${name}` : `Declined the request from ${name}`);
      } catch (e) {
        if (e.status === 409 && e.code === 'ALREADY_ANSWERED') {
          settle(el('span', {}, requestAnswer(e.body?.error?.request ?? e.body?.request ?? null)));
        } else if (e.status === 409 && REQUEST_ENDED[e.code]) {
          settle(el('span', { class: 'form-err', role: 'status' }, REQUEST_ENDED[e.code]));
        } else {
          err.textContent = e.message;
          approveBtn.disabled = false;
          declineBtn.disabled = false;
        }
      }
    };
    const approveBtn = el('button', { type: 'button', class: 'primary', onclick: () => answer('approve') }, 'Approve');
    const declineBtn = el('button', { type: 'button', onclick: () => answer('decline') }, 'Decline');
    cell.append(...spaced([roleSel, projectSel, joinRoleSel, approveBtn, declineBtn]), err);
    return el('tr', {
      'data-request-id': req.id,
      class: focusRequestId && req.id === focusRequestId ? 'is-focused-item' : null,
      ...(focusRequestId && req.id === focusRequestId ? { 'data-doc-anchor': 'true' } : {}),
    }, whoCell(req), asksCell(req), el('td', {}, req.note ?? ''), askedCell(req), cell);
  }
  const answeredRow = (req) => el('tr', {}, whoCell(req), asksCell(req), el('td', {}, req.note ?? ''), askedCell(req),
    el('td', {}, requestAnswer(req)));

  const columns = (last) => ['Who', 'Asks for', 'Note', { label: 'Asked', sort: 'date' }, last];
  return el('div', { class: 'card stack', 'data-waiting': open.length },
    el('h2', { class: 'flush' }, 'Requests', count),
    resultHost,
    open.length
      ? dataTable(columns({ label: 'Actions', sort: false }), open.map(openRow), { sortable: true })
      : el('p', { class: 'empty' }, 'No requests waiting.'),
    answered.length
      ? el('details', { class: 'ov-section' },
          el('summary', {}, el('span', { class: 'detail-h section-h' }, `Answered (${answered.length})`)),
          dataTable(columns('Answer'), answered.map(answeredRow), { sortable: true }))
      : null);
}

async function viewUsers(main, params) {
  const state = { q: '', prefix: '', role: '', group: '', status: '', sort: 'name', dir: 'asc', page: 1, pageSize: 50 };
  const buildQuery = () => {
    const p = new URLSearchParams();
    for (const k of ['q', 'prefix', 'role', 'group', 'status', 'sort', 'dir']) if (state[k]) p.set(k, state[k]);
    p.set('page', String(state.page));
    p.set('pageSize', String(state.pageSize));
    return p.toString();
  };

  // First load throws to route() so a non-admin gets the clean 403 view; the
  // group registry is best-effort (it drives the group filter + local editor).
  const [groupsResp, firstData] = await Promise.all([
    api('/api/v1/groups').catch(() => ({ groups: [] })),
    api(`/api/v1/users?${buildQuery()}`),
  ]);
  let allGroups = groupsResp.groups ?? [];
  const localGroups = () => allGroups.filter((g) => g.source === 'local');

  // The tool list (per-user grant picker) is fetched lazily on first detail open.
  let toolsCache = null;
  const loadTools = async () => (toolsCache ??= (await api('/api/v1/policy/tools').catch(() => ({ tools: [] }))).tools ?? []);

  // ── filter controls — OUTSIDE the results container so they keep focus ──────
  const searchInput = el('input', { type: 'search', placeholder: 'Search name or email…', value: state.q, 'aria-label': 'Search people' });
  let debounce = null;
  searchInput.oninput = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { state.q = searchInput.value.trim(); state.page = 1; refetch(); }, 250);
  };
  const filterSel = (key, ...opts) => {
    const sel = el('select', {}, ...opts);
    sel.value = state[key];
    sel.onchange = () => { state[key] = sel.value; state.page = 1; syncFiltersLabel(); refetch(); };
    return sel;
  };
  const roleSel = filterSel('role', el('option', { value: '' }, 'Any role'), ...ROLE_CHOICES.map((r) => el('option', { value: r }, r)));
  // Groups can be many → a searchable combobox rather than a long <select>.
  const groupBox = searchSelect(allGroups.map((g) => ({ value: g.name, label: g.name })),
    { placeholder: 'Any group', value: state.group, onchange: (v) => { state.group = v; state.page = 1; syncFiltersLabel(); refetch(); } });
  const statusSel = filterSel('status', el('option', { value: '' }, 'Any status'),
    el('option', { value: 'active' }, 'Active'), el('option', { value: 'disabled' }, 'Disabled'));

  // Progressive disclosure: Search is the everyday control and stays visible;
  // the narrower filters fold away, with the summary carrying an active count
  // so hidden state is never invisible state.
  const filtersLabel = el('span', { class: 'detail-h section-h' }, 'Filters');
  const syncFiltersLabel = () => {
    const n = ['role', 'group', 'status'].filter((k) => state[k]).length;
    filtersLabel.textContent = n ? `Filters (${n} active)` : 'Filters';
  };
  syncFiltersLabel();
  const filters = el('div', { class: 'card' },
    el('div', { class: 'formrow' },
      field('Search', searchInput)),
    el('details', { class: 'ov-section filters-more' },
      el('summary', {}, filtersLabel),
      el('div', { class: 'formrow' },
        field('Role', roleSel),
        field('Group', groupBox.node),
        field('Status', statusSel))));

  // '/' focuses search from anywhere in the directory (self-removing once the
  // view is torn down — the input is no longer connected).
  const onSlash = (e) => {
    if (!searchInput.isConnected) { document.removeEventListener('keydown', onSlash); return; }
    if (e.key !== '/' || e.defaultPrevented) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  };
  document.addEventListener('keydown', onSlash);
  searchInput.title = 'Press / to focus';

  // ── jump-to-letter — server-side prefix filter, composes with everything
  // above. At thousands of people this is the fast path to a name you can
  // see in your head but can't quite spell for search. '#' catches names
  // that don't start with a–z (digits, CJK, …).
  const alphaBtns = new Map();
  const syncAlpha = () => {
    for (const [val, b] of alphaBtns) {
      const on = state.prefix === val;
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('active', on);
    }
  };
  const alphaBtn = (val, text) => {
    const b = el('button', {
      type: 'button', class: 'alpha-btn',
      'aria-label': val === '' ? 'All names' : val === '#' ? 'Names not starting with a letter' : `Names starting with ${text}`,
      onclick: () => { state.prefix = state.prefix === val ? '' : val; state.page = 1; syncAlpha(); refetch(); },
    }, text);
    alphaBtns.set(val, b);
    return b;
  };
  const alphaBar = el('div', { class: 'alpha-bar', role: 'group', 'aria-label': 'Jump to names starting with' },
    alphaBtn('', 'All'),
    ...Array.from({ length: 26 }, (_, i) => alphaBtn(String.fromCharCode(97 + i), String.fromCharCode(65 + i))),
    alphaBtn('#', '#'));
  syncAlpha();

  const results = el('div', { class: 'stack' });
  const detailHost = el('div', { class: 'stack' });

  // Sortable column header — reuses dataTable by passing a button NODE as the
  // header label (th() appends whatever label it's given).
  const sortBtn = (label, key) => {
    const active = state.sort === key;
    return el('button', {
      class: `col-sort${active ? ' active' : ''}`,
      'aria-label': `Sort by ${label}${active ? (state.dir === 'asc' ? ', ascending' : ', descending') : ''}`,
      onclick: () => {
        if (state.sort === key) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
        else { state.sort = key; state.dir = 'asc'; }
        state.page = 1;
        refetch();
      },
    }, label, active ? el('span', { class: 'sort-caret', 'data-dir': state.dir === 'asc' ? 'asc' : 'desc', 'aria-hidden': 'true' }) : null);
  };

  function userRow(u) {
    const open = () => openDetail(u);
    // Name is a real link for keyboard access; the whole row is a mouse target.
  const nameLink = el('a', { class: 'link-btn', href: '#/users', onclick: (e) => { e.preventDefault(); e.stopPropagation(); open(); } }, u.name);
    return el('tr', { class: 'row-click', onclick: open },
      el('td', {}, el('div', { class: 'invite-account' },
        el('span', { class: 'invite-avatar', 'aria-hidden': 'true' }, initialsOf(u.name, u.email)),
        nameLink), u.disabled ? el('span', { class: 'status revoked', style: 'margin-left:8px' }, 'disabled') : null),
      el('td', { title: u.email }, u.email),
      el('td', {}, u.title ?? '—'),
      el('td', {}, el('span', { class: 'chip' }, u.role)),
      el('td', { title: u.groups.join(', ') }, u.groups.length ? u.groups.map(groupLabel).join(', ') : '—'),
      el('td', {}, when(u.lastSeenAt)));
  }

  function renderResults(data) {
    const { users, total, page, pageSize } = data;
    const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
    const end = Math.min(total, page * pageSize);
    announce(`${fmt(total)} ${total === 1 ? 'person' : 'people'} match`);

    const pageSizeSel = el('select', { 'aria-label': 'People per page' },
      ...[25, 50, 100, 200].map((n) => el('option', { value: n, selected: n === pageSize ? 'selected' : null }, `${n} / page`)));
    pageSizeSel.onchange = () => { state.pageSize = Number(pageSizeSel.value); state.page = 1; refetch(); };
    const prevBtn = el('button', { disabled: page <= 1 ? 'true' : null, onclick: () => { state.page = page - 1; refetch(); } }, '‹ Prev');
    const nextBtn = el('button', { disabled: end >= total ? 'true' : null, onclick: () => { state.page = page + 1; refetch(); } }, 'Next ›');

    const mobileSort = el('select', { class: 'tbl-sort-mobile', 'aria-label': 'Sort people', onchange: event => {
      [state.sort, state.dir] = event.target.value.split(':'); state.page = 1; refetch();
    } }, ...[['name', 'Name'], ['email', 'Email'], ['role', 'Role'], ['lastSeen', 'Last seen']].flatMap(([key, label]) =>
      ['asc', 'desc'].map(dir => el('option', { value: `${key}:${dir}` }, `${label} · ${dir === 'asc' ? 'ascending' : 'descending'}`))));
    mobileSort.value = `${state.sort}:${state.dir}`;
    results.replaceChildren(el('div', { class: 'card' },
      el('div', { class: 'list-bar' },
        el('h2', { class: 'flush' }, 'People'),
        el('span', { class: 'muted' }, total ? `${fmt(start)}–${fmt(end)} of ${fmt(total)}` : 'no matches')),
      mobileSort,
      users.length
        ? dataTable(
            [{ label: sortBtn('Name', 'name') }, { label: sortBtn('Email', 'email') }, 'Title',
              { label: sortBtn('Role', 'role') }, 'Groups', { label: sortBtn('Last seen', 'lastSeen') }],
            users.map(userRow),
            // The directory is server-paged/-sorted/-searched (it can hold
            // thousands of people) — client QoL here would double the controls.
            { sortable: false, filter: false, paginate: false })
        : el('p', { class: 'empty' }, 'No people match these filters.'),
      el('div', { class: 'pager' }, prevBtn, pageSizeSel, nextBtn)));
  }

  // Re-fetch guard: a superseded (stale) response must never overwrite a newer
  // one — each fetch takes a sequence number and only the latest renders.
  let reqSeq = 0;
  async function refetch() {
    const seq = ++reqSeq;
    try {
      const data = await api(`/api/v1/users?${buildQuery()}`);
      if (seq === reqSeq) renderResults(data);
    } catch (e) {
      if (seq === reqSeq) results.replaceChildren(el('div', { class: 'card' }, el('p', { class: 'form-err', role: 'status' }, e.message)));
    }
  }

  // ── account inspector ──────────────────────────────────────────────────────
  // The web shell uses native dialog for modal focus containment. The console
  // follows that lifecycle without pulling its router/build into this shell.
  let activeDetail = null;
  async function openDetail(initialU) {
    activeDetail?.close(false, true);
    const opener = document.activeElement;
    let u = initialU, grants = [], identities = null, password = null;
    let closed = false, activeTab = 'overview', savingGroups = false;
    let groupDraft = new Set(u.localGroups ?? []), newGroupDraft = '';
    let tabs;
    const dialog = el('dialog', { class: 'detail-sheet', 'aria-label': `Account: ${u.name}` });
    const content = el('div', { class: 'account-content' });
    const footer = el('div', { class: 'account-footer', hidden: 'true' });
    const heading = el('h2', { class: 'flush', tabindex: '-1' }, u.name);
    const closeButton = el('button', { type: 'button', 'aria-label': 'Close account', onclick: () => requestClose() }, 'Close');
    const header = el('div', { class: 'account-header' },
      el('span', { class: 'invite-avatar account-avatar', 'aria-hidden': 'true' },
        initialsOf(u.name, u.email)),
      el('div', { class: 'account-title' }, el('span', { class: 'account-eyebrow' }, 'Account'), heading,
        el('p', { class: 'sub flush' }, u.email)), closeButton);
    const isCurrent = () => !closed && activeDetail?.dialog === dialog && detailHost.isConnected;
    const groupsDirty = () => groupDraft.size !== (u.localGroups ?? []).length || (u.localGroups ?? []).some(name => !groupDraft.has(name));
    const closeDetail = (restoreFocus = true, immediate = false) => {
      if (closed) return;
      closed = true;
      window.removeEventListener('hashchange', onNavigate);
      if (activeDetail?.dialog === dialog) activeDetail = null;
      if (activeAccountInspector?.dialog === dialog) activeAccountInspector = null;
      const notification = dialog.querySelector('#toast');
      if (notification) document.body.append(notification);
      document.documentElement.classList.remove('account-inspector-open');
      const finish = () => {
        if (dialog.open) dialog.close();
        dialog.remove();
        if (restoreFocus && !activeDetail && opener?.isConnected) opener.focus();
      };
      if (immediate || !dialog.open || typeof dialog.animate !== 'function' || consoleReducedMotion()) {
        finish();
        return;
      }
      const mobile = typeof matchMedia === 'function' && matchMedia('(max-width: 700px)').matches;
      const outTransform = mobile ? 'translateY(100%)' : 'translateX(100%)';
      const easing = (typeof getComputedStyle === 'function' && getComputedStyle(dialog).getPropertyValue('--ease-in').trim())
        || 'cubic-bezier(.64, 0, .78, 0)';
      dialog.classList.add('is-closing');
      try {
        const anim = dialog.animate(
          [{ transform: 'translate3d(0, 0, 0)' }, { transform: outTransform }],
          { duration: 140, easing, fill: 'forwards' },
        );
        if (anim?.finished && typeof anim.finished.then === 'function') anim.finished.then(finish, finish);
        else finish();
      } catch {
        finish();
      }
    };
    const requestClose = (afterClose = closeDetail) => {
      if (savingGroups) { announce('Wait for the local groups to finish saving.'); return; }
      if (!groupsDirty() && !newGroupDraft.trim()) { afterClose(); return; }
      footer.hidden = false;
      const keep = el('button', { type: 'button', onclick: () => { updateDraftNotice(); tabs?.select('access', true); } }, 'Keep editing');
      footer.replaceChildren(el('p', { class: 'flush', role: 'status' }, 'Discard your unsaved group changes?'),
        el('div', { class: 'account-footer-actions' }, keep,
          el('button', { type: 'button', class: 'danger', onclick: () => afterClose() }, 'Discard changes')));
      keep.focus();
    };
    const updateDraftNotice = () => {
      footer.hidden = !groupsDirty() && !newGroupDraft.trim();
      footer.replaceChildren(el('p', { class: 'flush', role: 'status' }, savingGroups ? 'Saving local groups…' : 'Unsaved group changes'),
        el('button', { type: 'button', onclick: () => tabs?.select('access', true) }, 'Review changes'));
    };
    // Removing a route closes its inspector, including while detail reads or
    // mutations are in flight. Their late replies cannot reopen an old account.
    const openedHash = location.hash;
    const onNavigate = () => {
      if (location.hash !== openedHash && !groupsDirty() && !newGroupDraft.trim() && !savingGroups) closeDetail(false, true);
    };
    window.addEventListener('hashchange', onNavigate);
    dialog.addEventListener('cancel', event => { event.preventDefault(); requestClose(); });
    dialog.addEventListener('close', () => closeDetail());
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) requestClose();
    });
    activeDetail = { dialog, close: closeDetail };
    activeAccountInspector = { dialog, close: closeDetail, isDirty: () => groupsDirty() || !!newGroupDraft.trim(),
      isBusy: () => savingGroups, requestDiscard: requestClose };
    content.append(loadingCard(`account details for ${u.name}`));
    dialog.append(header, content, footer, el('div', { class: 'sr-only sheet-live', 'aria-live': 'polite' }));
    detailHost.replaceChildren(dialog);
    document.documentElement.classList.add('account-inspector-open');
    dialog.showModal();
    heading.focus();
    const [tools, grantReply, signIns] = await Promise.all([
      loadTools(), api('/api/v1/grants').catch(() => null),
      api(`/api/v1/users/${encodeURIComponent(u.id)}/identities`).catch(() => null),
    ]);
    if (!isCurrent()) return;
    grants = grantReply?.grants ?? [];
    identities = signIns?.identities ?? null; password = signIns?.password ?? null;
    renderDetail();

    function renderDetail() {
      if (!isCurrent()) return;
      heading.textContent = u.name;
      const previousFocus = dialog.contains(document.activeElement) ? document.activeElement : null;
      const focusLabel = previousFocus?.getAttribute('aria-label') || previousFocus?.textContent;
      tabs = sectionTabs('Account', [
        { id: 'overview', label: 'Overview', content: identityBlock() },
        { id: 'access', label: 'Groups & tools', count: (u.groups ?? []).length,
          content: el('div', { class: 'stack' },
            el('section', {}, el('h3', {}, 'Group membership'), groupsBlock()),
            el('section', {},
              headingWithTip('h3', 'Individual tool access', 'Give this person one tool their groups do not see. Their groups stay as they are.'),
              toolAccessBlock())) },
        { id: 'security', label: 'Sign-in & security',
          content: el('div', { class: 'stack' }, ...(password ? [passwordBlock()] : []),
            ...(identities ? [el('section', {},
              headingWithTip('h3', `Linked sign-ins (${identities.length})`,
                'The accounts this person signs in with. A new sign-in joins this person when its provider confirms the same email address, or when they add it from their own profile. Removing one stops it signing in as this person and signs this person out everywhere, so a session it opened ends too; if its provider confirms a matching email, its next sign-in can link it again. Removing an email and password sign-in deletes the password: it works again only after a new password link.'),
              signInsBlock())] : []), lockoutBlock()) },
      ], activeTab, id => { activeTab = id; });
      content.replaceChildren(tabs.element);
      updateDraftNotice();
      // A save replaces controls, so return keyboard users to the same action
      // or the current tab instead of leaving focus on the document body.
      if (previousFocus && !previousFocus.isConnected) {
        const candidate = [...dialog.querySelectorAll('button, input, select')].find(node =>
          !node.closest('[hidden]') && (node.getAttribute('aria-label') || node.textContent) === focusLabel);
        if (candidate && !candidate.disabled) candidate.focus(); else tabs.select(activeTab, true);
      }
    }

    function identityBlock() {
      const cell = (label, value) => el('div', { class: 'idy' }, el('div', { class: 'idy-l' }, label), el('div', { class: 'idy-v' }, value));
      return el('div', { class: 'stack' },
        el('div', { class: 'idy-grid' },
          cell('Name', u.name),
          cell('Email', u.email),
          cell('Title', u.title ?? '—'),
          cell('Role', el('span', { class: 'chip' }, u.role)),
          cell('Account access', el('span', { class: `status ${u.disabled ? 'revoked' : 'live'}` }, u.disabled ? 'Disabled' : 'Active')),
          cell('Account ID', el('div', { class: 'stack' }, el('span', { class: 'mono' }, u.id), copyButton(() => u.id, 'Copy ID'))),
          cell('Last seen', when(u.lastSeenAt)),
          ...(password ? [cell('Password', password.set ? (password.lockedUntil ? 'Set, locked' : 'Set') : 'Not set')] : [])),
        el('p', { class: 'sub', style: 'margin:8px 0 0' }, `${idpName()} manages name, email, title and role. Role follows group membership.`));
    }

    // Email and password: a one-time link to set or replace this person's
    // password, for the address that holds it (else the account's own).
    function passwordBlock() {
      const err = errSpan();
      const out = el('div');
      const btn = el('button', { type: 'button', onclick: async () => {
        err.textContent = '';
        btn.disabled = true;
        try { await issuePasswordLink(password.email, password.set ? 'reset' : 'setup', out); } catch (e) { err.textContent = e.message; }
        btn.disabled = false;
      } }, 'Copy password link');
      // Ten wrong passwords in a row lock it for a while; anyone can cause
      // that by guessing, so an admin can lift it without a new password.
      const unlock = password.lockedUntil
        ? el('button', { type: 'button', onclick: async () => {
            err.textContent = '';
            unlock.disabled = true;
            try {
              await api(`/api/v1/users/${encodeURIComponent(u.id)}/password/unlock`, { method: 'POST' });
              password = { ...password, lockedUntil: undefined };
              announce('Password unlocked');
              renderDetail();
            } catch (e) { err.textContent = e.message; unlock.disabled = false; }
          } }, 'Unlock')
        : null;
      return el('div', { class: 'stack' },
        el('p', { class: 'sub flush' }, password.set
          ? `Signs in with a password as ${password.email}. A new link lets them choose another; the current password keeps working until they do, and setting a new one signs them out everywhere.`
          : `No password yet. A link lets them set one and sign in as ${password.email}.`),
        password.lockedUntil
          ? el('p', { class: 'form-err flush', role: 'status' }, `Locked after too many wrong passwords, until ${when(password.lockedUntil)}.`)
          : null,
        el('p', { class: 'flush' }, btn, unlock ? ' ' : null, unlock),
        out, err);
    }

    // One person, many sign-ins: each IdP account linked to this person, and
    // a way to remove one. The sign-in the account was created with, and the
    // last one, cannot be removed (the server says which in unlinkBlocked).
    function signInsBlock() {
      const err = errSpan();
      const isPassword = (i) => (authConfig?.providers ?? []).some((p) => p.kind === 'password' && p.id === i.idp);
      const rows = identities.map((i) => {
        let action;
        if (i.canUnlink) {
          // Removing the password sign-in deletes the password itself, so
          // the confirm says so.
          action = armConfirmButton({ class: 'danger' }, 'Remove', isPassword(i) ? 'Really remove their password?' : 'Really remove?', async (disarm) => {
            err.textContent = '';
            action.disabled = true;
            try {
              await api(`/api/v1/users/${encodeURIComponent(u.id)}/identities/${encodeURIComponent(i.idp)}/${encodeURIComponent(i.subjectHash)}`, { method: 'DELETE' });
              identities = identities.filter((x) => x !== i);
              if (isPassword(i) && password) password = { ...password, set: false, lockedUntil: undefined };
              announce(isPassword(i) ? 'Password removed' : `${i.displayName} sign-in removed`);
              renderDetail();
            } catch (e) { err.textContent = e.message; action.disabled = false; disarm(); }
          });
        } else {
          action = el('span', { class: 'muted' }, i.unlinkBlocked === 'account' ? 'Created the account' : 'Only sign-in');
        }
        return el('tr', {},
          el('td', {}, i.displayName),
          el('td', {}, i.email ?? '—', i.email && !i.emailVerified ? el('span', { class: 'muted' }, ' (not verified)') : null),
          el('td', {}, i.lastLoginAt ? when(i.lastLoginAt) : 'never'),
          el('td', {}, action));
      });
      return el('div', { class: 'stack' },
        identities.length
          ? dataTable(['Provider', 'Email', 'Last sign-in', { label: 'Actions', w: '1%' }], rows)
          : el('p', { class: 'empty' }, 'No sign-ins recorded yet. One appears after this person next signs in.'),
        err);
    }

    function groupsBlock() {
      const err = errSpan();
      const idp = u.idpGroups ?? [];
      const checkedSet = groupDraft;
      const entries = localGroups().map((g) => {
        const cb = el('input', { type: 'checkbox', ...(checkedSet.has(g.name) ? { checked: 'checked' } : {}) });
        cb.addEventListener('change', () => { if (cb.checked) groupDraft.add(g.name); else groupDraft.delete(g.name); saveBtn.disabled = !groupsDirty(); updateDraftNotice(); });
        return { name: g.name, cb, node: el('label', { class: 'chk' }, cb, el('span', { title: g.name }, groupLabel(g.name)), g.description && !programmeGroupNames.has(g.name) ? el('span', { class: 'muted' }, ` · ${g.description}`) : null) };
      });

      const saveBtn = el('button', { class: 'primary', onclick: async () => {
        err.textContent = '';
        saveBtn.disabled = true; savingGroups = true; updateDraftNotice();
        const groups = [...groupDraft];
        try {
          u = await api(`/api/v1/users/${u.id}/local-groups`, { method: 'PUT', body: { groups } });
          groupDraft = new Set(u.localGroups ?? []); savingGroups = false;
          toast('Local groups saved');
          renderDetail();  // reflect the recomputed effective groups + role
          refetch();       // the list's Groups/Role columns show the effective set
        } catch (e) { err.textContent = e.message; saveBtn.disabled = false; savingGroups = false; updateDraftNotice(); }
      } }, 'Save local groups');
      saveBtn.disabled = !groupsDirty();

      // 'New local group' affordance (admin) — POST /api/v1/groups, then it
      // becomes an option here and in the group filter without a full reload.
      const newName = el('input', { placeholder: 'brand', value: newGroupDraft, 'aria-label': 'New local group name',
        oninput: event => { newGroupDraft = event.target.value; updateDraftNotice(); } });
      const newErr = errSpan();
      const addBtn = el('button', { onclick: async () => {
        const name = newName.value.trim();
        if (!name) { newErr.textContent = 'Name the group.'; return; }
        newErr.textContent = '';
        addBtn.disabled = true;
        try {
          const g = await api('/api/v1/groups', { method: 'POST', body: { name } });
          allGroups = [...allGroups, g].sort((a, b) => a.name.localeCompare(b.name));
          // The People filter's group search offers it at once too, as an
          // exact match (not a partial one that could snap to a longer name).
          groupBox.add({ value: g.name, label: g.name });
          newName.value = ''; newGroupDraft = '';
          announce(`Local group ${g.name} created`);
          renderDetail();
        } catch (e) { newErr.textContent = e.message; addBtn.disabled = false; }
      } }, 'Create');

      return el('div', { class: 'stack' },
        el('div', { class: 'gr-split' },
          el('div', {},
            el('div', { class: 'gr-label' }, 'IdP groups ', el('span', { class: 'muted' }, `· Managed by ${idpName()}`)),
            idp.length ? el('div', { class: 'chips' }, ...idp.map((g) => el('span', { class: 'chip' }, g))) : el('span', { class: 'muted' }, 'none')),
          el('div', {},
            el('div', { class: 'gr-label' }, 'Local groups ', el('span', { class: 'muted' }, '· editable')),
            entries.length
              ? el('div', { class: 'chk-list' }, ...entries.map((e) => e.node))
              : el('span', { class: 'muted' }, 'No local groups defined yet.'),
            el('p', {}, saveBtn), err)),
        el('div', { class: 'formrow newgrp' },
          field('New local group', newName),
          el('div', {}, addBtn)),
        newErr);
    }

    function toolAccessBlock() {
      const err = errSpan();
      const principal = `user:${u.id}`;
      const toolGrants = grants.filter((g) => g.principal === principal && g.action === 'tool.use' && g.effect === 'allow');
      const grantedIds = new Set(toolGrants.map((g) => g.resource.replace(/^tool:/, '')));

      const grantRows = toolGrants.map((g) => {
        const toolId = g.resource.replace(/^tool:/, '');
        const tool = tools.find((t) => t.id === toolId);
        const rm = armConfirmButton({ class: 'danger' }, 'Stop offering download', 'Stop this download?', async (disarm) => {
          err.textContent = '';
          rm.disabled = true;
          try {
            await api('/api/v1/grants', { method: 'DELETE', body: { principal, action: 'tool.use', resource: g.resource, effect: 'allow' } });
            grants = grants.filter((x) => !(x.principal === principal && x.action === 'tool.use' && x.resource === g.resource && x.effect === 'allow'));
            announce('Tool access removed');
            renderDetail();
          } catch (e) { err.textContent = e.message; rm.disabled = false; disarm(); }
        });
        return el('tr', {},
          el('td', {}, tool ? tool.name : toolId, el('div', { class: 'muted mono' }, toolId)),
          el('td', {}, rm));
      });

      const options = tools.filter((t) => !grantedIds.has(t.id));
      const toolSel = el('select', { 'aria-label': 'Tool to grant' }, ...options.map((t) => el('option', { value: t.id }, `${t.name} (${t.id})`)));
      const addBtn = el('button', { class: 'primary', onclick: async () => {
        err.textContent = '';
        addBtn.disabled = true;
        const resource = `tool:${toolSel.value}`;
        try {
          const r = await api('/api/v1/grants', { method: 'POST', body: { principal, action: 'tool.use', resource, effect: 'allow' } });
          grants = [...grants, r.grant ?? { principal, action: 'tool.use', resource, effect: 'allow' }];
          announce('Tool access granted');
          renderDetail();
        } catch (e) { err.textContent = e.message; addBtn.disabled = false; }
      } }, 'Grant access');

      return el('div', { class: 'stack' },
        toolGrants.length
          ? dataTable(['Tool', { label: 'Actions', w: '1%' }], grantRows)
          : el('p', { class: 'empty' }, 'This person sees only their groups’ tools.'),
        options.length
          ? el('div', { class: 'formrow newgrp' }, field('Add tool', toolSel), el('div', {}, el('label', {}, ' '), addBtn))
          : (tools.length ? el('p', { class: 'muted' }, 'Every tool is already granted individually.') : el('p', { class: 'muted' }, 'No tools available to grant.')),
        err);
    }

    function lockoutBlock() {
      const err = errSpan();
      const btn = armConfirmButton(
        { class: u.disabled ? 'primary' : 'danger' },
        u.disabled ? 'Re-enable access' : 'Disable access',
        u.disabled ? 'Really re-enable?' : 'Really disable?',
        async (disarm) => {
          err.textContent = '';
          btn.disabled = true;
          try {
            u = await api(`/api/v1/users/${u.id}/disabled`, { method: 'POST', body: { disabled: !u.disabled } });
            announce(u.disabled ? 'Access disabled' : 'Access re-enabled');
            renderDetail();
            refetch();
          } catch (e) { err.textContent = e.message; btn.disabled = false; disarm(); }
        });
      // "Sign out everywhere" — pre-expiry revocation without the lockout:
      // bumps the session epoch so every live session dies, but they can sign
      // back in immediately. Disabling already revokes on its own.
      const revokeErr = errSpan();
      const revokeBtn = armConfirmButton({}, 'Sign out everywhere', 'Really sign out?', async (disarm) => {
        revokeErr.textContent = '';
        revokeBtn.disabled = true;
        try {
          await api(`/api/v1/users/${u.id}/revoke-sessions`, { method: 'POST' });
          announce('Signed out everywhere');
        } catch (e) { revokeErr.textContent = e.message; }
        revokeBtn.disabled = false;
        disarm();
      });
      return el('div', { class: 'stack' },
        el('h3', {}, 'Account access'),
        el('p', { style: 'margin:0 0 6px' },
          u.disabled ? el('span', { class: 'status revoked' }, 'disabled') : el('span', { class: 'status live' }, 'active'),
          el('span', { class: 'sub', style: 'margin:0 0 0 10px' }, u.disabled
            ? 'Locked out. Their sessions are refused. Re-enabling restores access.'
            : 'Disabling locks the account instantly and kills live sessions. Disabling an owner is owner-only.')),
        el('p', {}, btn, ' ', revokeBtn), err, revokeErr);
    }
  }

  const hdr = await activityHeader('Sign-ins and account changes per day.', [
    { key: 'a', label: 'Sign-ins', match: ['auth.login'] },
    { key: 'b', label: 'Account changes', match: ['user.', 'group.'] },
  ]);
  // Invitations need user.invite (admin and owner by default, grantable).
  // Groups need grant.edit too; only an owner is offered IdP groups.
  const inviteGroups = !canAction('grant.edit') ? null
    : allGroups.filter((g) => g.source === 'local' || session?.user?.role === 'owner').map((g) => ({ name: g.name, source: g.source }));
  // Each task gets its own panel; requests keep a visible waiting count.
  const [invites, requests] = await Promise.all([
    canAction('user.invite') ? invitationsSection(inviteGroups) : null,
    requestsSection(canAction('user.invite'), params?.get?.('request') || ''),
  ]);
  const tabs = sectionTabs('People', [
    { id: 'directory', label: 'Directory', count: firstData.total, content: el('div', {}, filters, firstData.total > 50 ? alphaBar : null, results) },
    ...(invites ? [{ id: 'invitations', label: 'Invitations', content: invites }] : []),
    ...(requests ? [{ id: 'requests', label: 'Access requests', count: Number(requests.dataset.waiting), content: requests }] : []),
    ...(hdr ? [{ id: 'activity', label: 'Activity', content: hdr }] : []),
  ], params?.get?.('tab'));
  requests?.addEventListener('requests-count', event => tabs.setCount('requests', event.detail));
  const inviteButton = invites ? el('button', { class: 'primary page-action', type: 'button', onclick: () => {
    tabs.select('invitations');
    const compose = invites.querySelector('.invite-compose');
    if (compose) compose.open = true;
    invites.querySelector('textarea')?.focus();
  } }, navIcon('users'), 'Invite people') : null;
  main.replaceChildren(
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'People', 'Manage accounts, invitations and workspace access.'),
      inviteButton),
    tabs.element, detailHost);
  renderResults(firstData);
  // Deep link from the activity feed: #/users?focus=<id> opens that person.
  const focusId = params?.get?.('focus');
  if (focusId) {
    try { await openDetail(await api(`/api/v1/users/${encodeURIComponent(focusId)}`)); }
    catch { /* stale/removed user — the directory still renders */ }
  }
}

// ── copy-to-clipboard affordance ────────────────────────────────────────────
// Air-gapped: the async Clipboard API with an execCommand fallback, no external
// calls. Shared so any link surface can offer the same one-click copy.
async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    try {
      const ta = el('textarea', { style: 'position:fixed;top:-1000px;opacity:0' });
      ta.value = text; document.body.append(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      return ok;
    } catch { return false; }
  }
}
function copyButton(getText, label = 'Copy link') {
  const btn = el('button', { onclick: async () => {
    const ok = await copyToClipboard(getText());
    announce(ok ? 'Copied to clipboard' : 'Copy failed. Select the link and copy it by hand');
    btn.textContent = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => { btn.textContent = label; }, 1600);
  } }, label);
  return btn;
}

// ── partner programmes (plans/82 M1) ───────────────────────────────────────
// Each programme is the admin's own name for a kind of partner. Its people see
// only what it includes: the tools ticked here (tool.use grants for its group),
// the collections ticked here (its group in each collection's groups), and the
// design system's tokens, fonts and palettes. Nothing shared with everyone
// reaches them. People join through the programme's group, in People or with
// an invitation.
const slugOf = (name) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

async function viewProgrammes(main, params) {
  if (params?.has('returnTo') && incidentReturn(params)) main.append(el('a', { href: incidentReturn(params) }, 'Return to incident'));
  const [{ programmes }, toolsResp, collectionsResp] = await Promise.all([
    api('/api/v1/programmes'),
    api('/api/v1/policy/tools').catch(() => ({ tools: [] })),
    api('/api/v1/catalog/collections').catch(() => ({ collections: [] })),
  ]);
  const tools = (toolsResp.tools ?? []).map((t) => ({ id: t.id, name: t.name || t.id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const collections = collectionsResp.collections ?? [];
  const editing = params?.get?.('id');

  const card = (p) => {
    const err = errSpan();
    const del = armConfirmButton({ class: 'danger' }, 'Delete', 'Really delete?', async (disarm) => {
      err.textContent = '';
      del.disabled = true;
      try { await api(`/api/v1/programmes/${encodeURIComponent(p.id)}`, { method: 'DELETE' }); toast(`Deleted ${p.name}`); route(); }
      catch (e) { err.textContent = e.message; del.disabled = false; disarm(); }
    });
    return el('div', { class: 'card stack programme-card' },
      el('div', { class: 'programme-head' },
        el('h2', { class: 'flush' }, p.name),
        el('span', { class: 'muted mono' }, p.group)),
      p.description ? el('p', { class: 'sub flush' }, p.description) : null,
      el('p', { class: 'flush' },
        `${p.members.length} ${p.members.length === 1 ? 'person' : 'people'} · ${p.tools.length} tool${p.tools.length === 1 ? '' : 's'} · ${p.collections.length} collection${p.collections.length === 1 ? '' : 's'}`),
      el('p', { class: 'flush programme-actions' },
        el('a', { class: 'btn primary', href: `#/programmes?id=${encodeURIComponent(p.id)}` }, 'Choose what they get'),
        ' ',
        el('a', { class: 'btn', href: `#/preview?groups=${encodeURIComponent(p.group)}` }, 'See what they get'),
        ' ', del),
      err);
  };

  if (editing) {
    const p = programmes.find((x) => x.id === editing);
    if (!p) { main.append(el('h1', {}, 'Partner programmes'), el('p', {}, 'No such programme. ', el('a', { href: '#/programmes' }, 'Back to programmes'))); return; }
    const companyId = params?.get?.('company');
    if (companyId) {
      const content = el('div', { class: 'stack' });
      main.append(content);
      await companyPage(p, companyId, content);
      return;
    }
    const groupsResp = await api('/api/v1/groups').catch(() => ({ groups: [] }));
    main.append(programmeEditor(p, tools, collections, groupsResp.groups ?? []));
    return;
  }

  // New programme: a name, with the id taken from it.
  const nameInput = el('input', { placeholder: 'Resellers, EMEA', 'aria-label': 'Programme name' });
  const descInput = el('input', { placeholder: 'Optional: who this programme is for', 'aria-label': 'Description' });
  const createErr = errSpan();
  const createForm = el('form', { class: 'card stack', onsubmit: async (e) => {
    e.preventDefault();
    createErr.textContent = '';
    const name = nameInput.value.trim();
    const id = slugOf(name);
    if (!id) { createErr.textContent = 'Name the programme.'; nameInput.focus(); return; }
    if (programmes.some((x) => x.id === id)) { createErr.textContent = `A programme called ${name} already exists.`; return; }
    try {
      await api(`/api/v1/programmes/${id}`, { method: 'PUT', body: { name, ...(descInput.value.trim() ? { description: descInput.value.trim() } : {}) } });
      toast(`Created ${name}`);
      location.hash = `#/programmes?id=${encodeURIComponent(id)}`;
    } catch (err) { createErr.textContent = err.message; }
  } },
    el('h2', {}, 'New programme'),
    el('div', { class: 'grant-fields' }, field('Name', nameInput), field('Description', descInput)),
    el('p', {}, el('button', { class: 'primary' }, 'Create programme')),
    createErr);

  const createComposer = el('details', { class: 'compose-section', open: programmes.length ? null : 'true' },
    el('summary', {}, el('span', { class: 'section-h' }, 'New programme')),
    createForm);

  main.append(
    headingWithTip('h1', 'Partner programmes',
      'Name each kind of partner and choose what its people get. They see only what their programmes include, plus your design system’s tokens, fonts and palettes.'),
    programmes.length ? el('div', { class: 'stack' }, ...programmes.map(card)) : el('p', { class: 'empty' }, 'No programmes yet.'),
    createComposer,
  );
}

function programmeEditor(p, tools, collections, groups = []) {
  const nameInput = el('input', { value: p.name, 'aria-label': 'Programme name' });
  const descInput = el('input', { value: p.description ?? '', 'aria-label': 'Description' });
  // The internal team that owns the programme: when a partnership ends, its
  // people's projects move here, read-only, by default.
  const internal = groups.map((g) => g.name).filter((g) => !g.startsWith('programme-') && !g.startsWith('company-') && g !== 'partner');
  const teamSel = el('select', { 'aria-label': 'Owning team' },
    el('option', { value: '' }, 'No owning team yet'),
    ...[...new Set([...internal, ...(p.team ? [p.team] : [])])].sort().map((g) => el('option', { value: g, ...(g === p.team ? { selected: 'selected' } : {}) }, g)));
  const chosenTools = new Set(p.tools);
  const chosenCollections = new Set(p.collections.map((c) => c.id));
  const toolFilter = el('input', { type: 'search', placeholder: 'Find a tool', 'aria-label': 'Find a tool' });
  const toolList = el('div', { class: 'chk-list programme-tools' });
  const toolCount = el('span', { class: 'muted' });
  const renderTools = () => {
    const q = toolFilter.value.trim().toLowerCase();
    toolCount.textContent = `${chosenTools.size} chosen`;
    toolList.replaceChildren(...tools.filter((t) => !q || t.name.toLowerCase().includes(q) || t.id.includes(q)).map((t) => {
      const cb = el('input', { type: 'checkbox', ...(chosenTools.has(t.id) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) chosenTools.add(t.id); else chosenTools.delete(t.id); toolCount.textContent = `${chosenTools.size} chosen`; });
      return el('label', { class: 'chk' }, cb, el('span', {}, t.name), el('span', { class: 'muted mono' }, ` ${t.id}`));
    }));
  };
  toolFilter.addEventListener('input', renderTools);
  renderTools();
  const collectionList = collections.length
    ? el('div', { class: 'chk-list' }, ...collections.map((c) => {
        const cb = el('input', { type: 'checkbox', ...(chosenCollections.has(c.id) ? { checked: 'checked' } : {}) });
        cb.addEventListener('change', () => { if (cb.checked) chosenCollections.add(c.id); else chosenCollections.delete(c.id); });
        return el('label', { class: 'chk' }, cb, el('span', {}, c.name), el('span', { class: 'muted' }, ` ${c.members.length} asset${c.members.length === 1 ? '' : 's'}`));
      }))
    : el('p', { class: 'muted' }, 'No collections yet. Make one in Catalog, then come back to include it.');
  const err = errSpan();
  const save = el('button', { class: 'primary' }, 'Save');
  const form = el('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    save.disabled = true;
    try {
      await api(`/api/v1/programmes/${encodeURIComponent(p.id)}`, { method: 'PUT', body: {
        name: nameInput.value.trim(), ...(descInput.value.trim() ? { description: descInput.value.trim() } : {}),
        team: teamSel.value || null, tools: [...chosenTools], collections: [...chosenCollections],
      } });
      toast(`Saved ${nameInput.value.trim()}`);
      location.hash = '#/programmes';
    } catch (ex) { err.textContent = ex.message; save.disabled = false; }
  } },
    el('div', { class: 'card stack' },
      el('div', { class: 'grant-fields' }, field('Name', nameInput), field('Description', descInput)),
      field('Owning team', teamSel,
        'The team inside your organisation that runs this programme. When a partnership ends, its people’s projects move to this team, read-only.')),
    el('div', { class: 'card stack' },
      headingWithTip('h2', ['Tools ', toolCount], 'The tools this programme’s people can open. Every other tool is absent for them.'),
      toolFilter, toolList),
    el('div', { class: 'card stack' },
      headingWithTip('h2', 'Collections', 'The assets in a ticked collection reach this programme, even ones your own people need a group to see.'),
      collectionList),
    el('p', {}, save, ' ', el('a', { class: 'btn', href: `#/preview?groups=${encodeURIComponent(p.group)}` }, 'See what they get'), ' ', el('a', { class: 'btn', href: '#/programmes' }, 'Back')),
    err);
  const templatesHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading templates…'));
  void programmeTemplates(p, templatesHost);
  const peopleHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading people…'));
  void programmePeople(p, peopleHost);
  const licencesHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading licences…'));
  void programmeLicences(p, licencesHost);
  // A scheduled end with Change and Cancel, or the ended notice with Reopen (plans/82 M5).
  const stateHost = el('div', { class: 'stack' });
  void partnershipState(p, stateHost, { reload: () => route() });
  // Partners' agents: their tokens and what they did (plans/82 M7).
  const tokensHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading tokens…'));
  void api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`).then((r) => r.companies ?? []).catch(() => [])
    .then((companies) => programmeTokens(p, tokensHost, { companies }));
  const usageHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading what agents did…'));
  void programmeUsage(p, usageHost);
  const programmeTabs = sectionTabs('Programme detail', [
    { id: 'setup', label: 'Overview & setup', content: el('div', { class: 'stack' }, form, templatesHost) },
    { id: 'participants', label: 'Participants', content: peopleHost },
    { id: 'licences', label: 'Licences', content: licencesHost },
    { id: 'outputs', label: 'Outputs & credentials', content: el('div', { class: 'stack' }, tokensHost, usageHost) },
  ]);
  return el('div', {},
    headingWithTip('h1', p.name, `Choose what people in ${p.name} get.`),
    stateHost,
    programmeTabs.element);
}

// Licences (plans/82 M4): what reaches the programme by the licence each file
// records. The admin reads the report, marks the folders that are the
// workspace's own and chooses, file by file, to share a held file anyway.
// Every count, limit and line here comes from the report route, which reads
// the constants the server enforces.
async function programmeLicences(p, host) {
  let r;
  try { r = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/rights-report`); }
  catch (e) { host.replaceChildren(el('div', { class: 'card stack' }, el('h2', {}, 'Licences'), el('p', { class: 'form-err' }, e.message))); return; }
  const reload = () => programmeLicences(p, host);
  const canMark = (session?.console?.actions ?? []).includes('catalog.edit');
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const files = (n) => `${n} ${n === 1 ? 'file' : 'files'}`;
  const gate = r.mode?.mode === 'gate';
  const t = r.totals;
  const summary = gate
    ? `${t.held} of ${files(t.assets)} held back from ${p.name}.`
    : `${t.held} of ${files(t.assets)} would be held back from ${p.name} once the gate is on.`;
  const companies = new Map();
  for (const c of r.choices ?? []) if (c.company) companies.set(c.company.id, c.company.name);
  let companyList = [];
  try { companyList = (await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`)).companies ?? []; } catch { /* the programme itself is still an audience */ }

  const markForm = (row) => {
    const holder = el('input', { value: '', placeholder: 'Your organisation', 'aria-label': 'Holder' });
    const terms = el('textarea', { rows: '3', maxlength: String(r.limits.markTerms), 'aria-label': 'Terms' });
    const note = el('input', { maxlength: String(r.limits.markNote), placeholder: 'Shot by our photo team', 'aria-label': 'Note' });
    const sentence = el('p', { class: 'sub flush' });
    const err = errSpan();
    let defaults = null;
    const describe = () => { sentence.textContent = `Recorded as ${holder.value.trim() || defaults?.holder || 'your organisation'}'s own statement by you, today. Lolly does not check ownership.`; };
    holder.addEventListener('input', describe);
    api('/api/v1/catalog/rights/marks').then((m) => {
      defaults = m.defaults;
      holder.value = m.defaults.holder;
      terms.value = m.defaults.terms;
      describe();
    }).catch((ex) => { err.textContent = ex.message; });
    describe();
    const save = armConfirmButton({ class: 'primary' }, 'Record the mark', 'Record it as your own statement?', async (disarm) => {
      err.textContent = '';
      try {
        await api('/api/v1/catalog/rights/marks', { method: 'PUT', body: { scope: row.markScope, holder: holder.value.trim(), terms: terms.value.trim(), ...(note.value.trim() ? { note: note.value.trim() } : {}) } });
        toast(`Marked ${row.label} as your own`); reload();
      } catch (ex) { err.textContent = ex.message; disarm(); }
    });
    return el('details', { class: 'tbl' }, el('summary', {}, 'These are ours'),
      el('div', { class: 'stack' }, field('Holder', holder), field('Terms', terms), field('Note (optional)', note), sentence, el('p', {}, save), err));
  };

  const markLine = (row) => {
    const m = row.mark;
    const err = errSpan();
    const added = m.covered.atStatement !== undefined && m.covered.now > m.covered.atStatement ? ` ${m.covered.now - m.covered.atStatement} added since the mark.` : '';
    const withdraw = canMark ? armConfirmButton({ class: 'danger' }, 'Withdraw mark', 'Withdraw the mark?', async (disarm) => {
      try { await api(`/api/v1/catalog/rights/marks?${new URLSearchParams({ scope: m.scope })}`, { method: 'DELETE' }); toast('Mark withdrawn'); reload(); }
      catch (ex) { err.textContent = ex.message; disarm(); }
    }) : null;
    return el('div', { class: 'stack' }, el('p', { class: 'sub flush' }, `${m.statement} Covers ${files(m.covered.now)} with no licence record of their own.${added}`), withdraw ? el('p', {}, withdraw) : null, err);
  };

  const heldList = (row) => {
    if (!row.heldFiles.length) return null;
    const ticks = new Map();
    const audience = el('select', { 'aria-label': 'For' }, el('option', { value: '' }, `Everyone in ${p.name}`),
      ...companyList.map((c) => el('option', { value: c.id }, c.name)));
    const note = el('input', { maxlength: String(r.limits.choiceNote), placeholder: 'The photographer agreed by email, ref 2026-114', 'aria-label': 'Note' });
    const err = errSpan();
    const count = () => [...ticks.values()].filter((cb) => cb.checked).length;
    const share = armConfirmButton({}, () => `Share anyway (${count()})`, 'Send these held files to this audience?', async (disarm) => {
      const assetIds = [...ticks].filter(([, cb]) => cb.checked).map(([id]) => id);
      if (!assetIds.length) { err.textContent = 'Tick the files to share.'; disarm(); return; }
      try {
        await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/rights/choices`, { method: 'PUT', body: { assetIds, ...(audience.value ? { company: audience.value } : {}), ...(note.value.trim() ? { note: note.value.trim() } : {}) } });
        toast(`Shared ${files(assetIds.length)} anyway`); reload();
      } catch (ex) { err.textContent = ex.message; disarm(); }
    });
    const rows = row.heldFiles.map((f) => {
      const cb = el('input', { type: 'checkbox', 'aria-label': `Choose ${f.name}` });
      cb.addEventListener('change', () => { share.textContent = `Share anyway (${count()})`; });
      ticks.set(f.id, cb);
      const why = [f.licence || 'Licence not recorded', f.conditions?.length ? `Conditions recorded, not yet interpreted: ${f.conditions.join(', ')}` : f.detail ?? f.reason].filter(Boolean).join(' · ');
      return el('tr', {}, el('td', {}, cb), el('td', {}, f.name, f.needsChoosing ? el('div', { class: 'muted' }, 'Needs choosing again: the file or its licence changed') : null), el('td', {}, why));
    });
    return el('details', { class: 'tbl' }, el('summary', {}, `Held files (${row.heldFiles.length}${row.heldMore ? ` of ${row.heldFiles.length + row.heldMore}` : ''})`),
      el('div', { class: 'stack' },
        dataTable([{ label: '', sort: false, w: '1%' }, 'File', 'Licence'], rows, { filter: false, paginate: false, csv: false }),
        row.heldMore ? el('p', { class: 'muted' }, `The report lists ${r.limits.heldFilesListedPerSource} held files per source; ${row.heldMore} more are counted above.`) : null,
        el('div', { class: 'grant-fields' }, field('For', audience), field('Note (optional)', note)),
        el('p', { class: 'sub flush' }, 'A choice names each file and is remembered against its licence record and version. A new version or a changed record needs a new choice. Partners see the file, never the choice.'),
        el('p', {}, share), err));
  };

  const sourceRow = (row) => el('tr', {},
    el('td', {}, el('strong', {}, row.label)),
    numCell(row.assets),
    // One block per cell, so each line stacks in the phone's card layout too.
    el('td', {}, el('div', {}, ...row.travel.byLicence.map((l) => el('div', {}, `${l.count} ${l.licence}`)), row.exempt ? el('div', { class: 'muted' }, `${row.exempt} exempt`) : null,
      row.sharedAnyway ? el('div', {}, `${row.sharedAnyway} shared anyway`) : null)),
    el('td', {}, el('div', {}, ...row.held.byReason.map((h) => el('div', {}, `${h.label[0].toUpperCase()}${h.label.slice(1)}: ${h.count}`)), heldList(row))),
    el('td', {}, row.mark ? markLine(row) : row.markScope && canMark && row.held.count ? markForm(row) : null));

  const choiceRow = (c) => {
    const err = errSpan();
    const q = new URLSearchParams({ assetId: c.assetId, ...(c.company ? { company: c.company.id } : {}) });
    const withdraw = armConfirmButton({ class: 'danger' }, 'Withdraw', 'Withdraw the choice?', async (disarm) => {
      try { await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/rights/choices?${q}`, { method: 'DELETE' }); toast('Choice withdrawn'); reload(); }
      catch (ex) { err.textContent = ex.message; disarm(); }
    });
    const standing = { live: 'In force', 'needs-choosing': 'Needs choosing again', 'not-needed': 'Not needed now: the file travels', gone: 'The file is no longer in the feed' }[c.standing] ?? c.standing;
    return el('tr', {}, el('td', {}, c.name), el('td', {}, c.licence || 'Licence not recorded'), el('td', {}, c.company ? c.company.name : `Everyone in ${p.name}`),
      el('td', {}, el('div', {}, `${c.chosenBy.name}, ${c.chosenOn ?? day(c.chosenAt)}`, c.note ? el('div', { class: 'muted' }, c.note) : null)), el('td', {}, standing), el('td', {}, withdraw, err));
  };

  const L = r.limits;
  const limits = el('details', { class: 'tbl' }, el('summary', {}, 'Limits'),
    el('ul', {},
      el('li', {}, `The report lists up to ${L.heldFilesListedPerSource} held files per source and ${L.linksListed} links.`),
      el('li', {}, `Share anyway takes up to ${L.choicesPerRequest} files at once, with a note of up to ${L.choiceNote} characters.`),
      el('li', {}, `A mark's holder takes up to ${L.markHolder} characters, its terms ${L.markTerms} and its note ${L.markNote}.`),
      el('li', {}, `A licence record takes up to ${L.licenceDeclaration} characters, its credit ${L.licenceAttribution}.`),
      L.collectionZipBytes ? el('li', {}, `A collection holds up to ${L.collectionMembers} files and its ZIP up to ${Math.round(L.collectionZipBytes / 1024 ** 3)} GB.`) : null));

  host.replaceChildren(el('div', { class: 'card stack' },
    headingWithTip('h2', 'Licences',
      `What reaches people in ${p.name}, file by file, by the licence each file records. Your design system, published templates and brand skills always reach them.`),
    el('p', {}, el('strong', {}, r.mode?.line ?? '')),
    el('p', {}, summary),
    el('p', { class: 'muted' }, `Shared anyway: ${t.sharedAnyway}. Needs choosing again: ${t.needsChoosing}. Marks in force: ${r.inForce?.marks ?? 0}. Choices in force: ${r.inForce?.choices ?? 0}.`),
    r.sources.length
      ? dataTable(['Source', { label: 'Files', num: true }, 'Travel', 'Held back', { label: '', sort: false }], r.sources.map(sourceRow), { filter: false, paginate: false })
      : el('p', { class: 'muted' }, 'Nothing reaches this programme yet.'),
    // Held pack files by id prefix: a mark is offered only where it can act
    // (files that record no licence). What clears the other files follows the
    // lines that name them, ahead of the mark, so it is not read as part of it.
    r.prefixes?.length ? el('h3', {}, 'Pack files held back, by id prefix') : null,
    ...(r.prefixes ?? []).map((pr) => el('div', { class: 'stack' },
      ...pr.sentences.map((line) => el('p', { class: 'flush' }, line)),
      pr.clearedBy ? el('p', { class: 'sub flush' }, pr.clearedBy) : null,
      pr.markScope && canMark ? markForm({ markScope: pr.markScope, label: pr.prefix }) : null)),
    r.choices?.length ? el('h3', {}, `Shared anyway (${r.choices.length})`) : null,
    r.choices?.length ? dataTable(['File', 'Licence', 'For', 'Chosen by', 'Status', { label: '', sort: false }], r.choices.map(choiceRow), { filter: false, paginate: false }) : null,
    // Published templates that start with files one of the programme's
    // audiences will not receive (W-M4-8): the API and lw say so too.
    r.templates?.length ? el('h3', {}, `Templates that start with files an audience will not receive (${r.templates.length})`) : null,
    r.templates?.length ? el('p', { class: 'sub flush' }, gate
      ? 'A render from one of these is refused for that audience until the file reaches them.'
      : 'Once the gate is on, a render from one of these is refused for that audience until the file reaches them.') : null,
    r.templates?.length ? dataTable(['Template', 'Audience', 'Files they will not receive'], r.templates.flatMap((t) => t.audiences.map((a) => el('tr', {},
      el('td', {}, t.name), el('td', {}, a.name),
      el('td', {}, el('div', {}, ...a.files.map((f) => el('div', {}, `${f.name}: ${f.why === 'licence' ? f.reason ?? 'held back by its licence' : 'not shared with them'}`))))))),
    { filter: false, paginate: false }) : null,
    r.links.count ? el('h3', {}, `Links made by your people that would lose files (${r.links.count})`) : null,
    r.links.count ? el('p', { class: 'sub flush' }, gate ? 'These links leave the held files out now.' : 'Once the gate is on, these links leave the held files out unless their maker chose to include them.') : null,
    r.links.count ? dataTable(['Link', 'Made by', { label: 'Loses', num: true }], r.links.links.map((l) => el('tr', {}, el('td', {}, l.target.name), el('td', {}, l.createdBy.name), el('td', { class: 'num' }, `${l.held} of ${l.files}`))), { filter: false, paginate: false }) : null,
    limits));
}

// A partner company's page (plans/82 M3): its logos and details, set up once by
// the brand team for every piece its people and agents make. Each save is a
// revision; logos are checked as they are dropped, and both surface previews
// are drawn whatever the checks say, because seeing the mark on the brand's
// surfaces is the check a person actually makes.
async function companyPage(p, companyId, main) {
  const base = `/api/v1/programmes/${encodeURIComponent(p.id)}/companies/${encodeURIComponent(companyId)}/profile`;
  let view, people, chains, kitView;
  try {
    [view, people, chains, kitView] = await Promise.all([
      api(base),
      api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`).catch(() => ({ people: [] })),
      api('/api/v1/chains').then((r) => r.chains ?? []).catch(() => []),
      readCompanyKit(base.replace(/\/profile$/, '/kit')).catch((e) => ({ error: e.message })),
    ]);
  } catch (e) { main.append(el('h1', {}, 'Company'), el('p', { class: 'form-err' }, e.message), el('p', {}, el('a', { href: `#/programmes?id=${encodeURIComponent(p.id)}` }, `Back to ${p.name}`))); return; }
  const reload = () => { main.replaceChildren(); void companyPage(p, companyId, main); };
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const company = view.company;
  const prof = view.profile ?? {};
  // The limits the server enforces, from its own constants (plans/82 M3).
  const limits = view.limits;
  const kb = (bytes) => bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.round(bytes / 1024)} KB`;
  const revisionLine = () => view.revision ? `Revision ${view.revision}${view.updatedAt ? `, saved ${day(view.updatedAt)}` : ''}` : 'Nothing saved yet';

  // Details.
  const input = (value, attrs = {}) => el('input', { value: value ?? '', ...attrs });
  const max = (n) => (n ? { maxlength: String(n) } : {});
  const nameIn = input(company.name, { 'aria-label': 'Company name', ...max(limits?.fields.name) });
  const websiteIn = input(prof.website, { type: 'url', placeholder: 'https://northwind.example', 'aria-label': 'Website', ...max(limits?.fields.website) });
  const contactNameIn = input(prof.contact?.name, { placeholder: 'Rita Ortiz', 'aria-label': 'Contact name', ...max(limits?.fields.contactName) });
  const contactEmailIn = input(prof.contact?.email, { type: 'email', placeholder: 'rita@northwind.example', 'aria-label': 'Contact email', ...max(limits?.fields.email) });
  const contactPhoneIn = input(prof.contact?.phone, { type: 'tel', placeholder: '+49 30 1234 567', 'aria-label': 'Contact phone', ...max(limits?.fields.phone) });
  const addressIn = el('textarea', { rows: '4', 'aria-label': 'Address', placeholder: 'Unter den Linden 1\n10117 Berlin', ...max(limits?.fields.address) });
  addressIn.value = prof.address ?? '';
  const currencyIn = input(prof.currency, { maxlength: '3', placeholder: 'EUR', 'aria-label': 'Currency', class: 'company-currency' });
  const taxIn = input(prof.taxNote, { placeholder: 'Prices exclude VAT', 'aria-label': 'Tax note', ...max(limits?.fields.taxNote) });
  const detailsErr = errSpan();
  const saveDetails = el('button', { class: 'primary' }, 'Save details');
  // Every revision is kept: an exported file cites one, and it reads back here.
  const historyHost = el('details', { class: 'company-history' },
    el('summary', {}, limits?.history === 'all' ? 'Revision history: every revision is kept' : 'Revision history'));
  historyHost.addEventListener('toggle', async () => {
    if (!historyHost.open || historyHost.dataset.loaded) return;
    historyHost.dataset.loaded = '1';
    try {
      const { revisions } = await api(`${base}/history`);
      historyHost.append(revisions.length
        ? dataTable(['Revision', 'Saved', 'What changed'], revisions.map((r) => el('tr', {},
          el('td', { class: 'num' }, String(r.revision)), el('td', {}, day(r.updatedAt)), el('td', {}, r.fields.join(', ') || 'Nothing')), { sortable: false }))
        : el('p', { class: 'muted' }, 'Nothing saved yet.'));
    } catch (e) { historyHost.append(el('p', { class: 'form-err' }, e.message)); }
  });
  const detailsCard = el('form', { class: 'card stack company-details', onsubmit: async (e) => {
    e.preventDefault(); detailsErr.textContent = ''; saveDetails.disabled = true;
    try {
      const out = await api(base, { method: 'PUT', body: {
        revision: view.revision, name: nameIn.value.trim(), website: websiteIn.value.trim() || null,
        contact: { name: contactNameIn.value.trim() || null, email: contactEmailIn.value.trim() || null, phone: contactPhoneIn.value.trim() || null },
        address: addressIn.value.trim() || null, currency: currencyIn.value.trim().toUpperCase() || null, taxNote: taxIn.value.trim() || null,
      } });
      toast(out.revision === view.revision ? 'Nothing changed' : `Saved revision ${out.revision}`);
      reload();
    } catch (ex) { detailsErr.textContent = ex.message; saveDetails.disabled = false; }
  } },
    headingWithTip('h2', 'Details', 'What a piece can print for this company. A template takes only the details you bind to its inputs.'),
    el('div', { class: 'grant-fields' }, field('Company name', nameIn), field('Website', websiteIn)),
    el('div', { class: 'grant-fields' }, field('Contact name', contactNameIn), field('Contact email', contactEmailIn), field('Contact phone', contactPhoneIn)),
    el('div', { class: 'grant-fields' }, field(limits ? `Address (up to ${limits.fields.addressLines} lines)` : 'Address', addressIn),
      el('div', { class: 'stack' }, field('Currency (ISO code)', currencyIn), field(limits ? `Tax note (up to ${limits.fields.taxNote} characters)` : 'Tax note', taxIn))),
    el('p', { class: 'programme-actions' }, saveDetails, el('span', { class: 'muted company-revision' }, revisionLine())),
    historyHost,
    detailsErr);

  // Logos: one slot per surface, each previewed on both of the brand's surfaces.
  const surfaces = view.surfaces ?? { light: '#ffffff', dark: '#000000', source: 'default' };
  const swatch = (url, side) => el('figure', { class: 'company-swatch-figure' },
    el('div', { class: `company-swatch is-${side}`, style: `background:${side === 'light' ? surfaces.light : surfaces.dark}` },
      url ? el('img', { src: url, alt: `${company.name} logo on the ${side} surface` }) : el('span', { class: 'company-swatch-empty' }, 'No logo')),
    el('figcaption', { class: 'company-swatch-label' }, side === 'light' ? 'Light surface' : 'Dark surface'));
  const slot = (surface, title, help) => {
    const stored = view.logos?.[surface];
    const host = el('div', { class: 'stack company-logo-slot' });
    const err = errSpan();
    const accept = (limits?.logo.types ?? ['image/svg+xml', 'image/png']).flatMap((t) => [t, `.${t.split('/')[1].split('+')[0]}`]).join(',');
    const fileIn = el('input', { type: 'file', accept, class: 'sr-only', 'aria-label': `Choose the ${title.toLowerCase()} file` });
    const previews = el('div', { class: 'company-swatches' }, swatch(null, 'light'), swatch(null, 'dark'));
    const findings = el('div', { class: 'stack company-findings' });
    const actions = el('p', { class: 'programme-actions' });
    const showStored = async () => {
      findings.replaceChildren(); actions.replaceChildren();
      if (!stored) { previews.replaceChildren(swatch(null, 'light'), swatch(null, 'dark')); return; }
      try {
        const res = await fetch(`${base}/logo?surface=${surface}`, { credentials: 'same-origin' });
        if (!res.ok) throw new Error(res.statusText);
        const url = URL.createObjectURL(await res.blob());
        previews.replaceChildren(swatch(url, 'light'), swatch(url, 'dark'));
      } catch { previews.replaceChildren(el('p', { class: 'muted' }, 'The stored logo could not be shown.')); }
      const remove = armConfirmButton({ class: 'danger' }, 'Remove', 'Really remove?', async (disarm) => {
        err.textContent = '';
        try { await api(`${base}/logo?surface=${surface}`, { method: 'DELETE' }); toast(`Removed the ${title.toLowerCase()}`); reload(); }
        catch (ex) { err.textContent = ex.message; disarm(); }
      });
      actions.replaceChildren(el('span', { class: 'muted' }, `${stored.format.toUpperCase()}${stored.width && stored.height ? `, ${stored.width} × ${stored.height}` : ''}, version ${stored.version}`), ' ', remove);
    };
    const check = async (file) => {
      err.textContent = ''; findings.replaceChildren(); actions.replaceChildren();
      const send = async (dry) => {
        const res = await fetch(`${base}/logo?surface=${surface}${dry ? '&dryRun=1' : ''}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': file.type || 'application/octet-stream' }, body: file });
        const out = await res.json().catch(() => null);
        if (!res.ok) throw new Error(out?.error?.message ?? res.statusText);
        return out;
      };
      let out;
      try { out = await send(true); } catch (ex) { err.textContent = ex.message; fileIn.value = ''; return; }
      const url = URL.createObjectURL(file);
      previews.replaceChildren(swatch(url, 'light'), swatch(url, 'dark'));
      findings.replaceChildren(...(out.warnings.length
        ? out.warnings.map((w) => el('p', { class: 'policy-warning' }, w.message))
        : [el('p', { class: 'sub flush' }, 'No problems found. Check how it looks on both surfaces.')]));
      const use = el('button', { class: 'primary', onclick: async () => {
        use.disabled = true;
        try { const done = await send(false); toast(`Saved the ${title.toLowerCase()}, revision ${done.profile.revision}`); reload(); }
        catch (ex) { err.textContent = ex.message; use.disabled = false; }
      } }, out.warnings.length ? 'Use this logo anyway' : 'Use this logo');
      actions.replaceChildren(use, ' ', el('button', { onclick: () => { fileIn.value = ''; void showStored(); } }, 'Cancel'));
    };
    fileIn.addEventListener('change', () => { const f = fileIn.files?.[0]; if (f) void check(f); });
    const drop = el('label', { class: 'verify-drop company-drop' }, fileIn,
      el('span', {}, stored ? 'Drop a new SVG or PNG to replace it, or choose a file' : 'Drop an SVG or PNG here, or choose a file'));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-drag'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('is-drag'); const f = e.dataTransfer?.files?.[0]; if (f) void check(f); });
    host.append(headingWithTip('h3', title, help), previews, findings, drop, actions, err);
    void showStored();
    return host;
  };
  const logosCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Logos', [
      limits
        ? `SVG up to ${kb(limits.logo.svgMaxBytes)}, or PNG up to ${kb(limits.logo.pngMaxBytes)} and at least ${limits.logo.pngMinLongSide} pixels on its long side. Ink below ${limits.logo.minContrast}:1 on the surface a logo is for is flagged, never refused.`
        : 'SVG or PNG.',
      surfaces.source === 'default' ? 'Your design system names no surface colours, so the previews use white and black.' : 'The previews use your design system’s light and dark surfaces.',
    ]),
    el('div', { class: 'company-logos' },
      slot('light', 'Logo for light surfaces', 'Used on light backgrounds, and in light mode wherever a template takes the logo by mode.'),
      slot('dark', 'Logo for dark surfaces', 'Used on dark backgrounds, and in dark mode.'),
      slot('mark', 'Mark (optional)', 'A square mark for badges and small spaces.')));

  // Who else may edit, and whether their changes wait. Both off by default.
  const inCompany = (people.people ?? []).filter((x) => x.company?.id === companyId);
  const editors = new Set((view.settings?.editors ?? []).map((x) => x.id));
  const contactsOn = el('input', { type: 'checkbox', ...(editors.size ? { checked: 'checked' } : {}) });
  const editorList = el('div', { class: 'chk-list' }, ...(inCompany.length ? inCompany.map((x) => {
    const cb = el('input', { type: 'checkbox', ...(editors.has(x.id) ? { checked: 'checked' } : {}) });
    cb.addEventListener('change', () => { if (cb.checked) editors.add(x.id); else editors.delete(x.id); });
    return el('label', { class: 'chk' }, cb, el('span', {}, x.name), el('span', { class: 'muted' }, ` ${x.email}`));
  }) : [el('p', { class: 'muted' }, `Nobody from ${company.name} has signed in yet.`)]));
  const approvalOn = el('input', { type: 'checkbox', ...(view.settings?.approvalChain ? { checked: 'checked' } : {}) });
  const chainSel = el('select', { 'aria-label': 'Approval chain' }, ...chains.map((c) => el('option', { value: c.id, ...(c.id === view.settings?.approvalChain ? { selected: 'selected' } : {}) }, c.name || c.id)));
  const editorsHost = el('div', { class: 'stack' }, editorList);
  const chainHost = el('div', {}, chains.length ? field('Approval chain', chainSel) : el('p', { class: 'muted' }, 'No approval chains yet. Make one in Approvals first.'));
  const syncSwitches = () => { editorsHost.hidden = !contactsOn.checked; chainHost.hidden = !approvalOn.checked; };
  contactsOn.addEventListener('change', syncSwitches); approvalOn.addEventListener('change', syncSwitches);
  syncSwitches();
  const settingsErr = errSpan();
  const onOff = (on) => el('span', { class: `status ${on ? 'live' : 'expired'}` }, on ? 'On' : 'Off');
  const savedContacts = (view.settings?.editors ?? []).length > 0;
  const savedApproval = !!view.settings?.approvalChain;
  const contactsCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Contacts who may edit',
      `Off by default: your team keeps ${company.name}’s details. A contact edits the same details from their home, with the same checks.${limits ? ` Up to ${limits.editors} contacts.` : ''}`),
    el('label', { class: 'chk' }, contactsOn, el('span', {}, `People at ${company.name} may edit these details`), ' ', onOff(savedContacts)),
    editorsHost,
    el('label', { class: 'chk' }, approvalOn, el('span', {}, 'Changes by contacts need approval'), ' ', onOff(savedApproval)),
    chainHost,
    view.pending ? el('p', { class: 'policy-warning' }, 'A contact’s change is waiting for approval. ', el('a', { href: '#/approvals' }, 'Open approvals')) : null,
    el('p', {}, el('button', { onclick: async () => {
      settingsErr.textContent = '';
      try {
        await api(`${base}/settings`, { method: 'PUT', body: { editors: contactsOn.checked ? [...editors] : [], approvalChain: approvalOn.checked && chainSel.value ? chainSel.value : null } });
        toast('Saved who may edit'); reload();
      } catch (ex) { settingsErr.textContent = ex.message; }
    } }, 'Save')),
    settingsErr);

  // Its scheduled end or ended notice, and its own End card (plans/82 M5).
  const record = (people.companies ?? []).find((c) => c.id === companyId) ?? company;
  const stateHost = el('div', { class: 'stack' });
  void partnershipState(p, stateHost, { company: { ...record, name: company.name }, reload });
  const endCard = record.endedAt ? null : endPartnershipCard(p, { company: { id: companyId, name: company.name }, reload });
  // This company's agent tokens (plans/82 M7).
  const tokensHost = el('div', { class: 'stack' }, el('p', { class: 'muted' }, 'Loading tokens…'));
  void programmeTokens(p, tokensHost, { company: { id: companyId, name: company.name } });
  const kitCard = companyKitCard(base.replace(/\/profile$/, '/kit'), company, kitView, view.settings, chains);
  const companyTabs = sectionTabs('Company detail', [
    { id: 'overview', label: 'Overview & identity', content: el('div', { class: 'stack' }, detailsCard, contactsCard) },
    { id: 'brand', label: 'Catalog & brand', content: el('div', { class: 'stack' }, logosCard, kitCard) },
    { id: 'governance', label: 'Governance & quotas', content: el('div', { class: 'stack' }, tokensHost, ...(endCard ? [endCard] : [])) },
  ]);
  main.append(
    el('p', { class: 'muted flush' }, el('a', { href: `#/programmes?id=${encodeURIComponent(p.id)}` }, p.name), ' / Companies'),
    headingWithTip('h1', company.name,
      `Set up once: these logos and details are on every piece ${company.name}’s people and agents make from a template that takes them.`),
    stateHost,
    el('p', { class: 'programme-actions' },
      el('a', { class: 'btn', href: `#/preview?groups=${encodeURIComponent(`programme-${p.id},company-${companyId}`)}` }, 'See what they get'),
      el('a', { class: 'btn', href: `#/programmes?id=${encodeURIComponent(p.id)}` }, 'Back')),
    companyTabs.element);
}

async function readCompanyKit(base) {
  try { return await api(base); }
  catch (e) {
    if (e.status === 404 && e.code === 'NOT_FOUND' && e.body?.limits) return { kit: null, limits: e.body.limits };
    throw e;
  }
}

// Partner kits (plans/82 M8): imports are proposals until a person saves.
const KIT_SURFACE_LABELS = { light: 'Logo for light surfaces', dark: 'Logo for dark surfaces', mark: 'Mark' };
function companyKitCard(base, company, data, settings = {}, chains = []) {
  const card = el('div', { class: 'card stack company-kit' });
  let proposal = null, warnings = [], busy = false;
  const err = errSpan();
  const run = async (action) => {
    if (busy) return;
    busy = true; err.textContent = '';
    const controls = [...card.querySelectorAll('input, select, button')].map((node) => [node, node.disabled]);
    for (const [node] of controls) node.disabled = true;
    try { await action(); }
    catch (e) { err.textContent = e.message; }
    finally {
      for (const [node, disabled] of controls) if (card.contains(node)) node.disabled = disabled;
      busy = false;
    }
  };
  const render = () => {
    if (data.error) {
      card.replaceChildren(
        el('h2', {}, 'Partner kit'),
        el('p', { class: 'form-err' }, data.error),
        el('button', { onclick: () => run(async () => { data = await readCompanyKit(base); render(); }) }, 'Try again'),
        err,
      );
      return;
    }
    const limits = data.limits;
    card.replaceChildren(
      headingWithTip('h2', 'Partner kit', [
        'The partner’s logos, colours and placement rules, offered to the company’s people and checked in Design.',
        `Up to ${limits.maxColours} colours, ${fmtBytes(limits.maxBytes)}, logos pinned by version.`,
        `The company’s people see “Partner kit: ${company.name} · revision ${data.revision ?? '<n>'}” in their tools${data.revision ? '.' : ' after the first save is live.'}`,
      ]));
    const current = proposal ?? data.kit;
    const waits = !!settings.kitApprovalChain;
    const pending = data.pending;
    // Element.append writes a null child as the text "null", so optional parts go through add().
    const add = (...nodes) => card.append(...nodes.filter((node) => node != null));
    add(
      el('details', { class: 'tbl' }, el('summary', {}, 'All limits'),
      el('p', { class: 'sub flush' }, `Colour names: up to ${limits.maxColourName} characters. Kit label: up to ${limits.maxLabel} characters. Source file name: up to ${limits.maxSourceReference} characters, without paths or URLs.`),
      el('p', { class: 'sub flush' }, `Clear space: above 0 up to ${limits.maxClearSpace} mark heights. Minimum size: above 0 up to ${limits.maxMinPx} px and ${limits.maxMinMm} mm.`),
      el('p', { class: 'sub flush' }, `Logo ids: up to ${limits.maxAssetId} characters. Logo versions: 1 to ${limits.maxLogoVersion}. Reserved skill ids: up to ${limits.maxSkills}.`),
      el('p', { class: 'sub flush' }, `Imports: tokens up to ${fmtBytes(limits.imports.tokensMaxBytes)}, including expanded archives with up to ${limits.imports.tokensMaxParts} JSON parts. .lolly shares up to ${fmtBytes(limits.imports.lollyMaxBytes)}, with design-system.json up to ${fmtBytes(limits.imports.designSystemMaxBytes)}. SVG colour reading: up to ${fmtBytes(limits.imports.svgMaxBytes)} per logo.`)),
      data.revision ? el('p', { class: 'muted' }, `Revision ${data.revision}${data.source?.reference ? ` · from ${data.source.reference}` : ''}`) : null,
      pending ? el('p', { class: 'policy-warning' }, `The kit ${pending.action === 'remove' ? 'removal' : 'save'} is waiting for approval. `,
        el('a', { href: '#/approvals' }, `Open request ${pending.approvalId}`)) : null);

    if (!current && !pending) card.append(el('p', { class: 'muted' }, 'No kit yet. Import a tokens file or a .lolly share, or make a proposal from the logos.'));
    if (!pending) {
      const fileIn = el('input', { type: 'file', accept: '.json,.zip,.lolly,application/json,application/zip', class: 'sr-only', 'aria-label': 'Import a tokens file or a .lolly share' });
      const propose = (from, file) => run(async () => {
        const maxBytes = from === 'lolly' ? limits.imports.lollyMaxBytes : limits.imports.tokensMaxBytes;
        if (file && file.size > maxBytes) throw new Error(`This import can be up to ${fmtBytes(maxBytes)}.`);
        const res = await fetch(`${base}/import?from=${from}${file ? `&name=${encodeURIComponent(file.name)}` : ''}`, {
          method: 'POST', credentials: 'same-origin', headers: { 'content-type': file?.type || 'application/octet-stream' }, ...(file ? { body: file } : {}),
        });
        const out = await res.json();
        if (!res.ok) throw new Error(out?.error?.message ?? res.statusText);
        proposal = out.kit; warnings = out.warnings ?? []; data = { ...data, limits: out.limits }; render();
      });
      const importFile = (file) => { if (file) void propose(file.name.toLowerCase().endsWith('.lolly') ? 'lolly' : 'tokens', file); fileIn.value = ''; };
      fileIn.addEventListener('change', () => importFile(fileIn.files?.[0]));
      const drop = el('label', { class: 'verify-drop company-drop' }, fileIn, el('strong', {}, 'Import'), el('span', {}, 'Drop a tokens file or a .lolly share here, or choose a file'));
      drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-drag'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
      drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('is-drag'); importFile(e.dataTransfer?.files?.[0]); });
      card.append(drop, el('p', { class: 'programme-actions' },
        el('button', { onclick: () => propose('logos') }, 'Make from the logos'), el('span', { class: 'muted' }, 'Colours come only from SVG logos.')));
    }
    if (current) {
      const label = el('input', { value: current.label, required: 'required', maxlength: limits.maxLabel, 'aria-label': 'Kit label' });
      const rows = current.colours.map((colour) => {
        const name = el('input', { value: colour.name, required: 'required', maxlength: limits.maxColourName, 'aria-label': `Name for ${colour.value}` });
        const role = el('select', { 'aria-label': `Role for ${colour.value}` }, ...limits.colourRoles.map((r) => el('option', { value: r, ...(r === colour.role ? { selected: 'selected' } : {}) }, r[0].toUpperCase() + r.slice(1))));
        const row = { name, role, value: colour.value, removed: false };
        row.element = el('div', { class: 'programme-actions kit-colour-row' },
          el('span', { class: 'bedit-value' }, el('span', { class: 'bedit-swatch', style: `background:${colour.value}` }), el('span', { class: 'mono' }, colour.value)),
          field('Name', name), field('Role', role), el('button', { type: 'button', 'aria-label': `Remove ${colour.name}`, onclick: () => { row.removed = true; row.element.remove(); } }, 'Remove'));
        return row;
      });
      const rules = current.rules ?? {};
      const number = (value, bound, name) => el('input', { type: 'number', step: 'any', min: '0', max: bound, value: value ?? '', 'aria-label': name });
      const clear = number(rules.clearSpace?.value, limits.maxClearSpace, 'Clear space');
      const px = number(rules.minSize?.px, limits.maxMinPx, 'Minimum size in px');
      const mm = number(rules.minSize?.mm, limits.maxMinMm, 'Minimum size in mm');
      const treatments = limits.treatments.map((t) => ({ value: t, input: el('input', { type: 'checkbox', ...(rules.treatments?.includes(t) ? { checked: 'checked' } : {}) }) }));
      const ruleNote = el('p', { class: 'sub flush' });
      const treatmentsLabel = `fld-${++_fieldSeq}`;
      const syncRules = () => { ruleNote.textContent = !clear.value && !px.value && !mm.value && !treatments.some((t) => t.input.checked)
        ? 'Lolly does not know the partner’s rules. Empty fields store no rule.'
        : 'Empty fields store no rule. Lolly does not know the partner’s rules for those fields.'; };
      for (const control of [clear, px, mm, ...treatments.map((t) => t.input)]) control.addEventListener('input', syncRules);
      syncRules();
      const form = el('form', { class: 'stack', onsubmit: (e) => {
        e.preventDefault();
        if (pending) return;
        void run(async () => {
          const nextRules = {}, minSize = {};
          for (const [control, name] of [[clear, 'Clear space'], [px, 'Minimum size in px'], [mm, 'Minimum size in mm']]) {
            if (control.value && (!Number.isFinite(Number(control.value)) || Number(control.value) <= 0)) throw new Error(`${name} must be above 0, or empty for no rule.`);
          }
          if (clear.value) nextRules.clearSpace = { value: Number(clear.value), unit: 'mark-height' };
          if (px.value) minSize.px = Number(px.value);
          if (mm.value) minSize.mm = Number(mm.value);
          if (Object.keys(minSize).length) nextRules.minSize = minSize;
          const ticks = treatments.filter((t) => t.input.checked).map((t) => t.value);
          if (ticks.length) nextRules.treatments = ticks;
          const next = { ...current, label: label.value.trim(), colours: rows.filter((r) => !r.removed).map((r) => ({ name: r.name.value.trim(), role: r.role.value, value: r.value })) };
          delete next.rules;
          if (Object.keys(nextRules).length) next.rules = nextRules;
          const out = await api(base, { method: 'PUT', body: next });
          data = out.pending ? { ...data, pending: { ...out.pending, action: 'save' } } : out;
          proposal = null; warnings = []; render();
          toast(out.pending ? 'The kit save is waiting for approval.' : `Saved kit revision ${out.revision}`);
        });
      } },
        proposal ? el('h3', {}, 'Proposal') : null,
        proposal ? el('p', { class: 'sub flush' }, 'Review the proposal and edit the rules before Save.') : null,
        ...warnings.map((w) => el('p', { class: 'policy-warning' }, w)),
        field('Kit label', label),
        el('h3', {}, 'Colours'), ...rows.map((r) => r.element),
        !rows.length ? el('p', { class: 'muted' }, 'No colours.') : null,
        el('h3', {}, 'Logo pins'),
        ...limits.logoSurfaces.map((surface) => el('p', { class: 'bedit-line' }, `${KIT_SURFACE_LABELS[surface] ?? surface}: `,
          current.logos[surface] ? `version ${current.logos[surface].version} ` : 'No pin',
          current.logos[surface] ? el('span', { class: 'muted mono' }, current.logos[surface].id) : null)),
        el('h3', {}, 'Placement rules'), ruleNote,
        el('div', { class: 'grant-fields' }, field('Clear space (of the mark’s height)', clear), field('Minimum size (px)', px), field('Minimum size (mm)', mm),
          el('div', { style: 'grid-column: 1 / -1' }, el('span', { class: 'field-label', id: treatmentsLabel }, 'Allowed treatments'),
            el('div', { class: 'chk-list', role: 'group', 'aria-labelledby': treatmentsLabel }, ...treatments.map((t) => el('label', { class: 'chk' }, t.input, t.value === 'on-photo' ? 'On photo' : t.value[0].toUpperCase() + t.value.slice(1)))))),
        el('p', { class: 'programme-actions' }, el('button', { class: 'primary' }, 'Save'),
          proposal ? el('button', { type: 'button', onclick: () => { proposal = null; warnings = []; render(); } }, 'Cancel proposal') : null,
          data.kit && !proposal ? armConfirmButton({ class: 'danger', type: 'button' }, 'Remove', 'Really remove?', () => run(async () => {
            const out = await api(base, { method: 'DELETE' });
            data = out.pending ? { ...data, pending: { ...out.pending, action: 'remove' } } : { kit: null, limits: data.limits };
            render();
            toast(out.pending ? 'The kit removal is waiting for approval.' : 'Removed the partner kit');
          })) : null));
      if (pending) for (const control of form.querySelectorAll('input, select, button')) control.disabled = true;
      card.append(form);
    } else card.append(el('p', { class: 'sub flush' }, 'Lolly does not know the partner’s rules.'));
    const approvalOn = el('input', { type: 'checkbox', ...(waits ? { checked: 'checked' } : {}), ...(!chains.length && !waits ? { disabled: 'disabled' } : {}) });
    const choices = settings.kitApprovalChain && !chains.some((c) => c.id === settings.kitApprovalChain)
      ? [{ id: settings.kitApprovalChain, name: `${settings.kitApprovalChain} (unavailable)` }, ...chains] : chains;
    const chain = el('select', { 'aria-label': 'Kit approval chain' }, ...choices.map((c) => el('option', { value: c.id, ...(c.id === settings.kitApprovalChain ? { selected: 'selected' } : {}) }, c.name || c.id)));
    const chainHost = el('div', {}, choices.length ? field('Kit approval chain', chain) : el('p', { class: 'muted' }, 'No approval chains yet. Make one in Approvals first.'));
    chainHost.hidden = !approvalOn.checked;
    approvalOn.addEventListener('change', () => { chainHost.hidden = !approvalOn.checked; });
    const status = el('span');
    const policyNote = el('p', { class: 'sub flush' });
    const syncPolicy = () => {
      const on = !!settings.kitApprovalChain;
      status.className = `status ${on ? 'live' : 'expired'}`;
      status.textContent = on ? 'On' : 'Off';
      policyNote.textContent = on ? 'Save and Remove submit a change that waits for approval.' : 'Off by default. Save and Remove apply as soon as you confirm the change.';
    };
    syncPolicy();
    add(
      el('label', { class: 'chk' }, approvalOn, 'Kit changes need approval', status), policyNote,
      !choices.length ? el('p', { class: 'sub flush' }, 'Add an approval chain to turn this on.') : null,
      chainHost, el('button', { onclick: () => run(async () => {
        const out = await api(`${base.replace(/\/kit$/, '/profile')}/settings`, { method: 'PUT', body: { kitApprovalChain: approvalOn.checked ? chain.value : null } });
        settings = out.settings; syncPolicy(); toast('Saved the kit approval setting');
      }) }, 'Save approval setting'), err);
  };
  render();
  return card;
}

// Templates published to a programme (plans/82 M2): a template of one of your
// tools with the inputs partners may change, or a Share with rules file, which
// brings its own rules. Partners find them on their home and in each tool.
async function programmeTemplates(p, host) {
  let data, programmes;
  try {
    [data, programmes] = await Promise.all([
      api(`/api/v1/programmes/${encodeURIComponent(p.id)}/templates`),
      api('/api/v1/programmes').then((r) => r.programmes ?? []).catch(() => []),
    ]);
  } catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const reload = () => programmeTemplates(p, host);
  const base = `/api/v1/programmes/${encodeURIComponent(p.id)}/templates`;
  const bare = (id) => encodeURIComponent(id.replace(/^inst\//, ''));
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  // Who can get a template from here: this programme and its companies, then
  // the other programmes, so one template can reach several.
  const audienceChoices = [
    ...data.reach,
    ...programmes.filter((o) => o.id !== p.id).map((o) => ({ group: o.group, label: `Everyone in ${o.name}` })),
  ];
  // A ticked company says which programme it is in, so a company ticked on its
  // own reads plainly as "only them", and ticked with its programme as no change.
  const audiencePicker = (chosen) => {
    const picked = new Set(chosen);
    const note = el('p', { class: 'sub flush template-audience-note' });
    const sync = () => {
      const companies = audienceChoices.filter((a) => a.group.startsWith('company-') && picked.has(a.group)).map((a) => a.label);
      const whole = picked.has(`programme-${p.id}`);
      note.textContent = !companies.length ? ''
        : `${companies.join(' and ')} ${companies.length === 1 ? 'is' : 'are'} in ${p.name}. ${whole ? `Everyone in ${p.name} gets it.` : `Only ${companies.length === 1 ? companies[0] : 'they'} ${companies.length === 1 ? 'gets' : 'get'} it, not everyone in ${p.name}.`}`;
      note.hidden = !companies.length;
    };
    const list = el('div', { class: 'chk-list template-audience' }, ...audienceChoices.map((a) => {
      const cb = el('input', { type: 'checkbox', ...(picked.has(a.group) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) picked.add(a.group); else picked.delete(a.group); sync(); });
      return el('label', { class: 'chk' }, cb, el('span', {}, a.label));
    }));
    sync();
    return { list: el('div', { class: 'stack' }, list, note), value: () => audienceChoices.map((a) => a.group).filter((g) => picked.has(g)) };
  };
  // Which inputs partners may change, with the count always in view, so a
  // template is never published with everything open by accident.
  // Colourway and mode sit below the inputs, ticked unless the template keeps
  // its own: they are the brand's approved choices, and they move every colour
  // the tool takes from the design system.
  const rulesPicker = (inputs, editable, fixedTheme = false) => {
    const open = new Set(editable ?? inputs.map((i) => i.id));
    const theme = el('input', { type: 'checkbox', ...(fixedTheme ? {} : { checked: 'checked' }) });
    const count = el('strong', { class: 'template-count' });
    const sync = () => { count.textContent = `Partners can change ${open.size} of ${inputs.length} input${inputs.length === 1 ? '' : 's'}`; };
    const list = el('div', { class: 'chk-list template-inputs' }, ...inputs.map((i) => {
      const cb = el('input', { type: 'checkbox', ...(open.has(i.id) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) open.add(i.id); else open.delete(i.id); sync(); });
      return el('label', { class: 'chk' }, cb, el('span', {}, i.label));
    }));
    sync();
    return {
      el: el('div', { class: 'stack template-rules' }, count, el('p', { class: 'sub flush' }, 'Untick what stays as the template has it.'), list,
        el('div', { class: 'chk-list template-theme' }, el('label', { class: 'chk' }, theme, el('span', {}, 'Colourway and mode')))),
      // Every input open is the same as no rules at all.
      value: () => (open.size === inputs.length ? null : inputs.map((i) => i.id).filter((id) => open.has(id))),
      fixedTheme: () => !theme.checked,
    };
  };
  // Templates only (plans/82 M2 W5): one switch per tool for this programme, off by
  // default. The open-tool line above it points to it.
  const onlyTools = new Set(data.templatesOnly ?? []);
  // The open-tool line, for the other programmes a template reaches: this programme's
  // own switch says the same for this programme, so the card says it once.
  const openNote = (toolName, otherProgrammes) => el('p', { class: 'policy-warning template-open-note' },
    `People in ${otherProgrammes.join(' and ')} can also open ${toolName} on its own, outside these rules. To keep them inside, turn on “Partners use ${toolName} only through its published templates” in ${otherProgrammes.length === 1 ? 'that programme' : 'those programmes'}.`);
  // Who in this programme has a live template for a tool: everyone, some companies, or no one.
  const companyLabels = new Map(data.reach.filter((r) => r.group.startsWith('company-')).map((r) => [r.group, r.label]));
  const coverage = (toolId) => {
    const live = data.templates.filter((t) => t.kind === 'template' && t.toolId === toolId && !t.retired && t.state !== 'submitted');
    const groups = new Set(live.flatMap((t) => t.groups));
    if (groups.has(`programme-${p.id}`)) return { everyone: true, companies: [] };
    return { everyone: false, companies: [...companyLabels].filter(([g]) => groups.has(g)).map(([, label]) => label) };
  };
  const gapLine = (toolId, toolName) => {
    const c = coverage(toolId);
    if (c.everyone) return null;
    const who = c.companies.join(' and ');
    return el('p', { class: 'policy-warning template-gap' }, c.companies.length
      ? `Only ${who} ${c.companies.length === 1 ? 'has' : 'have'} a ${toolName} template. Others in ${p.name} cannot use ${toolName}.`
      : `No one in ${p.name} has a ${toolName} template, so no one there can use ${toolName}.`);
  };
  const onlySwitch = (toolId, toolName) => {
    const on = onlyTools.has(toolId);
    const cb = el('input', { type: 'checkbox', ...(on ? { checked: 'checked' } : {}) });
    const swErr = errSpan();
    cb.addEventListener('change', async () => {
      swErr.textContent = '';
      try {
        await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/templates-only/${encodeURIComponent(toolId)}`, { method: 'PUT', body: { on: cb.checked } });
        toast(cb.checked ? `People in ${p.name} now use ${toolName} only through its published templates` : `People in ${p.name} can open ${toolName} on its own again`);
        reload();
      } catch (ex) { cb.checked = !cb.checked; swErr.textContent = ex.message; }
    });
    return el('div', { class: 'stack template-only' },
      el('label', { class: 'chk' }, cb, el('span', {}, `Partners use ${toolName} only through its published templates`)),
      el('p', { class: 'sub flush' }, on
        ? `${toolName} is not in their gallery or search. Its Start chooser offers only the templates published to them, and a server render must name one. Copies they saved before keep opening.`
        : `Off: people in ${p.name} can also open ${toolName} on its own, outside these rules.`),
      on ? gapLine(toolId, toolName) : null,
      swErr);
  };
  // "Takes from the company" (plans/82 M3): which inputs fill from each
  // partner company's details. One select per input, nothing chosen by default.
  const fields = data.companyFields ?? [];
  const fieldLabel = (id) => fields.find((f) => f.id === id)?.label ?? id;
  // A picture input takes a logo or the mark, a text input takes a detail; an
  // input of unknown type is offered both. The current choice stays listed.
  const fieldsFor = (input, bound) => fields.filter((f) => !input.type || !f.kind || f.id === bound
    || (input.type === 'asset' ? f.kind === 'logo' : f.kind === 'text'));
  const bindingsPicker = (inputs, bindings, kind) => {
    const selects = new Map(inputs.map((i) => [i.id, el('select', { 'aria-label': `What ${i.label} takes from the company` },
      el('option', { value: '' }, 'Not from the company'),
      ...fieldsFor(i, bindings?.[i.id]).map((f) => el('option', { value: f.id, ...(bindings?.[i.id] === f.id ? { selected: 'selected' } : {}) }, f.label)))]));
    return {
      el: el('div', { class: 'stack template-bindings' },
        el('strong', {}, 'Takes from the company'),
        el('p', { class: 'sub flush' }, kind === 'rules-tool'
          ? 'Each input you choose here is filled from the partner’s company details and fixed there.'
          : 'Each input you choose here is filled from the partner’s company details. An input partners cannot change is fixed to their company’s value; one they can change starts from it.'),
        el('div', { class: 'grant-fields' }, ...inputs.map((i) => field(i.label, selects.get(i.id))))),
      value: () => {
        const out = Object.fromEntries([...selects].filter(([, sel]) => sel.value).map(([id, sel]) => [id, sel.value]));
        return Object.keys(out).length ? out : null;
      },
    };
  };
  const switchShown = new Set();
  const uploadRules = async (file, path) => {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error(out?.error?.message ?? res.statusText);
    return out;
  };

  // "This template is for" (plans/82 M7): the purposes an agent's request can start
  // from it, in the engine's own words, checked by the server against its rules.
  const vocab = data.intentVocabulary ?? { purposes: [], surfaces: [], roles: [] };
  const sentence = (id) => { const words = id.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/-/g, ' ').toLowerCase(); return words.charAt(0).toUpperCase() + words.slice(1); };
  const intentLine = (intents) => {
    const purposes = intents.map((e) => sentence(e.purpose)).join(' · ');
    const surfaces = [...new Set(intents.flatMap((e) => Object.keys(e.surfaces ?? {})))].map(sentence);
    return surfaces.length ? `${purposes} · ${surfaces.join(', ')}` : purposes;
  };
  const intentsEditor = (t, done) => {
    const first = t.intents?.[0] ?? {};
    const chosenPurposes = new Set((t.intents ?? []).map((e) => e.purpose));
    const chosenSurfaces = new Set(Object.keys(first.surfaces ?? {}));
    const purposeList = el('div', { class: 'chk-list template-purposes' }, ...vocab.purposes.map((v) => {
      const cb = el('input', { type: 'checkbox', ...(chosenPurposes.has(v.id) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) chosenPurposes.add(v.id); else chosenPurposes.delete(v.id); });
      return el('label', { class: 'chk' }, cb, el('span', {}, sentence(v.id)), el('span', { class: 'muted' }, ` ${v.meaning}`));
    }));
    const surfaceList = el('div', { class: 'chk-list template-surfaces' }, ...vocab.surfaces.map((id) => {
      const cb = el('input', { type: 'checkbox', ...(chosenSurfaces.has(id) ? { checked: 'checked' } : {}) });
      cb.addEventListener('change', () => { if (cb.checked) chosenSurfaces.add(id); else chosenSurfaces.delete(id); });
      return el('label', { class: 'chk' }, cb, el('span', {}, sentence(id)));
    }));
    // Which input takes each piece of content, among the ones partners or their company fill.
    const open = t.editable ? new Set([...t.editable, ...Object.keys(t.bindings ?? {})]) : null;
    const inputs = t.inputs.filter((i) => !open || open.has(i.id));
    const roleOf = (inputId) => Object.entries(first.roles ?? {}).find(([, id]) => id === inputId)?.[0]
      ?? ((first.needs ?? []).includes(inputId) || vocab.roles.some((r) => r.id === inputId && (first.needs ?? []).includes(r.id)) ? inputId : '');
    const roleRows = inputs.map((i) => {
      const fits = vocab.roles.filter((r) => !i.type || r.types.includes(i.type));
      const current = roleOf(i.id);
      const sel = el('select', { 'aria-label': `What ${i.label} gives` }, el('option', { value: '' }, 'Nothing an agent fills'),
        ...fits.map((r) => el('option', { value: r.id, ...(r.id === current ? { selected: 'selected' } : {}) }, sentence(r.id))));
      const needed = el('input', { type: 'checkbox', ...(current && (first.needs ?? []).includes(current) ? { checked: 'checked' } : {}) });
      return { input: i, sel, needed, el: el('div', { class: 'template-role' }, field(i.label, sel), el('label', { class: 'chk' }, needed, el('span', {}, 'Needed'))) };
    });
    const saveErr = errSpan();
    const value = () => {
      const roles = {};
      const needs = [];
      for (const r of roleRows) {
        if (!r.sel.value) continue;
        if (r.sel.value !== r.input.id) roles[r.sel.value] = r.input.id;
        if (r.needed.checked) needs.push(r.sel.value);
      }
      const surfaces = Object.fromEntries([...chosenSurfaces].map((id) => [id, {}]));
      return [...chosenPurposes].map((purpose) => ({ purpose, ...(needs.length ? { needs } : {}), ...(Object.keys(roles).length ? { roles } : {}), ...(chosenSurfaces.size ? { surfaces } : {}) }));
    };
    return el('div', { class: 'stack template-intents-editor' },
      el('strong', {}, 'This template is for'),
      el('p', { class: 'sub flush' }, 'When an agent says what a piece has to do, a template that serves that purpose can be chosen, starting from its values. Partners’ agents see it only if it is published to them.'),
      field('Purposes', purposeList), field('Shapes it draws', surfaceList),
      roleRows.length ? el('div', { class: 'stack' }, el('span', { class: 'field-label' }, 'Content an agent gives'), ...roleRows.map((r) => r.el)) : null,
      el('p', { class: 'programme-actions' },
        el('button', { class: 'primary', onclick: async () => {
          saveErr.textContent = '';
          const intents = value();
          try { await api(`${base}/${bare(t.id)}`, { method: 'PUT', body: { intents: intents.length ? intents : null } }); toast(`Saved what ${t.name} is for`); reload(); }
          catch (ex) { saveErr.textContent = ex.message; }
        } }, 'Save'),
        t.intents ? el('button', { onclick: async () => {
          saveErr.textContent = '';
          try { await api(`${base}/${bare(t.id)}`, { method: 'PUT', body: { intents: null } }); toast(`${t.name} is for no purpose now`); reload(); }
          catch (ex) { saveErr.textContent = ex.message; }
        } }, 'Clear') : null,
        el('button', { onclick: done }, 'Cancel')),
      saveErr);
  };

  const row = (t) => {
    const err = errSpan();
    const panel = el('div', { class: 'stack template-panel', hidden: 'hidden' });
    const showPanel = (...nodes) => { panel.replaceChildren(...nodes); panel.hidden = !nodes.length; };
    const kindLine = t.kind === 'rules-tool' ? 'Share with rules file, made in Design' : `${t.toolName} template`;
    // A rules tool fixes each input it takes from the company.
    const canChange = t.kind === 'rules-tool' || t.editable
      ? (t.inputs.filter((i) => (t.editable ?? []).includes(i.id) && !(t.kind === 'rules-tool' && t.bindings?.[i.id])).map((i) => i.label).join(', ') || 'Nothing')
      : `Everything (${t.inputs.length} input${t.inputs.length === 1 ? '' : 's'})`;
    const change = el('button', { onclick: () => {
      const who = audiencePicker(t.groups);
      const rules = t.kind === 'template' ? rulesPicker(t.inputs, t.editable, t.fixedTheme) : null;
      const takes = t.inputs.length && fields.length ? bindingsPicker(t.inputs, t.bindings, t.kind) : null;
      const saveErr = errSpan();
      showPanel(
        field('Who gets it', who.list),
        rules ? rules.el : el('p', { class: 'sub flush' }, 'A Share with rules file brings its own rules. Change them in Lolly, then upload a new version.'),
        takes ? takes.el : null,
        el('p', { class: 'programme-actions' },
          el('button', { class: 'primary', onclick: async () => {
            saveErr.textContent = '';
            try {
              await api(`${base}/${bare(t.id)}`, { method: 'PUT', body: { groups: who.value(), ...(rules ? { editable: rules.value(), fixedTheme: rules.fixedTheme() } : {}), ...(takes ? { bindings: takes.value() } : {}) } });
              toast(`Saved ${t.name}`); reload();
            } catch (ex) { saveErr.textContent = ex.message; }
          } }, 'Save'),
          el('button', { onclick: () => showPanel() }, 'Cancel')),
        saveErr);
    } }, 'Change');
    const fileInput = el('input', { type: 'file', accept: '.lolly', hidden: 'hidden' });
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      err.textContent = '';
      try { const out = await uploadRules(f, `${base}/${bare(t.id)}/versions`); toast(`Version ${out.version} of ${t.name} published`); reload(); }
      catch (ex) { err.textContent = ex.message; fileInput.value = ''; }
    });
    const newVersion = el('button', { onclick: () => {
      if (t.kind === 'rules-tool') { fileInput.click(); return; }
      const same = data.candidates.filter((c) => c.toolId === t.toolId);
      if (!same.length) { showPanel(el('p', { class: 'muted' }, `Save the changed ${t.toolName} template in Lolly and submit it to the catalog, then come back here.`)); return; }
      const pick = el('select', { 'aria-label': 'New version from' }, ...same.map((c) => el('option', { value: c.id }, c.name)));
      const vErr = errSpan();
      showPanel(field('New version from', pick),
        el('p', { class: 'sub flush' }, 'Partners keep what they changed in their saved copies and are told a new version is ready.'),
        el('p', { class: 'programme-actions' },
          el('button', { class: 'primary', onclick: async () => {
            vErr.textContent = '';
            try { const out = await api(`${base}/${bare(t.id)}/versions`, { method: 'POST', body: { from: pick.value } }); toast(`Version ${out.version} of ${t.name} published`); reload(); }
            catch (ex) { vErr.textContent = ex.message; }
          } }, 'Publish this version'),
          el('button', { onclick: () => showPanel() }, 'Cancel')),
        vErr);
    } }, 'New version');
    const retire = el('button', { class: 'danger', onclick: () => {
      const others = data.templates.filter((o) => o.id !== t.id && !o.retired);
      const pick = el('select', { 'aria-label': 'Replaced by' }, el('option', { value: '' }, 'Nothing'), ...others.map((o) => el('option', { value: o.id }, o.name)));
      const rErr = errSpan();
      showPanel(
        el('p', { class: 'flush' }, el('strong', {}, `Retire ${t.name}?`)),
        el('p', { class: 'sub flush' }, 'It leaves partners’ homes and tool choosers now. Saved copies keep working and say it was retired.'),
        others.length ? field('Replaced by (optional)', pick) : null,
        el('p', { class: 'programme-actions' },
          el('button', { class: 'danger', onclick: async () => {
            rErr.textContent = '';
            try { await api(`${base}/${bare(t.id)}/retire`, { method: 'POST', body: { ...(pick.value ? { replacedBy: pick.value } : {}) } }); toast(`Retired ${t.name}`); reload(); }
            catch (ex) { rErr.textContent = ex.message; }
          } }, 'Retire'),
          el('button', { onclick: () => showPanel() }, 'Cancel')),
        rErr);
    } }, 'Retire');
    const restore = el('button', { onclick: async () => {
      err.textContent = '';
      try { await api(`${base}/${bare(t.id)}/restore`, { method: 'POST' }); toast(`Published ${t.name} again`); reload(); }
      catch (ex) { err.textContent = ex.message; }
    } }, 'Publish again');
    const purposes = t.kind === 'template' && vocab.purposes.length ? el('button', { onclick: () => showPanel(intentsEditor(t, () => showPanel())) }, 'Purposes') : null;
    const version = t.kind === 'rules-tool' ? (t.toolVersion ?? String(t.version)) : String(t.version);
    return el('div', { class: 'template-row' },
      el('div', { class: 'template-cells' },
        el('div', { class: 'template-name' },
          el('strong', {}, t.name),
          el('div', { class: 'muted' }, kindLine),
          t.rebuilt ? el('div', { class: 'muted' }, 'Rebuilt with this workspace’s Design') : null,
          t.state === 'submitted' ? el('span', { class: 'status review' }, 'Waiting for review') : null,
          t.retired ? el('span', { class: 'status revoked' }, `Retired ${day(t.retired.at)}${t.retired.replacedByName ? `, replaced by ${t.retired.replacedByName}` : ''}`) : null),
        el('div', {}, el('div', { class: 'template-label' }, 'Who gets it'), t.audience.map((a) => a.label).join(', ')),
        el('div', {}, el('div', { class: 'template-label' }, 'Partners can change'), canChange,
          t.bindings ? el('div', { class: 'muted template-takes' }, `From the company: ${Object.entries(t.bindings).map(([id, f]) => `${t.inputs.find((i) => i.id === id)?.label ?? id} (${fieldLabel(f)})`).join(', ')}`) : null),
        el('div', {}, el('div', { class: 'template-label' }, 'Version'), version, el('div', { class: 'muted' }, `Published ${day(t.publishedAt)}`)),
        el('div', { class: 'programme-actions template-actions' }, ...(t.retired ? [restore] : [change, ...(purposes ? [purposes] : []), newVersion, retire]), fileInput)),
      t.kind === 'template' && t.intents?.length ? el('p', { class: 'flush template-intents' }, el('span', { class: 'template-label' }, 'This template is for: '), intentLine(t.intents)) : null,
      t.toolOpenTo?.filter((n) => n !== p.name).length && !t.retired ? openNote(t.toolName, t.toolOpenTo.filter((n) => n !== p.name)) : null,
      // The switch, once per tool, on the first live row that starts it.
      t.kind === 'template' && !t.retired && (p.tools.includes(t.toolId) || onlyTools.has(t.toolId)) && !switchShown.has(t.toolId)
        ? (switchShown.add(t.toolId), onlySwitch(t.toolId, t.toolName)) : null,
      panel, err);
  };

  // Publishing: a catalog template, or a Share with rules file.
  const UPLOAD = 'upload';
  const source = el('select', { 'aria-label': 'Template' },
    el('option', { value: '', selected: 'selected' }, 'Choose a template'),
    ...data.candidates.map((c) => el('option', { value: c.id }, `${c.name} (${c.toolName})`)),
    el('option', { value: UPLOAD }, 'Upload a Share with rules file (.lolly)'));
  const file = el('input', { type: 'file', accept: '.lolly', 'aria-label': 'Share with rules file' });
  const fileField = field('Share with rules file', file, { class: 'template-file' });
  const who = audiencePicker([`programme-${p.id}`]);
  const rulesHost = el('div', { class: 'stack' });
  const pubErr = errSpan();
  const publish = el('button', { class: 'primary', disabled: 'disabled' }, 'Publish');
  let rules = null;
  const sync = () => {
    const chosen = data.candidates.find((c) => c.id === source.value);
    fileField.hidden = source.value !== UPLOAD;
    rules = chosen ? rulesPicker(chosen.inputs, null) : null;
    const publishNote = (toolName) => el('p', { class: 'policy-warning template-open-note' },
      `People in ${p.name} can also open ${toolName} on its own, outside these rules. Once it is published, its row has a switch to keep them inside.`);
    rulesHost.replaceChildren(...(rules ? [rules.el, ...(p.tools.includes(chosen.toolId) && !onlyTools.has(chosen.toolId) ? [publishNote(chosen.toolName)] : [])]
      : source.value === UPLOAD ? [el('p', { class: 'sub flush' }, 'A Share with rules file brings its own rules: partners change only what its designer chose.')] : []));
    publish.disabled = !source.value;
  };
  source.addEventListener('change', sync);
  sync();
  publish.addEventListener('click', async () => {
    pubErr.textContent = '';
    const groups = who.value();
    if (!groups.length) { pubErr.textContent = 'Choose who gets it.'; return; }
    publish.disabled = true;
    try {
      if (source.value === UPLOAD) {
        const f = file.files?.[0];
        if (!f) { pubErr.textContent = 'Choose the .lolly file Share with rules downloaded.'; publish.disabled = false; return; }
        const out = await uploadRules(f, `${base}/rules-file?${new URLSearchParams({ groups: groups.join(',') })}`);
        toast(out.state === 'submitted' ? 'Sent. It is waiting for review.' : 'Published');
      } else {
        await api(base, { method: 'POST', body: { from: source.value, groups, editable: rules?.value() ?? null, fixedTheme: rules?.fixedTheme() ?? false } });
        toast('Published');
      }
      reload();
    } catch (ex) { pubErr.textContent = ex.message; publish.disabled = false; }
  });

  const current = data.templates;
  const rowEls = current.map(row);
  // A switch left on for a tool with no live template here still shows, with its gap line.
  const orphanSwitches = [...onlyTools].filter((toolId) => !switchShown.has(toolId))
    .map((toolId) => onlySwitch(toolId, (data.templatesOnlyTools ?? []).find((x) => x.id === toolId)?.name ?? toolId));
  host.replaceChildren(el('div', { class: 'card stack' },
    headingWithTip('h2', 'Templates',
      `Starting points people in ${p.name} see on their home and in each tool. They change only what the template allows.`),
    current.length ? el('div', { class: 'template-list' }, ...rowEls) : el('p', { class: 'muted' }, 'No templates yet.'),
    ...orphanSwitches,
    el('details', { class: 'compose-section', open: current.length ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, 'Publish a template')),
      el('div', { class: 'stack' },
        el('div', { class: 'grant-fields' }, field('Template', source), fileField),
        field('Who gets it', who.list),
        rulesHost,
        el('p', {}, publish),
        pubErr))));
}

// People, companies and ending a partnership (plans/82 M1 part 2). Every step
// that changes something shows what it will do first and asks once.
async function programmePeople(p, host, lastResult = null) {
  let data, domains, folderData;
  try {
    [data, { domains }, folderData] = await Promise.all([
      api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`),
      api(`/api/v1/partner-domains?programme=${encodeURIComponent(p.id)}`),
      api(`/api/v1/programmes/${encodeURIComponent(p.id)}/folders`),
    ]);
  } catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const reload = () => programmePeople(p, host);
  // An end date in a list is a whole day in UTC (it ends at 23:59:59 UTC), so
  // it reads back as that same day wherever the admin is.
  const day = (iso) => iso ? `${new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })} (UTC)` : '';

  // Companies.
  const companyName = el('input', { placeholder: 'Acme Distribution', 'aria-label': 'Company name' });
  const companyErr = errSpan();
  const companiesCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Companies',
      'The partner organisations in this programme. A company can have its own input rules and collections, and people can be added to it. Open one to set up its logos and details, once, for every piece its people make.'),
    data.companies.length
      ? el('p', { class: 'chips' }, ...data.companies.map((c) => el('a', { class: 'chip', href: `#/programmes?id=${encodeURIComponent(p.id)}&company=${encodeURIComponent(c.id)}` }, c.name)))
      : el('p', { class: 'muted' }, 'No companies yet.'),
    el('form', { class: 'formrow', onsubmit: async (e) => {
      e.preventDefault(); companyErr.textContent = '';
      const name = companyName.value.trim(); const id = slugOf(name);
      if (!id) { companyErr.textContent = 'Name the company.'; return; }
      try { await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/companies/${id}`, { method: 'PUT', body: { name } }); toast(`Added ${name}`); reload(); }
      catch (ex) { companyErr.textContent = ex.message; }
    } }, field('New company', companyName), el('div', {}, el('button', {}, 'Add company'))),
    companyErr);

  // Domains (plans/82 M1 part 2b): anyone who signs in with a verified address
  // at one of these joins. Each says plainly how it was proved.
  const domainState = (d) => {
    if (d.status === 'asserted') {
      return [el('span', { class: 'status review' }, 'Admin-asserted'),
        el('div', { class: 'muted' }, `By ${d.asserted.by.name}, ${day(d.asserted.at)}${d.asserted.reason ? `. Reason: ${d.asserted.reason}` : ''}`)];
    }
    if (d.status === 'verified') {
      return [el('span', { class: 'status live' }, 'DNS verified'), el('div', { class: 'muted' }, `Record found ${day(d.verifiedAt)}, looked up again every day`)];
    }
    if (d.status === 'paused') {
      return [el('span', { class: 'status revoked' }, 'Paused'),
        el('div', { class: 'muted' }, `The DNS record was not found on ${day(d.missingSince)}. Nobody new joins until it is back; people already in keep their access.`)];
    }
    return [el('span', { class: 'status expired' }, 'Waiting for the DNS record'),
      el('div', { class: 'muted' }, d.lastError ? `The last lookup failed (${d.lastError}). Lolly Work tries again every hour.` : 'Lolly Work looks for it every hour.')];
  };
  const domainRow = (d) => {
    const rule = d.rules.find((r) => r.programme.id === p.id) ?? {};
    const rowErr = errSpan();
    const check = d.proof === 'txt' ? el('button', { onclick: async () => {
      rowErr.textContent = ''; check.disabled = true;
      try {
        const r = await api(`/api/v1/partner-domains/${encodeURIComponent(d.domain)}/check`, { method: 'POST' });
        toast(r.status === 'verified' ? `${d.domain}: record found${r.joined.length ? `, ${r.joined.length} joined` : ''}` : `${d.domain}: record not found yet`);
        reload();
      } catch (ex) { rowErr.textContent = ex.message; check.disabled = false; }
    } }, 'Check now') : null;
    const assertBtn = d.proof === 'txt' ? armConfirmButton({}, 'Activate without DNS', 'Activate on your say-so?', async (disarm) => {
      rowErr.textContent = '';
      try {
        const r = await api(`/api/v1/partner-domains/${encodeURIComponent(d.domain)}`, { method: 'PUT', body: { proof: 'admin' } });
        toast(`${d.domain} is active${r.joined.length ? `: ${r.joined.length} joined` : ''}`); reload();
      } catch (ex) { rowErr.textContent = ex.message; disarm(); }
    }) : null;
    const toDns = d.proof === 'admin' ? el('button', { onclick: async () => {
      rowErr.textContent = ''; toDns.disabled = true;
      try {
        const r = await api(`/api/v1/partner-domains/${encodeURIComponent(d.domain)}`, { method: 'PUT', body: { proof: 'txt' } });
        toast(r.status === 'verified' ? `${d.domain}: DNS record found` : `${d.domain} now waits for its DNS record`); reload();
      } catch (ex) { rowErr.textContent = ex.message; toDns.disabled = false; }
    } }, 'Prove by DNS instead') : null;
    const remove = armConfirmButton({ class: 'danger' }, 'Remove', 'Really remove?', async (disarm) => {
      rowErr.textContent = '';
      try { await api(`/api/v1/partner-domains/${encodeURIComponent(d.domain)}?programme=${encodeURIComponent(p.id)}`, { method: 'DELETE' }); toast(`Removed ${d.domain}`); reload(); }
      catch (ex) { rowErr.textContent = ex.message; disarm(); }
    });
    const record = d.status === 'pending' || d.status === 'paused' ? el('div', { class: 'domain-record stack' },
      el('p', { class: 'flush' }, `Ask whoever runs ${d.domain} to publish this TXT record:`),
      el('dl', { class: 'domain-record-fields' },
        el('dt', {}, 'Name'), el('dd', {}, el('code', {}, d.txt.name), ' ', copyButton(() => d.txt.name, 'Copy')),
        el('dt', {}, 'Value'), el('dd', {}, el('code', {}, d.txt.value), ' ', copyButton(() => d.txt.value, 'Copy')))) : null;
    return el('div', { class: 'domain-row stack' },
      el('div', { class: 'domain-head' },
        el('strong', {}, d.domain),
        el('span', {}, rule.company ? rule.company.name : 'No company'),
        el('span', {}, rule.endsAt ? `Ends ${day(rule.endsAt)}` : 'No end date'),
        el('span', {}, d.members ? `${d.members} ${d.members === 1 ? 'person' : 'people'} joined through it so far` : 'Nobody joined through it yet')),
      el('div', {}, ...domainState(d)),
      record,
      el('p', { class: 'flush programme-actions' }, check, assertBtn, toDns, remove),
      rowErr);
  };
  const domainInput = el('input', { placeholder: 'partner.example', 'aria-label': 'Domain', autocapitalize: 'off', spellcheck: 'false' });
  const domainCompany = el('select', { 'aria-label': 'Company' }, el('option', { value: '' }, 'No company'),
    ...data.companies.map((c) => el('option', { value: c.id }, c.name)));
  const domainEnds = el('input', { type: 'date', 'aria-label': 'End date' });
  const domainReason = el('input', { placeholder: 'Optional, for example the partner agreement', 'aria-label': 'Reason' });
  const domainOut = el('div', { class: 'stack' });
  const domainErr = errSpan();
  const domainBody = (extra) => ({ programme: p.id, ...(domainCompany.value ? { company: domainCompany.value } : {}),
    ...(domainEnds.value ? { endsAt: domainEnds.value } : {}), ...extra });
  const addDomain = async (body, btn) => {
    domainErr.textContent = ''; btn.disabled = true;
    const domain = domainInput.value.trim().toLowerCase();
    try {
      const r = await api(`/api/v1/partner-domains/${encodeURIComponent(domain)}`, { method: 'PUT', body: domainBody(body) });
      const active = r.status === 'verified' || r.status === 'asserted';
      const movedNote = r.moved?.length ? ` ${r.moved.length} staff ${r.moved.length === 1 ? 'account' : 'accounts'} moved in as you chose.` : '';
      toast((active ? `Added ${r.domain}${r.joined.length ? `: ${r.joined.length} joined now.` : '.'}` : `Added ${r.domain}. Publish its DNS record to activate the domain.`) + movedNote);
      reload();
    } catch (ex) { domainErr.textContent = ex.message; btn.disabled = false; }
  };
  const domainPreview = async () => {
    domainErr.textContent = ''; domainOut.replaceChildren();
    const domain = domainInput.value.trim().toLowerCase();
    if (!domain) { domainErr.textContent = 'Type a domain.'; domainInput.focus(); return; }
    try {
      const dry = await api(`/api/v1/partner-domains/${encodeURIComponent(domain)}`, { method: 'PUT', body: domainBody({ dryRun: true }) });
      // Staff stay as they are unless the admin ticks the box below: joining a
      // programme would narrow them to it (plans/82 M1 part 2b, review).
      const staff = dry.accounts.filter((a) => a.staff);
      const others = dry.accounts.filter((a) => !a.staff);
      const joins = others.filter((a) => a.joins);
      const moveBox = el('input', { type: 'checkbox' });
      const moveIds = () => (moveBox.checked ? staff.map((a) => a.id) : []);
      const withMoves = (extra) => ({ ...extra, ...(moveIds().length ? { moveStaff: moveIds() } : {}) });
      const viaDns = el('button', { class: 'primary', onclick: () => addDomain(withMoves({}), viaDns) }, 'Add, proved by DNS');
      const viaAdmin = armConfirmButton({}, 'Add on my say-so', 'Add without DNS?', (disarm) => addDomain(withMoves({ proof: 'admin', ...(domainReason.value.trim() ? { reason: domainReason.value.trim() } : {}) }), viaAdmin).finally(disarm));
      const person = (a, what) => el('tr', {}, el('td', {}, a.name ?? a.email, el('div', { class: 'muted' }, a.email)), el('td', {}, ...what));
      const partnerLine = !others.length ? null : others.length === 1
        ? `1 partner account at ${dry.domain} already signs in here. ${joins.length ? 'Once the domain is active, this account joins straight away.' : 'This account does not join straight away. The table says why.'}`
        : `${others.length} partner accounts at ${dry.domain} already sign in here. `
          + (!joins.length ? 'None of them joins straight away. The table says why.'
            : joins.length === others.length ? 'Once the domain is active, they join straight away.'
              : `Once the domain is active, ${joins.length} of them join straight away.`);
      domainOut.replaceChildren(...[
        !dry.accounts.length ? el('p', { class: 'flush' }, `Nobody at ${dry.domain} signs in here yet. People join when they first sign in with a verified address there.`) : null,
        partnerLine ? el('p', { class: 'flush' }, partnerLine) : null,
        others.length ? dataTable(['Person', 'What happens'], others.map((a) => person(a, [
          a.joins ? 'Joins now' : a.later ? 'Joins later' : 'Does not join', a.reason ? el('div', { class: 'muted' }, a.reason) : null]))) : null,
        staff.length ? el('div', { class: 'stack domain-staff' },
          el('h4', { class: 'flush' }, `Already in this workspace as staff: will not join (${staff.length})`),
          el('p', { class: 'sub flush' }, 'They keep their access as it is. Joining a programme would limit them to its tools and assets, so they move only if you tick the box below.'),
          dataTable(['Person', 'Today'], staff.map((a) => person(a, ['Staff']))),
          el('label', { class: 'chk' }, moveBox, el('span', {}, `Also move ${staff.length === 1 ? 'this account' : `these ${staff.length} accounts`} into the programme as ${staff.length === 1 ? 'a partner' : 'partners'}`))) : null,
        el('p', { class: 'sub flush' }, 'Proved by DNS: you get a TXT record to publish, and the domain becomes active once Lolly Work finds the record. On your say-so: active now, and your name, the time and the reason go in Audit.'),
        field('Reason, if you add the domain on your say-so', domainReason),
        el('p', { class: 'programme-actions' }, viaDns, viaAdmin)].filter(Boolean));
    } catch (ex) { domainErr.textContent = ex.message; }
  };
  const domainsCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Domains',
      'Anyone who signs in with a verified address at one of these domains joins this programme, and the company you choose. Public mail domains and your own domains cannot be added.'),
    domains.length ? el('div', { class: 'stack domain-list' }, ...domains.map(domainRow)) : el('p', { class: 'muted' }, 'No domains yet.'),
    el('details', { class: 'compose-section', open: domains.length ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, 'Add a domain')),
      el('div', { class: 'stack' },
        el('div', { class: 'grant-fields' }, field('Domain', domainInput), field('Company', domainCompany), field('End date (optional)', domainEnds)),
        el('p', {}, el('button', { onclick: domainPreview }, 'Preview')), domainErr, domainOut)));

  // People, and adding many at once.
  const rows = [
    ...data.people.map((m) => el('tr', {}, el('td', {}, m.name), el('td', {}, m.email), el('td', {}, m.company?.name ?? '—'),
      el('td', {}, m.disabled ? el('span', { class: 'status revoked' }, 'Disabled') : 'Signs in',
        m.joinedThrough ? el('div', { class: 'muted' }, `Joined through ${m.joinedThrough}`) : null),
      el('td', {}, m.endsAt ? `Ends ${day(m.endsAt)}` : 'No end date'))),
    ...data.invited.map((m) => el('tr', {}, el('td', { class: 'muted' }, '—'), el('td', {}, m.email), el('td', {}, m.company?.name ?? '—'),
      el('td', {}, 'Invited, not signed in yet'),
      el('td', {}, m.endsAt ? `Ends ${day(m.endsAt)}` : 'No end date'))),
  ];
  const countLine = `${data.people.length} signed in, ${data.invited.length} invited`;
  const list = el('textarea', { rows: '5', spellcheck: 'false', 'aria-label': 'People to add',
    placeholder: 'ana@partner.example, Ana Silva, Acme Distribution, 2027-06-30\nbo@partner.example' });
  const out = el('div', { class: 'stack' });
  const addErr = errSpan();
  const statusLabel = { new: 'New, will be invited', existing: 'Signs in already, will be added', already: 'Already in, nothing to do', invalid: 'Cannot add', duplicate: 'Listed twice' };
  const resultLabel = { invited: 'Invited', added: 'Added', unchanged: 'Unchanged', skipped: 'Skipped', refused: 'Refused' };
  const rowTable = (rs, label) => dataTable(['Line', 'Email', 'Company', 'Ends', 'What happens'], rs.map((r) => el('tr', {},
    el('td', {}, String(r.line)), el('td', {}, r.email), el('td', {}, r.company ?? '—'), el('td', {}, r.endsAtIso ? day(r.endsAtIso) : '—'),
    el('td', {}, label(r), r.reason ? el('div', { class: 'muted' }, r.reason) : null))));
  const preview = async () => {
    addErr.textContent = ''; out.replaceChildren();
    try {
      const plan = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`, { method: 'POST', body: { text: list.value } });
      const doable = (plan.summary.new ?? 0) + (plan.summary.existing ?? 0);
      const confirm = el('button', { class: 'primary', disabled: doable ? null : 'disabled', onclick: async () => {
        confirm.disabled = true;
        try {
          const done = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/people`, { method: 'POST', body: { text: list.value, apply: true } });
          await programmePeople(p, host, done);
        } catch (ex) { addErr.textContent = ex.message; confirm.disabled = false; }
      } }, doable ? `Add ${doable} ${doable === 1 ? 'person' : 'people'}` : 'Nothing to add');
      out.replaceChildren(el('p', {}, `${plan.summary.new} new, ${plan.summary.existing} already signing in, ${plan.summary.already} already in, ${plan.summary.invalid + plan.summary.duplicate} cannot be added.`),
        rowTable(plan.rows, (r) => statusLabel[r.status] ?? r.status), el('p', {}, confirm));
    } catch (ex) { addErr.textContent = ex.message; }
  };
  // The result of the list just added, kept across the reload: one sign-in
  // message for everyone it invited (Work sends no email), then each row.
  if (lastResult) {
    const message = el('textarea', { rows: '4', readonly: 'readonly', 'aria-label': 'Sign-in message for everyone invited' });
    message.value = lastResult.message ?? '';
    out.replaceChildren(...[
      el('p', {}, el('strong', {}, 'Done.'), ` ${lastResult.rows.filter((r) => r.result === 'invited').length} invited, ${lastResult.rows.filter((r) => r.result === 'added').length} added.`),
      lastResult.message ? el('div', { class: 'stack' },
        el('p', { class: 'flush' }, 'Send everyone you invited this one message, by email or chat:'),
        message, el('p', {}, copyButton(() => message.value, 'Copy message')),
        el('p', { class: 'sub flush' }, 'Each person’s own invite link is in ', el('a', { href: '#/users' }, 'People'), ' → Invitations, if you would rather send them one by one.')) : null,
      rowTable(lastResult.rows, (r) => resultLabel[r.result] ?? r.result)].filter(Boolean));
  }
  const peopleCard = el('div', { class: 'card stack' },
    el('h2', {}, 'People ', el('span', { class: 'muted' }, countLine)),
    rows.length ? dataTable(['Name', 'Email', 'Company', 'Status', 'Access'], rows) : el('p', { class: 'muted' }, 'Nobody yet.'),
    el('details', { class: 'compose-section', open: rows.length && !lastResult ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, 'Add people')),
      el('div', { class: 'stack' },
        headingWithTip('h3', 'Add people',
          'Paste a list or a CSV: one address per line, optionally followed by a name, a company and an end date (YYYY-MM-DD), separated by commas. You see what will happen before anything does, and adding the same list again changes nothing.'),
        list, el('p', {}, el('button', { onclick: preview }, 'Preview')), addErr, out)));

  // Ending the partnership (plans/82 M5): who, when, a notice before the end and
  // their projects; the dry run shows everything it ends, one table per kind.
  const endCard = p.endedAt ? null : endPartnershipCard(p, { companies: data.companies, domains, reload });

  // Provider folders (plans/82 M1 part 2c): one folder of a connected source,
  // and everything in it, for the whole programme or one company in it.
  const assetsText = (n) => `${n} ${n === 1 ? 'asset' : 'assets'}`;
  const folderName = (path) => path || 'All of it';
  const folderRow = (f) => {
    const rowErr = errSpan();
    const query = new URLSearchParams({ provider: f.provider.id, path: f.path, ...(f.company ? { company: f.company.id } : {}) });
    const remove = armConfirmButton({ class: 'danger' }, 'Remove', 'Really remove?', async (disarm) => {
      rowErr.textContent = '';
      try { await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/folders?${query}`, { method: 'DELETE' }); toast(`Removed ${folderName(f.path)}`); reload(); }
      catch (ex) { rowErr.textContent = ex.message; disarm(); }
    });
    return el('tr', {},
      el('td', {}, el('div', {}, el('strong', {}, folderName(f.path)), el('div', { class: 'muted' }, f.provider.label))),
      el('td', {}, f.company ? f.company.name : `Everyone in ${p.name}`),
      el('td', {}, f.endsAt ? `Ends ${day(f.endsAt)}` : 'No end date'),
      el('td', {}, assetsText(f.assets)),
      el('td', {}, remove, rowErr));
  };
  const sources = folderData.providers ?? [];
  const sourceSel = el('select', { 'aria-label': 'Source' }, ...sources.map((s) => el('option', { value: s.id }, s.label)));
  const folderSel = el('select', { 'aria-label': 'Folder' });
  // Nothing is chosen at first, and "All of it" comes last: pressing the
  // button without looking must never give partners the whole source.
  // Option values: '' is no choice, 'whole' the whole source, 'path:<p>' a folder.
  const folderNote = el('p', { class: 'sub flush' });
  // Licences (plans/82 M4): how many files here record no licence, and a tick
  // that records the folder as the workspace's own in the same save.
  const canMark = (session?.console?.actions ?? []).includes('catalog.edit');
  const licenceNote = el('p', { class: 'sub flush' });
  const oursTick = el('input', { type: 'checkbox', 'aria-label': 'These files are ours' });
  const oursLabel = el('label', { class: 'chk', hidden: 'hidden' }, oursTick, el('span', {}, 'These files are ours: record a mark on the folder in the same save. Lolly does not check ownership.'));
  let coverageAsk = 0;
  const describeLicences = async (source, path) => {
    const ask = ++coverageAsk;
    licenceNote.textContent = ''; oursLabel.hidden = true; oursTick.checked = false;
    if (!source || path === null) return;
    const scope = path ? `folder:${source.id}/${path}` : `provider:${source.id}`;
    try {
      const c = await api(`/api/v1/catalog/rights/coverage?${new URLSearchParams({ scope })}`);
      if (ask !== coverageAsk) return;
      if (c.marked) { licenceNote.textContent = 'This folder is already marked as your own.'; return; }
      if (!c.unrecorded) return;
      licenceNote.textContent = `${c.unrecorded} of ${c.files} files here have no licence record and will not reach partners once the licence gate is on, until they are marked or their licence is recorded.`;
      oursLabel.hidden = !canMark;
    } catch { /* the count is a help, not a step */ }
  };
  const chosenPath = () => (folderSel.value === 'whole' ? '' : folderSel.value.startsWith('path:') ? folderSel.value.slice(5) : null);
  const describeChoice = () => {
    const source = sources.find((s) => s.id === sourceSel.value);
    const path = chosenPath();
    addFolder.disabled = path === null;
    void describeLicences(source, path);
    if (path === null || !source) { folderNote.textContent = ''; return; }
    const inside = source.folders.filter((f) => f.path && f.path !== path && (path === '' || f.path.startsWith(`${path}/`)));
    const names = inside.slice(0, 8).map((f) => `${f.path} (${f.assets})`);
    const more = inside.length > 8 ? `, and ${inside.length - 8} more folders` : '';
    folderNote.textContent = inside.length
      ? `This includes ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}${more}.`
      : '';
  };
  const fillFolders = () => {
    const source = sources.find((s) => s.id === sourceSel.value);
    const named = (source?.folders ?? []).filter((f) => f.path);
    const whole = (source?.folders ?? []).find((f) => !f.path);
    folderSel.replaceChildren(...(source && !source.synced
      ? [el('option', { value: '', disabled: 'disabled', selected: 'selected' }, 'Syncing: its folders appear when the first sync finishes')]
      : [el('option', { value: '', selected: 'selected' }, 'Choose a folder'),
        ...named.map((f) => el('option', { value: `path:${f.path}` }, `${f.path} (${assetsText(f.assets)})`)),
        ...(whole ? [el('option', { value: 'whole' }, `All of it (${assetsText(whole.assets)})`)] : [])]));
    describeChoice();
  };
  sourceSel.addEventListener('change', fillFolders);
  folderSel.addEventListener('change', describeChoice);
  const folderCompany = el('select', { 'aria-label': 'Who gets it' }, el('option', { value: '' }, `Everyone in ${p.name}`),
    ...data.companies.map((c) => el('option', { value: c.id }, c.name)));
  const folderEnds = el('input', { type: 'date', 'aria-label': 'End date' });
  const folderErr = errSpan();
  const addFolder = el('button', { class: 'primary', disabled: 'disabled', onclick: async () => {
    const path = chosenPath();
    if (path === null) return;
    folderErr.textContent = ''; addFolder.disabled = true;
    try {
      await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/folders`, { method: 'PUT', body: {
        provider: sourceSel.value, path, ...(path === '' ? { whole: true } : {}),
        ...(folderCompany.value ? { company: folderCompany.value } : {}), ...(folderEnds.value ? { endsAt: folderEnds.value } : {}),
      } });
      if (oursTick.checked && !oursLabel.hidden) {
        await api('/api/v1/catalog/rights/marks', { method: 'PUT', body: { scope: path ? `folder:${sourceSel.value}/${path}` : `provider:${sourceSel.value}` } });
      }
      toast(`Added ${folderName(path)}${oursTick.checked && !oursLabel.hidden ? ', marked as your own' : ''}`); reload();
    } catch (ex) { folderErr.textContent = ex.message; addFolder.disabled = false; }
  } }, 'Give this folder');
  fillFolders();
  const foldersCard = el('div', { class: 'card stack' },
    headingWithTip('h2', 'Provider folders',
      `Give one folder of a connected source, and everything inside it, to ${p.name} or to one company in it. They get those files even when the source is otherwise for your own people, and nothing else from it.`),
    folderData.folders.length
      ? dataTable(['Folder', 'Who gets it', 'Access', 'Holds', { label: '', sort: false }], folderData.folders.map(folderRow))
      : el('p', { class: 'muted' }, 'No folders yet.'),
    sources.length
      ? el('details', { class: 'compose-section', open: folderData.folders.length ? null : 'true' },
          el('summary', {}, el('span', { class: 'section-h' }, 'Give a folder')),
          el('div', { class: 'stack' },
            el('div', { class: 'grant-fields' }, field('Source', sourceSel), field('Folder', folderSel), field('Who gets it', folderCompany), field('End date (optional)', folderEnds)),
            folderNote,
            licenceNote,
            oursLabel,
            el('p', {}, addFolder),
            folderErr))
      : el('p', { class: 'muted' }, 'No connected sources yet. Connect one under Catalog, then come back to give a folder.'));

  host.replaceChildren(...[companiesCard, foldersCard, domainsCard, peopleCard, endCard].filter(Boolean));
}

// ── agent tokens and their use (plans/82 M7) ───────────────────────────────
// Every limit shows its value, where it comes from and the use against it, read
// from the routes that enforce them (Andy, 2026-11-07).
const LIMIT_KEYS = [['callsPerMinute', 'calls a minute'], ['rendersPerDay', 'renders a day'], ['rendersPerMonth', 'renders a month']];
const LIMIT_SOURCE = { token: 'set on this token', programme: 'the programme’s', instance: 'the instance default', none: 'no limit for an internal token' };
const countText = (n) => fmt(n ?? 0);
const limitText = (value, unit) => (value === null || value === undefined ? `No cap on ${unit}` : `${countText(value)} ${unit}`);

/** Three limit fields: blank takes the default shown, "No cap" removes the cap. */
function limitFields(overrides = {}, inherited = {}) {
  const rows = LIMIT_KEYS.map(([key, unit]) => {
    const stated = Object.hasOwn(overrides, key);
    const input = el('input', { type: 'number', min: '1', step: '1', inputmode: 'numeric', 'aria-label': `Limit: ${unit}`,
      placeholder: inherited[key] === null || inherited[key] === undefined ? 'No cap' : `${inherited[key]} (default)`,
      ...(stated && overrides[key] !== null ? { value: String(overrides[key]) } : {}) });
    const none = el('input', { type: 'checkbox', ...(stated && overrides[key] === null ? { checked: 'checked' } : {}) });
    const sync = () => { input.disabled = none.checked; };
    none.addEventListener('change', sync); sync();
    return { key, el: el('div', { class: 'limit-field' }, field(sentenceCase(unit), input), el('label', { class: 'chk' }, none, el('span', {}, 'No cap'))), value: () => {
      if (none.checked) return null;
      const raw = input.value.trim();
      if (!raw) return undefined;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`${sentenceCase(unit)}: a whole number from 1, or tick No cap.`);
      return n;
    } };
  });
  return {
    el: el('div', { class: 'grant-fields limit-fields' }, ...rows.map((r) => r.el)),
    value: () => Object.fromEntries(rows.flatMap((r) => { const v = r.value(); return v === undefined ? [] : [[r.key, v]]; })),
  };
}
const sentenceCase = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** The Tokens card: a programme's agent tokens, or one company's. */
async function programmeTokens(p, host, { company = null, companies = [] } = {}) {
  let data;
  const query = company ? `?company=${encodeURIComponent(company.id)}` : '';
  try { data = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/tokens${query}`); }
  catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const reload = () => programmeTokens(p, host, { company, companies });
  const base = `/api/v1/programmes/${encodeURIComponent(p.id)}/tokens`;
  const caps = data.caps ?? { scopes: [], defaultScopes: [], ttlDays: { default: 90, min: 1, max: 365 } };
  const companyName = (id) => (company && company.id === id ? company.name : companies.find((c) => c.id === id)?.name ?? id);
  const scopeLabel = (id) => caps.scopes.find((s) => s.id === id)?.label ?? id;
  const day = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
  const panel = el('div', { class: 'stack token-panel' });
  const err = errSpan();
  const defaults = p.tokenLimitDefaults;

  const row = (t) => {
    const u = t.usage ?? {};
    const lim = t.limits ?? {};
    const src = t.limitSources ?? {};
    const status = t.revokedAt ? el('span', { class: 'status revoked' }, `Revoked ${day(t.revokedAt)}`)
      : t.expired ? el('span', { class: 'status revoked' }, 'Expired')
        : t.expiring ? el('span', { class: 'status expired' }, 'Expiring soon') : el('span', { class: 'status live' }, 'Live');
    const turned = (u.week?.rateLimited ?? 0) + (u.week?.budgetRefused ?? 0);
    const changeLimits = !t.revokedAt && !t.expired ? el('button', { onclick: () => {
      const inherited = {};
      for (const [key] of LIMIT_KEYS) inherited[key] = src[key] === 'token' ? defaults?.limits?.[key] : lim[key];
      const fields = limitFields(t.limitOverrides ?? {}, inherited);
      const pErr = errSpan();
      panel.replaceChildren(el('div', { class: 'card stack token-limits-editor' },
        el('h3', { class: 'flush' }, `Limits for ${t.label}`),
        el('p', { class: 'sub flush' }, 'Leave a field blank to take the programme’s figure. A limit set here applies to this token only.'),
        fields.el,
        el('p', { class: 'programme-actions' },
          el('button', { class: 'primary', onclick: async () => {
            pErr.textContent = '';
            try { await api(`${base}/${encodeURIComponent(t.id)}`, { method: 'PUT', body: { limits: fields.value() } }); toast(`Saved the limits for ${t.label}`); reload(); }
            catch (ex) { pErr.textContent = ex.message; }
          } }, 'Save'),
          el('button', { onclick: () => panel.replaceChildren() }, 'Cancel')),
        pErr));
    } }, 'Change limits') : null;
    const revoke = !t.revokedAt ? armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
      err.textContent = '';
      try { await api(`${base}/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); toast(`Revoked ${t.label}`); reload(); }
      catch (ex) { err.textContent = ex.message; disarm(); }
    }) : null;
    // One block per cell, so a narrow screen stacks its lines instead of setting them side by side.
    const cell = (...lines) => el('td', {}, el('div', { class: 'cell-lines' }, ...lines.filter(Boolean)));
    return el('tr', {},
      cell(el('strong', {}, t.label), el('div', { class: 'muted' }, [t.company ? companyName(t.company) : `Anyone in ${p.name}`, ...(t.scopes ?? []).map(scopeLabel)].join(' · ')), el('div', {}, status)),
      cell(...LIMIT_KEYS.map(([key, unit]) => el('div', {}, limitText(lim[key], unit), el('span', { class: 'muted' }, ` · ${LIMIT_SOURCE[src[key]] ?? src[key] ?? ''}`)))),
      cell(
        el('div', {}, `${countText(u.today?.calls)} calls, busiest minute ${countText(u.today?.busiestMinute)}`),
        el('div', {}, lim.rendersPerDay ? `${countText(u.today?.renders)} of ${countText(lim.rendersPerDay)} renders` : `${countText(u.today?.renders)} renders`),
        el('div', { class: 'muted' }, `${countText(u.month?.renders)} renders this month`)),
      cell(el('div', {}, turned ? `${countText(turned)} this week` : 'None this week'),
        turned ? el('div', { class: 'muted' }, `${countText(u.week?.rateLimited)} over the call limit, ${countText(u.week?.budgetRefused)} over a render budget`) : null,
        u.lastRefusal ? el('div', { class: 'muted' }, `Last ${day(u.lastRefusal.at)}, ${u.lastRefusal.code}`) : null),
      cell(el('div', {}, t.expiresAt ? day(t.expiresAt) : 'Never'), el('div', { class: 'muted' }, t.lastUsedAt ? `Used ${day(t.lastUsedAt)}` : 'Not used yet')),
      el('td', {}, el('div', { class: 'programme-actions' }, ...[changeLimits, revoke].filter(Boolean))));
  };

  // Mint: a label, the company, scopes within the caps, the tools, a lifetime and limits.
  const label = el('input', { placeholder: 'Rita’s agent', maxlength: '80', 'aria-label': 'Label' });
  const companySel = company ? null : el('select', { 'aria-label': 'Company' }, el('option', { value: '' }, `Anyone in ${p.name}`),
    ...companies.filter((c) => !c.endedAt).map((c) => el('option', { value: c.id }, c.name)));
  const scopeBoxes = caps.scopes.map((s) => ({ id: s.id, box: el('input', { type: 'checkbox', ...(caps.defaultScopes.includes(s.id) ? { checked: 'checked' } : {}) }), s }));
  const ttl = el('input', { type: 'number', min: String(caps.ttlDays.min), max: String(caps.ttlDays.max), step: '1', value: String(caps.ttlDays.default), 'aria-label': 'Days until it expires' });
  const mintLimits = limitFields({}, defaults?.limits ?? {});
  const mintErr = errSpan();
  const mint = el('button', { class: 'primary', onclick: async () => {
    mintErr.textContent = '';
    if (!label.value.trim()) { mintErr.textContent = 'Name the agent or automation.'; label.focus(); return; }
    let limits;
    try { limits = mintLimits.value(); } catch (ex) { mintErr.textContent = ex.message; return; }
    try {
      const made = await api(base, { method: 'POST', body: {
        label: label.value.trim(), ...(company ? { company: company.id } : companySel.value ? { company: companySel.value } : {}),
        scopes: scopeBoxes.filter((b) => b.box.checked).map((b) => b.id), ttlDays: Number(ttl.value), ...(Object.keys(limits).length ? { limits } : {}),
      } });
      // The one time the secret exists outside the agent: shown once, with Copy.
      const secret = el('code', { class: 'token-secret' }, made.token);
      panel.replaceChildren(el('div', { class: 'card stack token-secret-sheet', role: 'dialog', 'aria-label': 'The new token’s secret' },
        el('h3', { class: 'flush' }, `${made.label}: copy the secret now`),
        el('p', { class: 'flush' }, 'This is the only time it is shown. Give it to the partner to put in their agent’s settings. Lolly Work keeps only a hash of it.'),
        el('p', { class: 'token-secret-line' }, secret, ' ', copyButton(() => made.token, 'Copy')),
        el('p', { class: 'sub flush' }, `It expires on ${day(made.expiresAt)}. Its limits: ${LIMIT_KEYS.map(([key, unit]) => limitText(made.limits?.[key], unit)).join(', ')}.`),
        el('p', {}, el('button', { class: 'primary', onclick: () => { panel.replaceChildren(); reload(); } }, 'I have copied it'))));
      label.value = '';
    } catch (ex) { mintErr.textContent = ex.message; }
  } }, 'Mint token');
  const mintForm = el('div', { class: 'stack token-mint' },
    el('h3', {}, 'Mint a token for an agent'),
    el('div', { class: 'grant-fields' }, field('Label', label), companySel ? field('Company', companySel) : null,
      field(`Days until it expires (${caps.ttlDays.min} to ${caps.ttlDays.max})`, ttl)),
    el('div', { class: 'stack' }, el('span', { class: 'field-label' }, 'What it may do'),
      el('div', { class: 'chk-list' }, ...scopeBoxes.map((b) => el('label', { class: 'chk' }, b.box, el('span', {}, b.s.label), el('span', { class: 'muted' }, ` ${b.s.description}`))))),
    el('div', { class: 'stack' }, el('span', { class: 'field-label' }, 'Limits'), mintLimits.el),
    el('p', {}, mint), mintErr);

  // The programme's own figures, which every token here starts from.
  const defaultsLine = defaults ? el('p', { class: 'flush token-defaults' }, 'Every token here starts with ',
    LIMIT_KEYS.map(([key, unit]) => `${limitText(defaults.limits[key], unit).toLowerCase()} (${defaults.sources[key] === 'programme' ? 'set for this programme' : 'the instance default'})`).join(', '), '.') : null;
  const changeDefaults = defaults && !company ? el('button', { onclick: () => {
    const fields = limitFields(Object.fromEntries(LIMIT_KEYS.filter(([key]) => defaults.sources[key] === 'programme').map(([key]) => [key, defaults.limits[key]])), {});
    const dErr = errSpan();
    panel.replaceChildren(el('div', { class: 'card stack' },
      el('h3', { class: 'flush' }, `Limits for every token in ${p.name}`),
      el('p', { class: 'sub flush' }, 'Leave a field blank to take the instance default. A token with its own figure keeps it.'),
      fields.el,
      el('p', { class: 'programme-actions' },
        el('button', { class: 'primary', onclick: async () => {
          dErr.textContent = '';
          let tokenLimits;
          try { tokenLimits = fields.value(); } catch (ex) { dErr.textContent = ex.message; return; }
          try {
            await api(`/api/v1/programmes/${encodeURIComponent(p.id)}`, { method: 'PUT', body: { name: p.name, ...(p.description ? { description: p.description } : {}), tokenLimits: Object.keys(tokenLimits).length ? tokenLimits : null } });
            toast(`Saved the limits for ${p.name}`); route();
          } catch (ex) { dErr.textContent = ex.message; }
        } }, 'Save'),
        el('button', { onclick: () => panel.replaceChildren() }, 'Cancel')),
      dErr));
  } }, 'Change the programme’s limits') : null;

  const tokens = data.tokens ?? [];
  const mintComposer = el('details', { class: 'compose-section', open: tokens.length ? null : 'true' },
    el('summary', {}, el('span', { class: 'section-h' }, 'New agent key')),
    mintForm);
  host.replaceChildren(el('div', { class: 'card stack tokens-card' },
    headingWithTip('h2', company ? `Agent tokens for ${company.name}` : 'Agent tokens',
      `A token lets a partner’s agent use what ${company ? company.name : p.name} gets, over the API and MCP, within the limits below. Partners see their own limits; where a figure comes from is shown only here.`),
    ...[defaultsLine, changeDefaults ? el('p', { class: 'programme-actions' }, changeDefaults) : null].filter(Boolean),
    tokens.length
      ? dataTable(['Token', 'Limits', 'Today', 'Turned away', 'Expires', ''], tokens.map(row), { filter: tokens.length > 8 })
      : el('p', { class: 'muted' }, 'No tokens yet.'),
    err, panel, mintComposer));
}

/** The Usage card: what this programme's tokens did, per token, company and programme, with a CSV of the same cells. */
async function programmeUsage(p, host, by = 'week') {
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - (by === 'week' ? 27 : 6) * 86_400_000).toISOString().slice(0, 10);
  const url = `/api/v1/programmes/${encodeURIComponent(p.id)}/usage?from=${from}&to=${to}&by=${by}`;
  let data;
  try { data = await api(url); } catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const turnedAway = (c) => Object.values(c.refusals ?? {}).reduce((n, v) => n + v, 0);
  const cells = (c) => [numCell(c.calls), numCell(c.renders), numCell(c.batches?.count ?? 0, `${countText(c.batches?.count)} (${countText(c.batches?.rows)} rows)`),
    numCell((c.deliveries ?? []).reduce((n, d) => n + d.count, 0)),
    el('td', {}, `${countText(c.approvals?.open)} open, ${countText(c.approvals?.approved)} approved, ${countText(c.approvals?.rejected)} rejected`),
    numCell(turnedAway(c))];
  const rows = [
    ...(data.tokens ?? []).map((t) => el('tr', {}, el('td', {}, t.label, el('div', { class: 'muted' }, t.company ? (data.companies ?? []).find((c) => c.id === t.company)?.name ?? t.company : `Anyone in ${p.name}`)), ...cells(t.totals))),
    ...(data.companies ?? []).map((c) => el('tr', { class: 'usage-total' }, el('td', {}, el('strong', {}, `All of ${c.name}`)), ...cells(c.totals))),
    el('tr', { class: 'usage-total' }, el('td', {}, el('strong', {}, `All of ${p.name}`)), ...cells(data.totals ?? {})),
  ];
  const byTool = new Map();
  for (const t of data.tokens ?? []) for (const r of t.totals.rendersByTool ?? []) {
    const key = `${r.toolId} ${r.format}`;
    const cur = byTool.get(key) ?? { toolId: r.toolId, format: r.format, succeeded: 0, failed: 0, cancelled: 0 };
    cur.succeeded += r.succeeded ?? 0; cur.failed += r.failed ?? 0; cur.cancelled += r.cancelled ?? 0;
    byTool.set(key, cur);
  }
  const refusals = Object.entries(data.totals?.refusals ?? {}).filter(([, n]) => n);
  const toggle = el('button', { onclick: () => programmeUsage(p, host, by === 'week' ? 'day' : 'week') }, by === 'week' ? 'Last 7 days, by day' : 'Last 4 weeks, by week');
  host.replaceChildren(el('div', { class: 'card stack usage-card' },
    headingWithTip('h2', 'What agents did',
      'Counts only: no input values, prompts, titles or file names, and nothing an agent says about itself.'),
    el('p', { class: 'sub flush' }, `${by === 'week' ? 'The last 4 weeks' : 'The last 7 days'}, from ${from} to ${to} (UTC).`),
    el('p', { class: 'programme-actions' }, toggle, el('a', { class: 'btn', href: `${url}&format=csv`, download: '' }, 'Download CSV')),
    (data.tokens ?? []).length ? dataTable(['Token', { label: 'Calls', num: true }, { label: 'Renders', num: true }, 'Batches', { label: 'Deliveries', num: true }, 'Approvals', { label: 'Turned away', num: true }], rows, { filter: false })
      : el('p', { class: 'muted' }, 'No agent tokens in this programme yet.'),
    byTool.size ? el('div', { class: 'stack' }, el('h3', { class: 'flush' }, 'Renders by tool'),
      dataTable(['Tool', 'Format', { label: 'Succeeded', num: true }, { label: 'Failed', num: true }, { label: 'Cancelled', num: true }],
        [...byTool.values()].map((r) => el('tr', {}, el('td', {}, r.toolId), el('td', {}, r.format.toUpperCase()), numCell(r.succeeded), numCell(r.failed), numCell(r.cancelled))), { filter: false })) : null,
    refusals.length ? el('p', { class: 'flush' }, 'Turned away, by reason: ', refusals.map(([code, n]) => `${code} ${countText(n)}`).join(', '), '.') : null));
}

// ── ending a partnership (plans/82 M5) ──────────────────────────────────────
// A whole day in UTC: an end date ends at 23:59:59 UTC, so it reads back as the
// same day wherever the admin is.
const utcDay = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const PROJECT_CHOICES = (p) => [
  ...(p.team ? [['team-readonly', `Move their projects to ${p.team}, read-only (the team that owns this programme)`]] : []),
  ['me-readonly', 'Move their projects to me, read-only'],
  ['me', 'Move their projects to me, editable'],
  ['keep', 'Leave their projects where they are'],
];
const projectsWord = { 'team-readonly': 'moved to the owning team, read-only', 'me-readonly': 'moved to whoever ended it, read-only', me: 'moved to whoever ended it, editable', keep: 'left where they are' };

/** What ending it does, one table per kind. Kinds with nothing in them are named in one line. */
function exitDryRunTables(dry, p, companies = []) {
  const companyName = (id) => companies.find((c) => c.id === id)?.name ?? id;
  const out = [];
  const empty = [];
  const table = (title, count, cols, rows) => {
    if (!count) { empty.push(title.toLowerCase()); return; }
    out.push(el('div', { class: 'stack exit-kind' }, el('h4', { class: 'flush' }, `${title} (${count})`), dataTable(cols, rows, { filter: false })));
  };
  const person = (a) => el('td', {}, a.name || a.email, a.name && a.name !== a.email ? el('div', { class: 'muted' }, a.email) : null);
  const people = [
    ...dry.accounts.map((a) => el('tr', {}, person(a), el('td', {}, 'Access ends'))),
    ...(dry.stays ?? []).map((a) => el('tr', {}, person(a), el('td', {}, 'Stays', el('div', { class: 'muted' }, `Still in ${a.stays.map((x) => x.name ?? x).join(', ')}`)))),
    ...(dry.cannotEnd ?? []).map((a) => el('tr', {}, person(a), el('td', {}, el('span', { class: 'status revoked' }, 'Cannot be ended'), a.reason ? el('div', { class: 'muted' }, a.reason) : null))),
    ...(dry.skipped ?? []).map((sk) => el('tr', {}, el('td', {}, sk.email), el('td', {}, 'Left alone', el('div', { class: 'muted' }, sk.reason)))),
  ];
  table('People', people.length, ['Person', 'What happens'], people);
  const projects = dry.accounts.flatMap((a) => a.projects.map((x) => el('tr', {}, el('td', {}, x.name), el('td', {}, a.name || a.email))));
  table('Projects', projects.length, ['Project', 'Owner now'], projects);
  if (projects.length) out.push(el('p', { class: 'sub flush' }, `Their projects are ${projectsWord[dry.projects] ?? dry.projects}.`));
  const links = dry.accounts.filter((a) => a.links).map((a) => el('tr', {}, person(a), numCell(a.links)));
  table('Share links', links.length, ['Person', { label: 'Links', num: true }], links);
  table('Agent tokens', (dry.tokens ?? []).length, ['Token'], (dry.tokens ?? []).map((t) => el('tr', {}, el('td', {}, t.label))));
  table('Templates to retire', (dry.templates ?? []).length, ['Template', 'What happens'], (dry.templates ?? []).map((t) => el('tr', {}, el('td', {}, t.name),
    el('td', {}, t.action === 'narrow' ? `Stays published to ${(t.keeps ?? []).join(', ')} only` : 'Retired: new starts stop, saved copies keep working'))));
  table('Folders', (dry.folders ?? []).length, ['Folder', 'For'], (dry.folders ?? []).map((f) => el('tr', {}, el('td', {}, f.path || 'All of it', el('div', { class: 'muted' }, f.provider)),
    el('td', {}, f.company ? `Everyone at ${companyName(f.company)}` : `Everyone in ${p.name}`))));
  table('Domain rules', (dry.domainRules ?? []).length, ['Domain', 'Joins'], (dry.domainRules ?? []).map((r) => el('tr', {}, el('td', {}, r.domain),
    el('td', {}, `${r.programme?.name ?? p.name}${r.company ? `, ${r.company.name}` : ''}`))));
  table('Licence choices to withdraw', (dry.rightsChoices ?? []).length, ['Asset', 'Shared with'], (dry.rightsChoices ?? []).map((c) => el('tr', {}, el('td', {}, c.assetId, c.licence ? el('div', { class: 'muted' }, c.licence) : null), el('td', {}, c.group))));
  table('Open invitations', (dry.pendingInvitations ?? []).length, ['Email'], (dry.pendingInvitations ?? []).map((i) => el('tr', {}, el('td', {}, i.email))));
  if (empty.length) out.push(el('p', { class: 'muted flush' }, `Nothing to end among ${empty.join(', ')}.`));
  return out;
}

/** The End card: whose access ends, when, a notice before the end, their projects. */
function endPartnershipCard(p, { companies = [], domains = [], company = null, reload }) {
  const projectsSel = el('select', { 'aria-label': 'Their projects' }, ...PROJECT_CHOICES(p).map(([value, label]) => el('option', { value }, label)));
  const noTeam = p.team ? null : el('p', { class: 'sub flush' }, 'This programme has no owning team, so their projects move to you. Set an owning team on the programme to send them to that team instead.');
  const whoSel = company
    ? el('select', { 'aria-label': 'Whose access ends', disabled: 'disabled' }, el('option', { value: `company:${company.id}` }, `Everyone at ${company.name}`))
    : el('select', { 'aria-label': 'Whose access ends' },
      el('option', { value: '' }, `Everyone in ${p.name}`),
      ...companies.filter((c) => !c.endedAt).map((c) => el('option', { value: `company:${c.id}` }, `Everyone at ${c.name}`)),
      ...domains.map((d) => el('option', { value: `domain:${d.domain}` }, `Everyone with an address at ${d.domain}`)));
  const who = () => {
    const [kind, id] = whoSel.value.split(/:(.*)/);
    return kind === 'company' ? { company: id } : kind === 'domain' ? { domain: id } : { programme: p.id };
  };
  // When: now, or at the end of a chosen day in UTC. A date ends a programme or a company, never a domain.
  const nowRadio = el('input', { type: 'radio', name: `exit-when-${p.id}-${company?.id ?? ''}`, value: 'now', checked: 'checked' });
  const dateRadio = el('input', { type: 'radio', name: `exit-when-${p.id}-${company?.id ?? ''}`, value: 'date' });
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const dateIn = el('input', { type: 'date', min: tomorrow, 'aria-label': 'End date', disabled: 'disabled' });
  const noticeBox = el('input', { type: 'checkbox', checked: 'checked', disabled: 'disabled' });
  const noticeLine = el('span', { class: 'muted' });
  const out = el('div', { class: 'stack' });
  const err = errSpan();
  const dated = () => dateRadio.checked;
  const sync = () => {
    const byDomain = who().domain !== undefined;
    dateRadio.disabled = byDomain;
    if (byDomain && dated()) nowRadio.checked = true;
    dateIn.disabled = !dated();
    noticeBox.disabled = !dated();
    noticeLine.textContent = byDomain ? 'A date ends a programme or a company; access through a domain ends now.' : '';
    out.replaceChildren();
  };
  for (const c of [nowRadio, dateRadio, whoSel, projectsSel, dateIn, noticeBox]) c.addEventListener('change', sync);
  const body = (extra = {}) => ({ ...who(), projects: projectsSel.value,
    ...(dated() && dateIn.value ? { at: dateIn.value, notice: noticeBox.checked } : {}), ...extra });
  const preview = async () => {
    err.textContent = ''; out.replaceChildren();
    if (dated() && !dateIn.value) { err.textContent = 'Choose the day it ends.'; dateIn.focus(); return; }
    try {
      const dry = await api('/api/v1/programmes/exit', { method: 'POST', body: body() });
      if (dry.alreadyEnded) { out.replaceChildren(el('p', {}, `This ended on ${utcDay(dry.alreadyEnded.at)}. Reopen it from the ended notice above.`)); return; }
      const ending = dry.accounts.length || dry.pendingInvitations.length || dry.domainRules?.length || dry.tokens?.length || dry.templates?.length || dry.folders?.length || dry.rightsChoices?.length;
      const label = dry.endsAt ? `Schedule the end for ${utcDay(dry.endsAt)}` : dry.accounts.length ? `End access for ${plural(dry.accounts.length, 'person', 'people')} now` : 'End it now';
      const go = armConfirmButton({ class: 'danger' }, label, dry.endsAt ? 'Really schedule it?' : 'Really end it now?', async (disarm) => {
        try {
          const done = await api('/api/v1/programmes/exit', { method: 'POST', body: body({ apply: true }) });
          toast(done.scheduled ? `Ends on ${utcDay(done.endsAt)}` : `Ended access for ${plural(done.accounts.length, 'person', 'people')}`);
          reload();
        } catch (ex) { err.textContent = ex.message; disarm(); }
      });
      const limits = dry.limits ?? {};
      out.replaceChildren(...[
        el('p', {}, dry.endsAt ? `On ${utcDay(dry.endsAt)}, at the end of the day in UTC, as things then stand:` : 'Now:'),
        ...exitDryRunTables(dry, p, company ? [company] : companies),
        el('p', { class: 'sub flush' }, 'Accounts are disabled and signed out everywhere; their links, agent tokens and open invitations stop working. Everything is recorded in Audit, and a receipt keeps what ended so you can reopen it for '
          + `${limits.reopenDays ?? 30} days.`),
        dry.endsAt ? el('p', { class: 'sub flush' }, noticeBox.checked
          ? `They are told ${(limits.noticeDaysBefore ?? [14, 1]).map((d) => plural(d, 'day')).join(' and ')} before the end, in their inbox${limits.email ? ' and by email' : ''}.`
          : 'Nobody is told before the end.') : null,
        ending ? el('p', {}, go) : el('p', { class: 'muted' }, 'Nothing to end.')].filter(Boolean));
    } catch (ex) { err.textContent = ex.message; }
  };
  const whenField = el('div', { class: 'stack exit-when' },
    el('span', { class: 'field-label' }, 'When'),
    el('label', { class: 'chk' }, nowRadio, el('span', {}, 'Now')),
    el('label', { class: 'chk' }, dateRadio, el('span', {}, 'At the end of a day'), ' ', dateIn),
    el('label', { class: 'chk' }, noticeBox, el('span', {}, 'Tell them before the end')),
    noticeLine);
  return el('div', { class: 'card stack' },
    headingWithTip('h2', company ? `End the partnership with ${company.name}` : 'End this partnership',
      'See who has access and what they own, then end it now or on a date.'),
    field('Whose access ends', whoSel), whenField, field('Their projects', projectsSel), noTeam,
    el('p', {}, el('button', { onclick: preview }, 'See what ending it does')), err, out);
}

/** The receipt of one end, as counts. */
function exitReceipt(e) {
  const c = e.counts;
  if (!c) return null;
  const rows = [
    ['Access ended', c.ended], ['Stayed, through another programme', c.stays], ['Could not be ended', c.notEnded], ['Projects moved', c.projects],
    ['Open invitations revoked', c.invitations], ['Agent tokens revoked', c.tokens], ['Templates retired', c.templates], ['Folders ended', c.folders],
    ['Domain rules withdrawn', c.domainRules], ['Licence choices withdrawn', c.rightsChoices],
  ].filter(([, n]) => n);
  return el('div', { class: 'stack' }, el('h3', { class: 'flush' }, 'Receipt'),
    rows.length ? dataTable(['What', { label: 'Count', num: true }], rows.map(([what, n]) => el('tr', {}, el('td', {}, what), numCell(n))), { filter: false }) : el('p', { class: 'muted flush' }, 'Nothing was ended.'),
    el('p', { class: 'sub flush' }, `Receipt ${e.id}${e.via === 'scheduled' ? ', run on its scheduled day' : ''}.`));
}

/**
 * A scheduled end with Change and Cancel, and an ended programme or company with
 * Reopen while it is offered and the receipt below. `company` limits it to one
 * company's ends; without it, the programme's own.
 */
async function partnershipState(p, host, { company = null, reload } = {}) {
  let data;
  try { data = await api(`/api/v1/programmes/${encodeURIComponent(p.id)}/exits`); }
  catch (e) { host.replaceChildren(el('p', { class: 'form-err' }, e.message)); return; }
  const mine = (data.exits ?? []).filter((e) => (company ? e.company === company.id : !e.company && e.selection?.programme === p.id));
  const target = company ?? p;
  const blocks = [];
  for (const e of mine.filter((x) => x.state === 'scheduled')) {
    const err = errSpan();
    const dateIn = el('input', { type: 'date', value: (e.endsAt ?? '').slice(0, 10), min: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), 'aria-label': 'New end date' });
    const noticeBox = el('input', { type: 'checkbox', ...(e.notice !== false ? { checked: 'checked' } : {}) });
    const change = el('div', { class: 'stack', hidden: 'hidden' },
      el('div', { class: 'grant-fields' }, field('New end date', dateIn)),
      el('label', { class: 'chk' }, noticeBox, el('span', {}, 'Tell them before the end')),
      el('p', { class: 'programme-actions' }, el('button', { class: 'primary', onclick: async (ev) => {
        err.textContent = ''; ev.currentTarget.disabled = true;
        try { const r = await api(`/api/v1/programmes/exits/${encodeURIComponent(e.id)}`, { method: 'PUT', body: { at: dateIn.value, notice: noticeBox.checked } }); toast(`Ends on ${utcDay(r.endsAt)}`); reload(); }
        catch (ex) { err.textContent = ex.message; ev.currentTarget.disabled = false; }
      } }, 'Save the new date')));
    const cancel = armConfirmButton({}, 'Cancel the end', 'Really cancel it?', async (disarm) => {
      err.textContent = '';
      try { await api(`/api/v1/programmes/exits/${encodeURIComponent(e.id)}`, { method: 'DELETE' }); toast('The end is called off'); reload(); }
      catch (ex) { err.textContent = ex.message; disarm(); }
    });
    blocks.push(el('div', { class: 'card stack exit-state', 'data-exit-state': 'scheduled' },
      el('h2', { class: 'flush' }, el('span', { class: 'status expired' }, 'Scheduled'), ` ${target.name} ends on ${utcDay(e.endsAt)}`),
      el('p', { class: 'sub flush' }, `Set by ${e.createdBy?.name ?? 'an admin'}. Access ends at the end of that day in UTC. ${e.notice !== false ? 'They are told 14 days and 1 day before.' : 'Nobody is told before.'} Their projects are ${projectsWord[e.projects] ?? e.projects ?? 'moved as chosen'}.`),
      el('p', { class: 'programme-actions' }, el('button', { onclick: () => { change.hidden = !change.hidden; } }, 'Change'), cancel),
      change, err));
  }
  if (target.endedAt) {
    const e = mine.find((x) => x.id === target.endedExit) ?? mine.find((x) => x.state === 'done');
    const err = errSpan();
    const review = el('div', { class: 'stack' });
    const giveBack = el('input', { type: 'checkbox', checked: 'checked' });
    const reopen = e?.reopen?.offered ? el('button', { class: 'primary', onclick: async () => {
      err.textContent = ''; review.replaceChildren();
      try {
        const dry = await api(`/api/v1/programmes/exits/${encodeURIComponent(e.id)}/reopen`, { method: 'POST', body: { projects: giveBack.checked } });
        const back = (dry.accounts ?? []).filter((a) => a.result === 'enabled' || a.result === 'rejoined').length;
        const projectsBack = (dry.projects ?? []).filter((x) => x.result === 'returned').length;
        const templatesBack = (dry.templates ?? []).filter((x) => x.result !== 'kept').length;
        const foldersBack = (dry.folders ?? []).filter((x) => x.result === 'restored').length;
        const comesBack = [templatesBack ? plural(templatesBack, 'template') : null, foldersBack ? plural(foldersBack, 'folder') : null].filter(Boolean);
        const go = armConfirmButton({ class: 'primary' }, `Reopen ${target.name}`, 'Really reopen it?', async (disarm) => {
          try { await api(`/api/v1/programmes/exits/${encodeURIComponent(e.id)}/reopen`, { method: 'POST', body: { projects: giveBack.checked, apply: true } }); toast(`Reopened ${target.name}`); reload(); }
          catch (ex) { err.textContent = ex.message; disarm(); }
        });
        const people = (dry.accounts ?? []).map((a) => el('tr', {}, el('td', {}, a.email), el('td', {},
          a.result === 'enabled' || a.result === 'rejoined' ? 'Signs in again' : a.result === 'gone' ? 'Account erased since' : 'Stays disabled', a.reason ? el('div', { class: 'muted' }, a.reason) : null)));
        const st = dry.stayEnded ?? { tokens: 0, links: 0, rightsChoices: [] };
        review.replaceChildren(...[
          el('p', {}, [
            `${plural(back, 'person', 'people')} ${back === 1 ? 'signs' : 'sign'} in again.`,
            projectsBack ? `${plural(projectsBack, 'project')} ${projectsBack === 1 ? 'goes' : 'go'} back to ${projectsBack === 1 ? 'its owner' : 'their owners'}.` : null,
            comesBack.length ? `${comesBack.join(' and ')} ${templatesBack + foldersBack === 1 ? 'comes' : 'come'} back.` : null,
          ].filter(Boolean).join(' ')),
          people.length ? dataTable(['Person', 'After reopening'], people, { filter: false }) : null,
          el('p', { class: 'sub flush' }, `Staying ended: ${plural(st.tokens, 'agent token')}, ${plural(st.links, 'share link')}, ${plural((st.rightsChoices ?? []).length, 'licence choice')} and every session. Make new ones where they are needed.`),
          el('p', {}, go)].filter(Boolean));
      } catch (ex) { err.textContent = ex.message; }
    } }, 'Reopen') : null;
    blocks.push(el('div', { class: 'card stack exit-state', 'data-exit-state': 'ended' },
      el('h2', { class: 'flush' }, el('span', { class: 'status revoked' }, 'Ended'), ` on ${utcDay(target.endedAt)}${e?.createdBy?.name ? ` by ${e.createdBy.name}` : ''}`),
      el('p', { class: 'sub flush' }, `${target.name}’s record, profile and history stay here. Delete removes them.`),
      e?.reopen?.offered ? el('div', { class: 'stack' },
        el('p', { class: 'flush' }, `Reopen puts back what this end took, until ${utcDay(e.reopen.until)}.`),
        el('label', { class: 'chk' }, giveBack, el('span', {}, 'Give their projects back')),
        el('p', { class: 'programme-actions' }, reopen)) : el('p', { class: 'muted flush' }, `Reopen was offered for ${e?.reopen?.days ?? data.reopenDays ?? 30} days after the end. Add the people again by list.`),
      review, err, e ? exitReceipt(e) : null));
  }
  host.replaceChildren(...blocks);
}


// ── contractors (plans/02) ───────────────────────────────────────────────────
// Contractors are NOT accounts — they are expiring, single-tool guest-edit
// links. Mint one (mandatory, server-capped expiry), hand over the URL, and
// revoke live ones on the spot. Minting needs link.create-guest, which admins
// can delegate to a local group via the Grants view.
async function viewContractors(main) {
  const [toolsResp, linksResp] = await Promise.all([
    api('/api/v1/policy/tools').catch(() => ({ tools: [] })),
    api('/api/v1/links?all=1').catch(() => ({ links: [] })),
  ]);
  const tools = toolsResp.tools ?? [];

  const listHost = el('div', { class: 'stack' });
  function guestLinkRow(l) {
    const rowErr = errSpan();
    const copy = copyButton(() => l.url, 'Copy');
    const revoke = l.status === 'live'
      ? armConfirmButton({ class: 'danger' }, 'Revoke', 'Really revoke?', async (disarm) => {
          rowErr.textContent = '';
          revoke.disabled = true;
          try { await api(`/api/v1/links/${l.id}/revoke`, { method: 'POST' }); refreshList(); }
          catch (e) { rowErr.textContent = e.message; revoke.disabled = false; disarm(); }
        })
      : null;
    return el('tr', {},
      el('td', { 'data-sort': l.target.toolId ?? '' }, l.target.toolId ?? '—', l.protected ? el('span', { class: 'chip', style: 'margin-left:8px', title: 'Opening this link needs the password you set' }, 'password') : null),
      el('td', {}, el('span', { class: `status ${l.status}` }, l.status)),
      whenCell(l.expiresAt),
      el('td', { class: 'mono', title: l.id }, l.id),
      el('td', {}, el('div', { class: 'lc-actions' }, copy, revoke), rowErr));
  }
  function renderList(links) {
    listHost.replaceChildren(el('div', { class: 'card' },
      el('h2', {}, 'Guest links'),
      links.length
        ? dataTable(['Tool', 'Status', { label: 'Expires', sort: 'date' }, { label: 'Id', w: '140px', sort: false }, { label: 'Actions', w: '1%', sort: false }], links.map(guestLinkRow), { sortable: true })
        : el('p', { class: 'empty' }, 'No guest links yet. Mint one above to give a contractor time-boxed access to a single tool.')));
  }
  async function refreshList() {
    try {
      const r = await api('/api/v1/links?all=1');
      renderList((r.links ?? []).filter((l) => l.kind === 'guest-edit'));
    } catch { /* keep the current list on a transient error */ }
  }

  // ── mint form ──
  const toolSel = el('select', { 'aria-label': 'Tool' }, ...tools.map((t) => el('option', { value: t.id }, t.name === t.id ? t.name : `${t.name} (${t.id})`)));
  const ttlInput = el('input', { type: 'number', min: '1', step: '1', required: 'true', value: '72', 'aria-label': 'Expires in hours' });
  const pwInput = el('input', { type: 'password', autocomplete: 'off', placeholder: 'optional password' });
  const err = errSpan();
  const result = el('div', { class: 'me-result' });

  const mintBtn = el('button', { class: 'primary', disabled: tools.length ? null : 'true' }, 'Mint guest link');
  const form = el('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    result.replaceChildren();
    const ttlHours = Number(ttlInput.value);
    if (!Number.isFinite(ttlHours) || ttlHours < 1) { err.textContent = 'Enter an expiry of at least 1 hour.'; return; }
    if (!tools.length) { err.textContent = 'No tools are available to scope a guest link.'; return; }
    mintBtn.disabled = true;
    try {
      const r = await api('/api/v1/links', { method: 'POST', body: {
        kind: 'guest-edit', target: { toolId: toolSel.value }, ttlHours,
        ...(pwInput.value ? { password: pwInput.value } : {}),
      } });
      pwInput.value = '';
      // The server caps the ttl — the returned expiry is authoritative, so a
      // request beyond the cap is surfaced honestly rather than as-typed.
      const actualHours = Math.round((new Date(r.expiresAt).getTime() - Date.now()) / 3600000);
      const capped = actualHours < ttlHours - 1;
      const toolLabel = toolSel.selectedOptions?.[0]?.textContent || toolSel.value;
      const firstScreen = r.invitation?.firstScreen || `Guest invitation page, then a blank copy of ${toolLabel}.`;
      const recipientSummary = r.invitation?.recipientSummary || `Recipient opens a blank copy of ${toolLabel}; their changes stay on their device.`;
      const inviteMessage = r.invitation?.message || `Use ${toolLabel} as a guest. No account needed, and your changes stay on your device.\n${r.url}`;
      result.replaceChildren(el('div', { class: 'card mint-out' },
        el('div', { class: 'list-bar' },
          el('span', {}, el('span', { class: 'status live' }, 'guest link ready'),
            capped ? el('span', { class: 'muted' }, ` · capped to the deployment maximum (~${fmt(actualHours)}h)`) : null),
          el('div', { class: 'lc-actions' },
            copyButton(() => r.url, 'Copy link'),
            copyButton(() => inviteMessage, 'Copy message + link'))),
        el('p', { class: 'mono url-line' }, r.url),
        el('div', { class: 'mint-preview' },
          el('p', { class: 'sub flush' }, el('strong', {}, 'First screen: '), firstScreen),
          el('p', { class: 'sub flush' }, el('strong', {}, 'Where changes go: '), recipientSummary)),
        el('p', { class: 'sub flush' }, `Expires ${when(r.expiresAt)} · single tool: ${toolSel.value}`)));
      announce('Guest link minted');
      refreshList();
    } catch (e) { err.textContent = e.message; }
    mintBtn.disabled = false;
  } },
    headingWithTip('h2', 'Mint a guest link',
      'Contractors get a time-boxed, single-tool guest session, with no account. Expiry is required and capped by the deployment, and the new link shows its real expiry. Minting needs the link.create-guest permission, which an administrator can grant to a group from Grants.'),
    el('p', { class: 'sub' }, 'Recipient opens a blank copy of this tool; their changes stay on their device. To request changes to specific fields of an existing design, open that document in Lolly and use Share.'),
    tools.length
      ? el('div', { class: 'formrow' },
          field('Tool', toolSel),
          field('Expires in hours', ttlInput),
          field('Password (optional)', pwInput))
      : el('p', { class: 'empty' }, 'No tools found. Mount a brand pack with tools before minting a guest link.'),
    el('p', {}, mintBtn),
    err,
    result);

  const hdr = await activityHeader('Guest sessions admitted per day.', [
    { key: 'a', label: 'Guest sessions', match: ['guest.admit'] },
  ]);
  const guestLinks = (linksResp.links ?? []).filter((l) => l.kind === 'guest-edit');
  const mintComposer = el('details', { class: 'compose-section', open: guestLinks.length ? null : 'true' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Mint a guest link')),
    form);
  main.replaceChildren(
    headingWithTip('h1', 'Contractors',
      'A guest link gives an outside collaborator one tool for a set time, with no account. Revoking a link ends its live session at once.'),
    listHost,
    mintComposer,
    ...(hdr ? [hdr] : []));
  renderList(guestLinks);
}

// ── projects + sessions (plans/08) ────────────────────────────────────────
/** private → a neutral chip; team → a 'team' chip plus the group list as quiet
 *  secondary text, so chip widths stay uniform down the column. */
function visibilityChip(v) {
  if (v === 'private' || !v) return el('span', { class: 'chip' }, 'private');
  const groups = Array.isArray(v.groups) ? v.groups : [];
  return el('span', { class: 'chip-side' },
    el('span', { class: 'chip' }, 'team'),
    groups.length ? el('span', { class: 'sec', title: groups.join(', ') }, groups.map(groupLabel).join(', ')) : null);
}

/** Render a value cell for a diff — undefined (unset) reads as a muted dash. */
function fmtVal(v) {
  if (v === undefined) return el('span', { class: 'muted' }, 'not set');
  if (v === null) return 'null';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/** Parse a `field=value` per-line block into a set object (values stay strings —
 *  the console edits text inputs; matches the exact-input-id merge rule). */
function parsePairs(text) {
  const set = {};
  for (const line of String(text).split('\n')) {
    const t = line.trim();
    const eq = t.indexOf('=');
    if (eq > 0) set[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return set;
}

// The Projects view renders either the list or a deep-linked project detail
// (`#/projects?project=<id>`), so browser Back from a Lolly session returns
// straight to the project the member opened it from.
async function viewProjects(main, params) {
  const projectId = params?.get?.('project');
  if (projectId) {
    await renderProjectDetail(main, projectId);
    return;
  }
  await renderProjectList(main);
}

async function renderProjectList(main) {
  // The list route hides archived projects unless asked; the console is where
  // an archived project is found again, so it asks for everything.
  const { projects } = await api('/api/v1/projects?archived=1');
  const err = errSpan();
  const form = el('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const name = String(f.get('name') || '').trim();
    if (!name) { err.textContent = 'Name required.'; return; }
    const groupsRaw = String(f.get('groups') || '').trim();
    const visibility = groupsRaw
      ? { groups: groupsRaw.split(',').map((s) => s.trim()).filter(Boolean) }
      : 'private';
    err.textContent = '';
    try {
      await api('/api/v1/projects', { method: 'POST', body: { name, visibility } });
      await renderProjectList(main);
    } catch (ex) { err.textContent = ex.message; }
  } },
    el('div', { class: 'formrow' },
      field('Name', el('input', { name: 'name', required: 'true', maxlength: 200, placeholder: 'Summit 2026' })),
      field('Groups that can see it', el('input', { name: 'groups', placeholder: 'Empty keeps it private' }))),
    el('p', {}, el('button', { class: 'primary' }, 'Create project')),
    err);

  // Ownership transfer (plans/36 §1): the offboarding answer. Users load once,
  // on the first press; RBAC answers per row (owner or project.manage), so the
  // control renders for everyone and a refusal reads honestly.
  let userOptions = null;
  const transferCell = (p) => {
    const err = errSpan();
    const holder = el('div', { class: 'lc-actions' });
    const more = el('details', { class: 'row-more-actions' });
    const btn = el('button', { type: 'button', onclick: async () => {
      more.open = true;
      try {
        userOptions ??= (await api('/api/v1/users')).users;
      } catch (ex) { err.textContent = ex.message; return; }
      const sel = el('select', { 'aria-label': `New owner for ${p.name}` },
        ...userOptions.filter((u) => !u.disabled && u.id !== p.ownerId)
          .map((u) => el('option', { value: u.id }, u.name || u.email)));
      // Ownership transfer matches the other consequential actions in this
      // console: arm, then confirm. Cancel puts the row back the way it was.
      const save = armConfirmButton({ class: 'primary' }, 'Transfer', 'Really transfer?', async (disarm) => {
        err.textContent = '';
        save.disabled = true;
        try {
          await api(`/api/v1/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: { ownerId: sel.value } });
          toast(`${p.name} transferred to ${sel.selectedOptions[0]?.textContent ?? 'the new owner'}`);
          await renderProjectList(main);
        } catch (ex) { err.textContent = ex.message; save.disabled = false; disarm(); }
      });
      const cancel = el('button', { type: 'button', onclick: () => { err.textContent = ''; holder.replaceChildren(btn); } }, 'Cancel');
      holder.replaceChildren(sel, save, cancel);
    } }, 'Transfer');
    holder.append(btn);
    const detailHref = `#/projects?project=${encodeURIComponent(p.id)}`;
    more.append(
      el('summary', { class: 'btn btn-sm' }, 'Manage'),
      el('div', { class: 'row-more-panel' },
        el('a', { class: 'btn btn-sm', href: lollyHref(`/#/p?team=${encodeURIComponent(p.id)}`) }, 'Open in Lolly'),
        archiveControl(p, err),
        holder));
    return el('td', {}, el('div', { class: 'lc-actions' },
      el('a', { class: 'btn btn-sm', href: detailHref }, 'Open'),
      more), err);
  };

  // Archive and restore. Every other project list hides an archived project,
  // so this view is where one comes back. The server answers per row (owner or
  // project.manage), like Transfer. Archiving arms first; restoring does not,
  // since it only puts the project back in everyone's list.
  const archiveControl = (p, err) => {
    const patch = async (archived, btn, disarm) => {
      err.textContent = '';
      btn.disabled = true;
      try {
        await api(`/api/v1/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: { archived } });
        toast(archived ? `${p.name} archived` : `${p.name} restored`);
        await renderProjectList(main);
      } catch (ex) { err.textContent = ex.message; btn.disabled = false; disarm?.(); }
    };
    if (p.archivedAt) {
      const restore = el('button', { type: 'button', onclick: () => patch(false, restore) }, 'Restore');
      return restore;
    }
    const archive = armConfirmButton({}, 'Archive', 'Really archive?', (disarm) => patch(true, archive, disarm));
    return archive;
  };

  const rows = projects.map((p) => {
    const detailHref = `#/projects?project=${encodeURIComponent(p.id)}`;
    return el('tr', {},
      el('td', {}, el('a', { class: 'link-btn', href: detailHref }, p.name)),
      el('td', {}, visibilityChip(p.visibility)),
      el('td', { class: 'num' }, p.sessionCount),
      el('td', {}, when(p.updatedAt)),
      el('td', {}, p.archivedAt ? el('span', { class: 'status expired' }, 'archived') : el('span', { class: 'status live' }, 'active')),
      transferCell(p));
  });

  const hdr = await activityHeader('Session edits, conflicts and deletions per day.', [
    { key: 'a', label: 'Edits', match: ['session.create', 'session.update', 'sessions.bulk'] },
    { key: 'b', label: 'Conflicts', match: ['session.conflict'] },
    { key: 'c', label: 'Deletions', match: ['session.delete'] },
  ]);
  // The list leads. The create form folds under the heading's action, as Add
  // grant does on Permissions, and stands open while there is no project.
  const canCreate = canAction('project.create');
  const composer = canCreate
    ? el('details', { class: 'compose-section', hidden: projects.length ? '' : null, open: projects.length ? null : 'true' },
        el('summary', {}, el('span', { class: 'section-h' }, 'New project')), form)
    : null;
  const openComposer = canCreate
    ? el('button', { type: 'button', class: 'primary page-action', onclick: () => {
        composer.hidden = false; composer.open = true; scrollIntoViewMotionSafe(composer); form.elements.name.focus({ preventScroll: true });
      } }, navIcon('projects'), 'New project')
    : null;
  main.replaceChildren(
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'Projects', 'Folders of saved work, shared with groups or kept private.'),
      openComposer),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card stack' },
      projects.length
        ? dataTable(
            ['Project', 'Visibility', { label: 'Sessions', num: true }, 'Updated', 'State', ''],
            rows)
        : el('p', { class: 'empty' }, 'No projects yet.')),
    composer);
}

function sessionEditorLabel(s) {
  if (s.updatedByName) return s.updatedByName;
  const raw = String(s.updatedBy || '');
  if (raw.startsWith('svc_')) return 'Service token';
  return raw || 'Member';
}

async function renderProjectDetail(main, projectId, projectName, projectRole) {
  const res = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/sessions`);
  const sessions = res.sessions ?? [];
  const resolvedName = projectName ?? res.project?.name ?? projectId;
  const resolvedRole = projectRole ?? res.project?.myRole ?? null;
  const readOnly = resolvedRole === 'viewer';
  const toolIds = [...new Set(sessions.map((s) => s.toolId))].sort();

  const sessionsCard = el('div', { class: 'card' },
    el('h2', {}, 'Sessions'),
    sessions.length
      ? dataTable(
          ['Tool', 'Label', { label: 'Rev', num: true }, 'Updated by', 'Updated', { label: '', sort: false }],
          sessions.map((s) => {
            const href = lollySessionHref(s.id);
            const label = s.label || 'Untitled';
            const verb = readOnly ? 'View' : 'Open';
            const hint = readOnly ? `View rev ${s.rev} (read-only)` : `Open current (rev ${s.rev})`;
            return el('tr', {},
              el('td', {}, el('span', { class: 'chip' }, s.toolId)),
              el('td', {}, el('a', { class: 'link-btn', href, title: hint }, label)),
              el('td', { class: 'num' }, s.rev),
              el('td', {}, sessionEditorLabel(s)),
              el('td', {}, when(s.updatedAt)),
              el('td', {}, el('div', { class: 'lc-actions' },
                el('a', { class: `btn${readOnly ? '' : ' primary'} btn-sm`, href, title: hint, 'aria-label': `${verb} ${label} (rev ${s.rev})` }, verb))));
          }))
      : el('p', { class: 'empty' }, 'No sessions in this project yet.'));

  const multiEditDisclosure = el('details', { class: 'card compose-section project-disclosure' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Multi-edit sessions')),
    toolIds.length
      ? multiEditPanel(main, projectId, resolvedName, toolIds)
      : el('p', { class: 'empty' }, 'Add sessions to this project to enable multi-edit.'));

  const transferDisclosure = el('details', { class: 'card compose-section project-disclosure' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Move or inventory project')),
    projectTransferCard(projectId, { el, api, download: (value, filename) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
      const link = el('a', { href: url, download: filename });
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } }));

  const detailHash = `#/projects?project=${encodeURIComponent(projectId)}`;
  main.replaceChildren(
    el('a', { class: 'back-link', href: '#/projects', onclick: (e) => {
      if (location.hash === detailHash) return;
      e.preventDefault(); renderProjectList(main);
    } }, '← Projects'),
    el('div', { class: 'page-heading' },
      el('h1', {}, resolvedName),
      el('a', { class: 'btn page-action', href: lollyHref(`/#/p?team=${encodeURIComponent(projectId)}`) }, 'Open project in Lolly')),
    el('p', { class: 'sub' }, readOnly
      ? 'Read-only access. View opens the latest saved revision in Lolly.'
      : 'Saved sessions in this project. Open resumes the current revision in Lolly.'),
    sessionsCard,
    multiEditDisclosure,
    transferDisclosure);
}

function multiEditPanel(main, projectId, projectName, toolIds) {
  const toolSel = el('select', { name: 'toolId' }, ...toolIds.map((t) => el('option', {}, t)));
  const pairsInput = el('textarea', { rows: 3, placeholder: 'title=Summit 2026\ndate=2026-12-25' });
  const err = errSpan();
  const result = el('div', { class: 'me-result' });

  const preview = el('button', { onclick: async () => {
    err.textContent = '';
    result.replaceChildren();
    const set = parsePairs(pairsInput.value);
    if (!pairsInput.value.trim()) { err.textContent = 'Add at least one line, for example title=Summit 2026.'; return; }
    if (!Object.keys(set).length) { err.textContent = 'No field=value pairs found. Each line needs a field name, an equals sign, then the value.'; return; }
    try {
      const dry = await api('/api/v1/sessions/bulk', { method: 'POST', body: { filter: { projectId, toolId: toolSel.value }, set, dryRun: true } });
      result.replaceChildren(renderDiff(main, projectId, projectName, toolSel.value, set, dry));
    } catch (ex) { err.textContent = ex.message; }
  } }, 'Preview');

  return el('div', { class: 'card stack' },
    headingWithTip('h2', 'Multi-edit',
      'Set inputs across every session of one tool. Preview the change, then apply. Each session keeps a revision.'),
    el('div', { class: 'formrow' },
      field('Tool', toolSel),
      field('Fields to set', pairsInput)),
    el('p', {}, preview),
    err,
    result);
}

/** The toast after a multi-edit apply. Two kinds of skip need different next
 *  steps: a session someone saved since the preview takes the change if you
 *  apply again now, but one a live collaboration room holds (`reason:
 *  'collab-active'`) is skipped again until that room closes. */
function bulkApplyMessage(out) {
  const skipped = out.skipped ?? [];
  if (!skipped.length) return `Applied ${out.applied} session${out.applied === 1 ? '' : 's'}`;
  const live = skipped.filter((s) => s.reason === 'collab-active').length;
  const edited = skipped.length - live;
  const parts = [];
  if (edited) parts.push(`${edited} with concurrent edits (apply again to retry)`);
  if (live) parts.push(`${live} open in a live collaboration room (apply again after ${live === 1 ? 'it closes' : 'they close'})`);
  return `Applied ${out.applied}; skipped ${parts.join(' and ')}`;
}

function renderDiff(main, projectId, projectName, toolId, set, dry) {
  if (!dry.matched) return el('p', { class: 'empty' }, `No “${toolId}” sessions match.`);
  const keys = Object.keys(set);
  const rows = dry.diffs.flatMap((d) => keys.map((k) => el('tr', {},
    el('td', {}, d.label ?? el('span', { class: 'mono' }, d.sessionId)),
    el('td', {}, k),
    el('td', {}, fmtVal(d.before[k])),
    el('td', { class: 'arrow' }, '→'),
    el('td', {}, fmtVal(d.after[k])))));
  const err = errSpan();

  const count = dry.matched;
  const label = () => `Apply to ${count} session${count === 1 ? '' : 's'}`;
  const applyBtn = armConfirmButton({ class: 'primary' }, label, 'Really apply?', async (disarm) => {
    err.textContent = '';
    applyBtn.disabled = true;
    try {
      const out = await api('/api/v1/sessions/bulk', { method: 'POST', body: { filter: { projectId, toolId }, set } });
      // The apply is per-session CAS server-side: a session edited since the
      // preview is skipped, not stomped. Say so, and how to pick it up.
      toast(bulkApplyMessage(out));
      await renderProjectDetail(main, projectId, projectName);
    } catch (ex) { err.textContent = ex.message; applyBtn.disabled = false; disarm(); }
  });

  return el('div', {},
    dataTable(['Session', 'Field', 'Before', { label: '', w: '1.5em' }, 'After'], rows),
    el('p', {}, applyBtn), err);
}

// ── grants (plans/03) ───────────────────────────────────────────────────────
// Fine-grained RBAC under the role defaults: deny-wins, then allow, then role.
// This is how a deny turns marketing into "request approval" members, and how
// policy.edit reaches a brand team without the admin role.

const KNOWN_ACTIONS = [
  'catalog.read', 'catalog.submit', 'catalog.submit.direct', 'catalog.publish', 'catalog.expire',
  'catalog.provider.read', 'catalog.provider.manage', 'catalog.provider.credential',
  'tool.use', 'session.view', 'session.create', 'session.edit', 'session.delete', 'session.share',
  'project.create', 'project.manage', 'project.archive',
  'export.download', 'export.request', 'export.server',
  'link.create', 'link.create-guest', 'link.revoke',
  'approval.act', 'approval.assign', 'message.send',
  'telemetry.view', 'fleet.view', 'audit.export',
  'policy.edit', 'grant.edit', 'user.invite', 'instance.config', 'programme.manage', 'programme.contain',
];

function grantRow(g) {
  const err = errSpan();
  const delBtn = armConfirmButton({ class: 'danger' }, 'Delete', 'Really delete?', async (disarm) => {
    err.textContent = '';
    delBtn.disabled = true;
    try {
      await api('/api/v1/grants', { method: 'DELETE', body: g });
      route();
    } catch (e) { err.textContent = e.message; delBtn.disabled = false; disarm(); }
  });
  return el('tr', {},
    el('td', {}, el('span', { class: 'mono' }, g.principal),
      programmeGroupNames.has(g.principal.replace(/^group:/, '')) ? el('div', { class: 'muted' }, groupLabel(g.principal.replace(/^group:/, ''))) : null),
    el('td', { class: 'mono' }, g.action),
    el('td', {}, el('span', { class: 'mono' }, g.resource),
      g.neverMatches ? el('p', { class: 'form-err flush' }, `Never matches. ${g.neverMatches} Delete it and add a rule that can apply.`) : null),
    el('td', {}, el('span', { class: `status ${g.effect === 'allow' ? 'live' : 'revoked'}` }, g.effect)),
    el('td', {}, delBtn, err));
}

async function viewGrants(main) {
  const { grants } = await api('/api/v1/grants');
  await api('/api/v1/programmes').catch(() => null); // names for programme groups, best-effort
  const sorted = [...grants].sort((a, b) =>
    a.principal.localeCompare(b.principal) || a.action.localeCompare(b.action));

  const kindSel = el('select', {},
    el('option', { value: 'group' }, 'Group'),
    el('option', { value: 'user' }, 'Person'),
    el('option', { value: '*' }, 'Everyone'));
  const nameInput = el('input', { placeholder: 'marketing' });
  const actionInput = el('input', { list: 'grant-actions', placeholder: 'export.download' });
  const datalist = el('datalist', { id: 'grant-actions' }, ...KNOWN_ACTIONS.map((a) => el('option', { value: a })));
  const resourceInput = el('input', { value: '*', placeholder: '* or tool:<id>' });
  const effectSel = el('select', {}, el('option', { value: 'deny' }, 'Deny permission'), el('option', { value: 'allow' }, 'Allow permission'));
  const err = errSpan();
  err.id = `grant-error-${++_fieldSeq}`;
  for (const input of [nameInput, actionInput, resourceInput]) input.setAttribute('aria-describedby', err.id);
  const nameField = field('Group name', nameInput);
  const targetHelp = el('p', { class: 'sub flush' }, 'Use the exact group name.');
  nameField.append(targetHelp);
  const preview = el('div', { class: 'grant-preview' });
  const updatePreview = () => {
    const target = kindSel.value === '*' ? 'everyone' : `${kindSel.value === 'user' ? 'person' : 'group'} ${nameInput.value.trim() || '…'}`;
    preview.replaceChildren(el('span', { class: 'muted' }, 'New rule'),
      el('p', { class: 'flush' }, el('strong', {}, effectSel.value === 'deny' ? 'Deny ' : 'Allow '),
        el('span', { class: 'mono' }, actionInput.value.trim() || 'permission…'), ` for ${target}`, ', on ',
        el('span', { class: 'mono' }, resourceInput.value.trim() || '*'), '.'));
  };
  kindSel.onchange = () => {
    nameInput.disabled = kindSel.value === '*'; nameField.hidden = kindSel.value === '*';
    nameField.querySelector('label').textContent = kindSel.value === 'user' ? 'Account ID' : 'Group name';
    nameInput.placeholder = kindSel.value === 'user' ? 'usr_…' : 'marketing';
    targetHelp.textContent = kindSel.value === 'user' ? 'Copy the account ID from the person’s profile in People.' : 'Use the exact group name.';
    updatePreview();
  };
  for (const control of [nameInput, actionInput, resourceInput, effectSel]) control.addEventListener('input', () => {
    control.removeAttribute('aria-invalid'); err.textContent = ''; updatePreview();
  });
  updatePreview();
  const invalid = (control, message) => { err.textContent = message; control.setAttribute('aria-invalid', 'true'); control.focus(); };
  const addBtn = el('button', { class: 'primary' }, 'Add grant'); // submits the form
  // Real <form> so Enter-to-submit works and form semantics apply (matches the
  // 'Send a message'/'New project' panels).
  const addForm = el('form', { class: 'card stack', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    const principal = kindSel.value === '*' ? '*' : `${kindSel.value}:${nameInput.value.trim()}`;
    if (principal.endsWith(':')) { invalid(nameInput, kindSel.value === 'user' ? 'Enter the account ID.' : 'Enter the group name.'); return; }
    const action = actionInput.value.trim();
    if (!action) { invalid(actionInput, 'Choose a permission or enter a custom one.'); return; }
    // The server refuses a permission it never checks, and a resource that
    // permission is never checked against, and says why (GRANT_NEVER_MATCHES).
    // KNOWN_ACTIONS only feeds the suggestions; brand.switch, token.manage,
    // collab.join and more are enforced but unlisted.
    addBtn.disabled = true;
    try {
      await api('/api/v1/grants', { method: 'POST', body: {
        principal, action, resource: resourceInput.value.trim() || '*', effect: effectSel.value,
      } });
      toast(`${effectSel.value === 'deny' ? 'Denied' : 'Allowed'} ${action} for ${principal}`);
      route();
    } catch (e) { err.textContent = e.message; addBtn.disabled = false; }
  } },
    headingWithTip('h2', 'Add grant', 'Choose who the rule applies to, the permission and its scope. A matching deny takes precedence over an allow.'),
    datalist,
    el('div', { class: 'grant-fields' },
      field('Applies to', kindSel), nameField,
      field('Permission', actionInput), field('Effect', effectSel),
      el('div', { class: 'grant-scope' },
        field('Resource scope', resourceInput,
          '* matches everything. Some permissions narrow further: tool:<id> for using a tool, exporting from it and linking to it, destination:<id> for delivery, project:<id> or session:<id> for sessions and comments, programme:<id> for one partner programme, chain:<id> for approvals.'))),
    preview,
    el('p', {}, addBtn),
    err);

  const impactHost = el('div', { class: 'stack' });
  if (typeof renderPolicyImpactPanel === 'function') {
    renderPolicyImpactPanel(impactHost, {
      el,
      api,
      toast,
      form: addForm,
      getProposal: () => {
        const principal = kindSel.value === '*' ? '*' : `${kindSel.value}:${nameInput.value.trim()}`;
        const action = actionInput.value.trim();
        if (!action || principal.endsWith(':')) return null;
        return {
          kind: 'grant',
          operation: 'create',
          grant: {
            principal,
            action,
            resource: resourceInput.value.trim() || '*',
            effect: effectSel.value,
          },
        };
      },
      onRefresh: () => { route(); },
      onApplied: (applied) => {
        // Keep the rendered rollback button visible until the operator rolls back or refreshes.
        if (applied?.rolledBack || !applied?.rollback?.restorePayload) route();
      },
    });
  }

  const composer = el('details', { class: 'compose-section grant-compose', open: sorted.length ? null : 'true' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Add a grant')), addForm, impactHost);
  const openComposer = el('button', { type: 'button', class: 'primary page-action', onclick: () => {
    composer.open = true; scrollIntoViewMotionSafe(composer); kindSel.focus({ preventScroll: true });
  } }, navIcon('grants'), 'Add grant');

  // grant.create / grant.delete are template-literal actions in grantMutation —
  // easy to miss when grepping the audit vocabulary, but they are audited.
  const hdr = await activityHeader('Grant edits and wider governance changes per day.', [
    { key: 'a', label: 'Grant edits', match: ['grant.'] },
    { key: 'b', label: 'Other governance', match: ['policy.', 'chain.edit', 'config.apply'] },
  ]);
  main.append(
    el('div', { class: 'page-heading' },
      headingWithTip('h1', 'Permissions', [
        'Allow or deny a permission for a group, a person or everyone.',
        'A matching deny always wins, then a matching allow, then the member’s role decides. Deny export.download to a group to route them through approvals; allow policy.edit to your brand group to delegate tool governance. Owner-only actions can only be granted by an owner.',
      ]),
      openComposer),
    ...(hdr ? [hdr] : []),
    el('div', { class: 'card' },
      el('h2', {}, 'Active grants'),
      sorted.length
        ? dataTable(
            ['Principal', { label: 'Action', w: '180px' }, { label: 'Resource', w: '220px' }, 'Effect', { label: 'Actions', w: '1%', sort: false }],
            sorted,
            {
              sortable: true,
              filter: true,
              renderRow: grantRow,
              sortValues: (g) => [g.principal, g.action, g.resource, g.effect, ''],
              searchText: (g) => {
                const grp = g.principal.replace(/^group:/, '');
                const label = programmeGroupNames.has(grp) ? groupLabel(grp) : '';
                return `${g.principal} ${label} ${g.action} ${g.resource} ${g.effect} ${g.neverMatches ?? ''}`.toLowerCase();
              },
            })
        : el('p', { class: 'empty' }, 'No grants yet. Everyone has the permissions their role gives them. Add a grant to allow or deny one permission for a group or a person.')),
    composer,
  );
}

// ── preview-as-group (plans/03) ─────────────────────────────────────────────
// Verify governance before members hit it: enter a group set and see the exact
// org-config a member with those groups would receive — role, permission bits,
// tool visibility, locked presets / restricted choices / hidden inputs, and the
// profile policy. Server-computed through the same assembler the real poll uses,
// so the preview cannot drift from reality.

function accessDetail(access, note) {
  // The overlay's name and the rule's reason, for the admin only: Preview sends
  // them apart from the member's org-config, which never carries them.
  const by = note?.by
    ? el('span', { class: 'muted' }, ` · set by ${note.by}${note.reason ? `: ${note.reason}` : ''}`)
    : note?.reason ? el('span', { class: 'muted' }, ` · ${note.reason}`) : null;
  if (!access) return el('span', {}, el('span', { class: 'muted' }, 'editable'), by);
  if (access.level === 'locked') return el('span', {}, el('span', { class: 'status expired' }, 'locked'), ' → ', el('span', { class: 'mono' }, showValue(access.value)), by);
  if (access.level === 'choice') return el('span', {}, el('span', { class: 'status expired' }, 'choice'), ' → ', el('span', { class: 'mono' }, (access.allow ?? []).map(showValue).join(', ')), by);
  if (access.level === 'hidden') return el('span', {}, el('span', { class: 'status revoked' }, 'hidden'), by);
  return el('span', {}, el('span', { class: 'muted' }, access.level), by);
}

/** Which partner rule decided an input, for the admin (plans/82). Never shown
 *  to a partner: org-config carries no explanation. */
function ruleWhy(why) {
  if (!why) return null;
  const name = (g) => programmeGroupNames.get(g) ?? companyGroupNames.get(g)?.name ?? g;
  const does = { editable: 'leaves the input editable', choice: 'offers a choice', locked: 'locks the input', hidden: 'hides the input' };
  const company = companyGroupNames.get(why.group);
  const decided = why.scope === 'company'
    ? `Decided by the rule for ${name(why.group)}${company ? `, a company in ${company.programme}` : ''}${why.over ? `, which overrides the rule for ${name(why.over)}` : ''}.`
    : `Decided by the rule for ${name(why.group)}.`;
  const others = why.others?.length
    ? ` ${why.others.map((o) => `${name(o.group)} ${does[o.level] ?? o.level}`).join('; ')}, and the stricter rule wins.`
    : '';
  return el('div', { class: 'muted' }, decided + others);
}

function renderPreview(data) {
  const { preview, orgConfig } = data;
  const heading = preview.groups.length ? preview.groups.map(groupLabel).join(', ') : 'a member with no groups';

  const canRows = Object.entries(orgConfig.can).map(([action, ok]) => el('tr', {},
    el('td', { class: 'mono' }, action),
    el('td', {}, el('span', { class: `status ${ok ? 'live' : 'revoked'}` }, ok ? 'allowed' : 'denied'))));

  const govToolIds = Object.keys(orgConfig.tools);
  const toolBlocks = govToolIds.length
    ? govToolIds.map((id) => {
        const t = orgConfig.tools[id];
        const whyFor = preview.why?.[id] ?? {};
        const notesFor = preview.attribution?.[id] ?? {};
        const inputRows = [
          ...(t.inputs ?? []).map((i) => el('tr', {}, el('td', { class: 'mono' }, i.id), el('td', {}, accessDetail(i.access, notesFor[i.id]), ruleWhy(whyFor[i.id])))),
          ...(t.hidden ?? []).filter((h) => !(t.inputs ?? []).some((i) => i.id === h))
            .map((h) => el('tr', {}, el('td', { class: 'mono' }, h), el('td', {}, accessDetail({ level: 'hidden' }, notesFor[h]), ruleWhy(whyFor[h])))),
          // An input a partner rule left editable (a company's exception) has
          // no row on the app's wire, but the admin should see what decided.
          ...Object.keys(whyFor).filter((k) => !(t.inputs ?? []).some((i) => i.id === k) && !(t.hidden ?? []).includes(k))
            .map((k) => el('tr', {}, el('td', { class: 'mono' }, k), el('td', {}, accessDetail(null, notesFor[k]), ruleWhy(whyFor[k])))),
        ];
        // A tool's own export answer, where a grant naming the tool differs from
        // the Permissions table above.
        const exportNotes = Object.entries(t.can ?? {}).map(([action, allowed]) =>
          `${action} ${allowed ? 'allowed' : 'denied'} for this tool`);
        return el('div', { style: 'margin-top:10px' },
          el('div', {}, el('span', { class: 'mono' }, id),
            t.approvalChain ? el('span', { class: 'muted' }, ` · approval: ${t.approvalChain}`) : null,
            exportNotes.length ? el('span', { class: 'muted' }, ` · ${exportNotes.join(', ')}`) : null),
          inputRows.length ? dataTable(['Input', 'Access'], inputRows) : el('p', { class: 'muted' }, 'Visible. No per-input rules resolved for this tool.'));
      })
    : [el('p', { class: 'empty' }, 'No governed tools are visible to this group (ungoverned tools are always visible and fully editable).')];

  const profileRows = Object.entries(orgConfig.profilePolicy).map(([field, p]) => el('tr', {},
    el('td', { class: 'mono' }, field),
    el('td', {}, p.mode),
    el('td', { class: 'mono' }, p.value === undefined ? '—' : showValue(p.value))));

  // What the catalog would serve these groups: for a partner programme, the
  // tools and assets its people get and nothing else.
  const assets = preview.assets;
  const assetCard = assets ? el('div', { class: 'card stack' },
    el('h2', {}, 'Assets'),
    el('p', { class: 'sub' }, preview.scoped
      ? 'A partner programme sees the design system’s tokens, fonts and palettes, and the collections, assets and providers that list its group. Nothing shared with everyone reaches the programme.'
      : 'Everything the catalog serves these groups.'),
    el('p', {}, `${assets.count} asset${assets.count === 1 ? '' : 's'}`,
      Object.keys(assets.byType ?? {}).length ? el('span', { class: 'muted' }, ` · ${Object.entries(assets.byType).map(([type, n]) => `${n} ${type}`).join(', ')}`) : null),
    assets.collections?.length
      ? dataTable(['Collection', 'Assets'], assets.collections.map((c) => el('tr', {}, el('td', {}, c.name), el('td', {}, String(c.members)))))
      : el('p', { class: 'muted' }, 'No collections.'),
    assets.sample?.length
      ? el('p', { class: 'chips' }, ...assets.sample.map((a) => el('span', { class: 'chip', title: a.id }, a.name)))
      : null,
    assets.licence ? previewLicence(assets.licence) : null) : null;
  // The templates these groups get (plans/82 M2). The app is told only which
  // inputs it may offer; the lines under each template are for the admin.
  const templates = preview.templates ?? [];
  // For a company's groups, each template is drawn as they get it (plans/82 M3),
  // through the same render path and company resolver a partner's render takes.
  const company = orgConfig.partner?.company;
  const drawing = (t) => {
    const host = el('div', { class: 'preview-drawing' }, el('span', { class: 'muted' }, 'Drawing…'));
    void fetch('/api/v1/org-config/preview/render', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ groups: preview.groups, template: t.id }) })
      .then(async (res) => {
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? res.statusText);
        host.replaceChildren(el('img', { src: URL.createObjectURL(await res.blob()), alt: `${t.name} as ${heading} get it` }));
      })
      .catch((e) => host.replaceChildren(el('span', { class: 'muted' }, `Not drawn here: ${e.message}`)));
    return host;
  };
  const templatesCard = templates.length ? el('div', { class: 'card stack' },
    el('h2', {}, 'Templates'),
    el('p', { class: 'sub' }, company
      ? `What each template lets these groups change, drawn as ${company.name} gets it. The notes under each are for you; the app is told only what it may offer.`
      : 'What each template lets these groups change. The notes under each are for you; the app is told only what it may offer.'),
    dataTable(['Template', 'Can change', 'Fixed'], templates.map((t) => el('tr', {},
      el('td', {}, el('strong', {}, t.name), ' ', el('span', { class: 'muted' }, t.toolVersion ?? `version ${t.version}`),
        t.retired ? el('div', { class: 'muted' }, `Retired${t.replacedBy ? `. Replaced by ${t.replacedBy.name}` : ''}.`) : null,
        company && !t.retired ? drawing(t) : null),
      el('td', {}, t.canChange.join(', ') || 'Nothing'),
      el('td', {}, t.fixed.join(', ') || 'Nothing', ...t.why.map((line) => el('div', { class: 'muted' }, line))))), { sortable: false })) : null;
  // The company these groups speak for, with the details their pieces carry.
  const partnerCard = orgConfig.partner ? el('div', { class: 'card stack' },
    el('h2', {}, 'Partner company'),
    company
      ? el('p', {}, el('strong', {}, company.name), el('span', { class: 'muted' }, ` · details revision ${company.revision}${orgConfig.partner.programme ? ` · ${orgConfig.partner.programme.name}` : ''}`))
      : el('p', { class: 'muted' }, 'These groups are in no single company, so no company details fill their templates.'),
    company ? dataTable(['Detail', 'Value'], [
      ['Logos', ['light', 'dark', 'mark'].filter((k) => company.logos?.[k]).map((k) => ({ light: 'light surfaces', dark: 'dark surfaces', mark: 'mark' }[k])).join(', ') || 'None yet'],
      // The kit line the company's people read under Design system in their tools.
      ['Partner kit', company.kit ? `${company.kit.label} · revision ${company.kit.revision}` : 'None yet'],
      ['Website', company.website ?? '—'],
      ['Contact', company.contact ? [company.contact.name, company.contact.email, company.contact.phone].filter(Boolean).join(', ') : '—'],
      ['Address', company.address ? company.address.split('\n').join(', ') : '—'], ['Currency', company.currency ?? '—'], ['Tax note', company.taxNote ?? '—'],
    ].map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', {}, v))), { sortable: false }) : null) : null;
  const fe = orgConfig.firstExperience;
  const hiddenSet = new Set(preview.hiddenTools ?? []);
  const describeChoice = (p) => !p || p.mode === 'user'
    ? 'Let people choose'
    : `${p.mode === 'locked' ? 'Locked' : 'Default'}: ${p.value}`;
  const describeFeatured = (p, defaultLabel) => {
    if (!p || p.mode === 'pack' || p.mode === 'default') return defaultLabel;
    if (p.mode === 'none') return 'Hidden';
    const items = p.items ?? [];
    const visible = items.filter((id) => !hiddenSet.has(id));
    const withheld = items.filter((id) => hiddenSet.has(id));
    const main = visible.length ? visible.join(', ') : 'none visible to these groups';
    return withheld.length ? `Custom: ${main} (${withheld.join(', ')} hidden from these groups)` : `Custom: ${main}`;
  };
  const describeWelcome = (w) => {
    if (!w || w.mode === 'default') return 'Default welcome';
    if (w.mode === 'none') return 'Hidden';
    return `Custom: "${w.title}"${w.ctaLabel ? ` (${w.ctaLabel})` : ''}`;
  };
  const firstUseCard = fe ? el('div', { class: 'card stack' },
    el('h2', {}, 'First-use experience'),
    el('p', { class: 'sub' }, 'How Lolly opens before someone builds their own favourites, after filtering featured items through these groups’ tool visibility.'),
    dataTable(['Setting', 'Effective for these groups'], [
      ['Theme', describeChoice(fe.theme)],
      ['Starting view', describeChoice(fe.defaultView)],
      ['Featured tools', describeFeatured(fe.featuredTools, 'Curated pack defaults')],
      ['Featured utilities', describeFeatured(fe.featuredUtilities, 'Default starter utilities')],
      ['Welcome notice', describeWelcome(fe.welcome)],
    ].map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', {}, v))), { sortable: false })) : null;
  return el('div', {},
    el('div', { class: 'card stack' },
      el('h2', {}, `As ${heading}`),
      el('p', {}, 'Effective role: ', el('span', { class: 'status review' }, orgConfig.session.role),
        preview.role !== 'member' ? el('span', { class: 'muted' }, `  (these groups escalate role via sign-in)`) : null),
      preview.scoped ? el('p', {}, el('span', { class: 'status live' }, 'Partner programme'), ' ',
        `uses ${preview.visibleTools?.length ?? 0} tool${preview.visibleTools?.length === 1 ? '' : 's'}: `,
        el('span', { class: 'mono' }, (preview.visibleTools ?? []).join(', ') || 'none yet')) : null,
      preview.templatesOnly?.length ? el('p', {}, el('span', { class: 'status review' }, 'Templates only'), ' ',
        preview.templatesOnly.map((o) => `${o.toolName}, only through its published templates, set by ${o.setBy.join(' and ')}`).join('. ') + '.') : null,
      el('p', { class: 'sub' }, `${orgConfig.inboxUnread} unread inbox message${orgConfig.inboxUnread === 1 ? '' : 's'} would target this group.`)),
    firstUseCard,
    partnerCard,
    templatesCard,
    assetCard,
    el('div', { class: 'card stack' }, el('h2', {}, 'Permissions'), dataTable(['Action', 'Effective'], canRows)),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Tools'),
      el('p', { class: 'sub' }, 'Governed tools this group can see, with each input’s effective access. Other tools are visible and editable unless they are listed as hidden below.'),
      ...toolBlocks,
      preview.hiddenTools?.length
        ? el('p', { style: 'margin-top:12px' }, el('span', { class: 'status revoked' }, 'hidden from this group'), ' ',
            el('span', { class: 'mono' }, preview.hiddenTools.join(', ')))
        : null),
    el('div', { class: 'card stack' },
      el('h2', {}, 'Profile fields'), dataTable(['Field', 'Access', 'Locked to'], profileRows)),
  );
}

// Licences in Preview (plans/82 M4), for the admin: what the gate holds back
// from these groups, in either mode, and what was shared anyway and by whom.
function previewLicence(l) {
  const files = (n) => `${n} ${n === 1 ? 'file' : 'files'}`;
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  return el('div', { class: 'stack' },
    el('h3', {}, 'Licences'),
    el('p', { class: 'sub flush' }, l.line),
    el('p', {}, l.mode === 'gate'
      ? `${files(l.onceGated)} reach them. Held back (licence): ${l.heldBack}.`
      : `${files(l.onceGated)} once the gate is on (${l.total} today). Held back (licence): ${l.heldBack}.`),
    el('p', { class: 'muted' }, `Shared anyway: ${l.sharedAnyway}. Needs choosing again: ${l.needsChoosing}.`),
    l.shared?.length
      ? el('ul', {}, ...l.shared.map((f) => el('li', {}, `${f.name}, ${f.licence}, chosen by ${f.chosenBy}, ${day(f.chosenAt)}`)))
      : null);
}

async function viewPreview(main, params) {
  const groupsInput = el('input', { placeholder: 'marketing, brand-team' });
  const resultHost = el('div', {});
  const err = errSpan();

  const run = async (groupsStr) => {
    groupsInput.value = groupsStr;
    err.textContent = '';
    resultHost.replaceChildren();
    try {
      const data = await api(`/api/v1/org-config/preview?groups=${encodeURIComponent(groupsStr)}`);
      resultHost.replaceChildren(renderPreview(data));
    } catch (e) { err.textContent = e.message; }
  };
  const previewBtn = el('button', { class: 'primary', onclick: () => run(groupsInput.value) }, 'Preview');

  // Suggestion chips: the role-escalating groups always, plus any group named
  // in a tool overlay (same policy.edit gate as this view, so always available).
  let suggestions = ['owner', 'admin', 'approver', 'author'];
  // Programme names for the chips and the heading; a programme with no rules
  // yet is offered too, so an admin can preview it before writing any.
  const programmes = await api('/api/v1/programmes').then((r) => r.programmes ?? []).catch(() => []);
  // Programme and company names for the headings and the "which rule decided" lines.
  await api('/api/v1/groups').then((r) => noteGroups(r.groups ?? [])).catch(() => undefined);
  try {
    const { tools } = await api('/api/v1/policy/tools');
    const seen = new Set();
    for (const t of tools) {
      for (const g of t.overlay?.visibility?.groups ?? []) if (g !== '*') seen.add(g);
      for (const rules of Object.values(t.overlay?.inputAccess ?? {})) {
        for (const r of rules) for (const g of r.groups) if (g !== '*') seen.add(g);
      }
    }
    suggestions = [...new Set([...suggestions, ...[...seen].filter((g) => !g.startsWith('programme-')).sort(), ...programmes.map((p) => p.group)])];
  } catch (e) {
    // A member who lands on this admin-only view degrades the way every other
    // view does: let the 403 reach the router, which renders the role message.
    // Anything else stays best-effort, since the free-text field always works.
    // Someone who manages programmes may preview a programme's groups without
    // policy.edit; they get the page without the rule-group suggestions.
    if (e.status === 403 && !params?.get?.('groups')) throw e;
  }

  main.append(
    el('h1', {}, 'Access preview'),
    el('p', { class: 'sub' }, 'Check the role, permissions and tools available to selected groups. This preview does not change anyone’s access.'),
    el('div', { class: 'card' },
      el('div', { class: 'formrow' }, field('Groups (comma-separated)', groupsInput)),
      el('p', {}, previewBtn),
      suggestions.length
        ? el('p', { class: 'chips' }, el('span', { class: 'muted' }, 'Quick pick: '),
            ...suggestions.map((g) => el('button', { class: 'chip', title: g, onclick: () => run(g) }, groupLabel(g))))
        : null,
      err),
    resultHost,
  );
  // #/preview?groups=programme-resellers, the link each partner programme offers.
  const wanted = params?.get?.('groups');
  if (wanted) await run(wanted);
}

// ── docs & provenance glyph ──────────────────────────────────────────────────
const IMPRINT_GLYPH = () => el('svg:svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', width: 13, height: 13 },
  el('path:svg', { d: 'M12 3l7 4v5c0 4-3 6.5-7 8-4-1.5-7-4-7-8V7z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linejoin': 'round' }),
  el('path:svg', { d: 'M9 12l2 2 4-4', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));

async function viewDocs(_main, params) {
  location.replace(resolveDocHref(params?.get?.('doc') || '', params?.get?.('anchor') || ''));
}

// ── shell & routing ─────────────────────────────────────────────────────────
// Inline lucide-style nav glyphs (24×24, stroke=currentColor) — no external
// assets, per the air-gap rule; each is the `d`/shapes of one lucide icon.
const NAV_ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/><path d="M9 20v-6h6v6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  agents: '<rect x="5" y="6" width="14" height="14" rx="4"/><path d="M12 2v4M2 12h3M19 12h3M9 15h6"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/>',
  export: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  overview: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  instance: '<path d="M13 2 3 14h7l-1 8 10-12h-7l1-8z"/>',
  design: '<rect x="3" y="3" width="8" height="8" rx="1.2"/><rect x="13" y="3" width="8" height="8" rx="1.2"/><rect x="3" y="13" width="8" height="8" rx="1.2"/><circle cx="17" cy="17" r="4"/>',
  fleet: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
  rooms: '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1"/>',
  placements: '<path d="M12 21s-6-5.6-6-10a6 6 0 0 1 12 0c0 4.4-6 10-6 10z"/><circle cx="12" cy="11" r="2"/>',
  links: '<path d="M9 15l6-6"/><path d="M11 6l1-1a4 4 0 0 1 6 6l-1 1"/><path d="M13 18l-1 1a4 4 0 0 1-6-6l1-1"/>',
  catalog: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  providers: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/>',
  tools: '<line x1="21" y1="4" x2="14" y2="4"/><line x1="10" y1="4" x2="3" y2="4"/><line x1="21" y1="12" x2="12" y2="12"/><line x1="8" y1="12" x2="3" y2="12"/><line x1="21" y1="20" x2="16" y2="20"/><line x1="12" y1="20" x2="3" y2="20"/><line x1="14" y1="2" x2="14" y2="6"/><line x1="8" y1="10" x2="8" y2="14"/><line x1="16" y1="18" x2="16" y2="22"/>',
  projects: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/>',
  campaigns: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01"/>',
  approvals: '<path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76z"/><path d="m9 12 2 2 4-4"/>',
  messages: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
  support: '<circle cx="12" cy="12" r="9"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  audit: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  contractors: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/>',
  programmes: '<path d="M11 17l-1.5 1.5a2.12 2.12 0 0 1-3-3L12 10"/><path d="M13 7l1.5-1.5a2.12 2.12 0 0 1 3 3L12 14"/><path d="M8 12l4 4"/><path d="M3 21l3-3"/><path d="M21 3l-3 3"/>',
  grants: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  preview: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  flags: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/>',
  'first-use': '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>',
  brandPages: '<path d="M4 4h16v16H4z"/><path d="M4 9h16"/><path d="M9 14h6"/><path d="M9 17h3"/>',
  injectables: '<path d="M12 2v20"/><path d="M2 12h20"/><path d="M12 2l3 3-3 3-3-3z"/><circle cx="12" cy="12" r="2.5"/>',
  limits: '<path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
  docs: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M8 7h8"/><path d="M8 11h6"/>',
};
function navIcon(id) {
  return svgIcon(NAV_ICONS[{ 'work-rendering': 'campaigns', setup: 'instance', tokens: 'grants', chains: 'approvals', 'brand-pages': 'brandPages', recovery: 'audit', health: 'activity', diagnostics: 'audit' }[id] ?? id] ?? '');
}

// ── verify (client-side C2PA) ─────────────────────────────────────────────────
// The reader checks a credential HERE, in their own browser, against the exact
// bytes — the deployment never marks its own homework. The verifier is the
// vendored engine's pure-TS C2PA stack, bundled to /admin/verify.js (no WASM, no
// network, no external assets) and loaded on demand so the console's main path
// stays no-build. Reached from a shot's "Check it yourself" (#/verify?src=…) or
// by dropping any signed file.
let verifyLibP = null;
function loadVerifyLib() {
  if (globalThis.__lollyVerify) return Promise.resolve(globalThis.__lollyVerify);
  if (!verifyLibP) {
    verifyLibP = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = '/admin/verify.js';
      s.onload = () => res(globalThis.__lollyVerify);
      s.onerror = () => rej(new Error('could not load the verifier'));
      document.head.appendChild(s);
    });
  }
  return verifyLibP;
}

const CHECK_COPY = {
  'claimSignature.validated': 'Signature verified against the signing key',
  'claimSignature.insideValidity': 'Signed within the certificate’s validity window',
  'assertion.dataHash.match': 'File bytes match the credential, so nothing changed after signing',
  'assertion.hashedURI.match': 'Every assertion matches its recorded hash',
  'signingCredential.untrusted': 'Signer is self-signed, so it is not in your trust list',
  'signingCredential.trusted': 'Signer chains to a trusted root',
  'signingCredential.expired': 'Signing certificate has expired',
};
const humanCheck = (code) => CHECK_COPY[code] ?? code.replace(/\./g, ' · ');

function verifyCard(report, verdict, name) {
  const tone = verdict?.tone ?? (report.state === 'valid' ? 'good' : report.state === 'invalid' ? 'bad' : 'warn');
  const hero = report.state === 'none' ? 'No Content Credential in this file'
    : report.state === 'invalid' ? 'Not valid. The file changed after it was signed'
    : report.trusted ? 'Valid, and signed by someone you trust' : 'Valid. Nothing has changed since it was signed';
  const signer = report.signer?.organization || report.signer?.commonName;
  const whenIso = report.environment?.date || report.history?.[0]?.when;
  const gi = report.claim?.generatorInfo;
  const gen = gi?.name ? `${gi.name} ${gi.version ?? ''}`.trim() : report.claim?.claimGenerator;
  const rows = [];
  if (signer) rows.push(['Signed by', signer + (report.trusted ? '' : ' (self-signed, so not in your trust list)')]);
  if (whenIso) rows.push(['Signed', when(whenIso)]);
  if (gen) rows.push(['Made with', gen]);
  if (report.environment?.tool) rows.push(['Captured', `${report.environment.tool}${report.environment.surface ? ` · ${report.environment.surface}` : ''}`]);
  if (report.environment?.dimensions) rows.push(['Dimensions', report.environment.dimensions]);
  // Collapse repeats (e.g. one hashedURI check per assertion) to one line each,
  // keeping the worst outcome so a single failure is never hidden by a passing twin.
  const seen = new Map();
  for (const c of report.checks ?? []) {
    const prev = seen.get(c.code);
    if (!prev || (prev.ok && !c.ok)) seen.set(c.code, c);
  }
  const checks = [...seen.values()].map((c) =>
    el('li', { class: `vchk ${c.ok ? 'ok' : (String(c.code).includes('untrusted') ? 'note' : 'bad')}` },
      el('span', { class: 'vchk-dot', 'aria-hidden': 'true' }), humanCheck(c.code)));
  return el('div', { class: 'card verify-card' },
    el('div', { class: `verify-hero tone-${tone}` }, IMPRINT_GLYPH(), el('strong', {}, hero), name ? el('span', { class: 'muted' }, name) : null),
    rows.length ? el('dl', { class: 'verify-facts' }, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])) : null,
    checks.length ? el('div', {}, el('h3', {}, 'What was checked'), el('ul', { class: 'verify-checks' }, ...checks)) : null,
    el('p', { class: 'muted', style: 'margin-top:10px;font-size:12px' },
      'Checked on your device. The file never left this browser.'));
}

async function viewVerify(main, params) {
  main.replaceChildren(
    headingWithTip('h1', 'Verify a Content Credential', 'Your browser checks the file’s own bytes. Drop a signed SVG, PNG, JPG or PDF below.'));
  const host = el('div', {});
  const input = el('input', { type: 'file', accept: '.svg,.png,.jpg,.jpeg,.pdf', style: 'display:none',
    onchange: (e) => { const f = e.target.files?.[0]; if (f) verifyFile(f); } });
  const drop = el('label', { class: 'verify-drop', tabindex: '0' }, IMPRINT_GLYPH(),
    el('span', {}, 'Drop a signed file here, or click to choose'), input);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('is-drag'); const f = e.dataTransfer?.files?.[0]; if (f) verifyFile(f); });
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  main.append(drop, host);

  async function verifyFile(file) { await verifyBytes(new Uint8Array(await file.arrayBuffer()), file.name); }
  async function verifyBytes(bytes, name) {
    host.replaceChildren(el('p', { class: 'muted flush' }, 'Verifying on your device…'));
    try {
      const lib = await loadVerifyLib();
      const report = await lib.verifyC2pa(bytes, { trustAnchors: lib.c2paTrustAnchors() });
      const verdict = lib.resolveVerdict ? lib.resolveVerdict(report) : null;
      host.replaceChildren(verifyCard(report, verdict, name));
    } catch (e) {
      host.replaceChildren(el('p', { class: 'empty' }, `Couldn’t verify: ${e.message}`));
    }
  }
  const src = params?.get?.('src');
  if (src) {
    try {
      const r = await fetch(src, { credentials: 'same-origin' });
      if (r.ok) await verifyBytes(new Uint8Array(await r.arrayBuffer()), src.split('/').pop());
      else host.replaceChildren(el('p', { class: 'empty' }, 'That file could not be fetched to verify.'));
    } catch { /* leave the dropzone */ }
  }
}

import { renderWork } from './work-rendering.js';

async function viewCampaigns(main, params) {
  let selectedCampaignId = params?.get?.('campaignId') ?? '';
  let selectedChannel = params?.get?.('channel') ?? '';
  let selectedStatus = params?.get?.('status') ?? '';
  let mintedFeed = null;

  const statusToneClass = (status) => {
    if (status === 'published' || status === 'approved') return 'status live';
    if (status === 'scheduled' || status === 'in-review' || status === 'ready') return 'status review';
    if (status === 'expired' || status === 'needs-fix') return 'status expired';
    if (status === 'withdrawn') return 'status revoked';
    return 'status';
  };

  const approvalLabel = (state) => {
    if (state === 'approved') return 'Approved slice';
    if (state === 'pending') return 'Pending approval';
    if (state === 'stale') return 'Stale approval';
    if (state === 'rejected') return 'Rejected';
    if (state === 'withdrawn') return 'Withdrawn';
    return 'No slice review';
  };

  const formatDayLabel = (dayKey) => {
    if (dayKey === 'unscheduled') return 'Unscheduled slots';
    const d = new Date(`${dayKey}T00:00:00Z`);
    if (!Number.isFinite(d.getTime())) return dayKey;
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  };

  const host = el('div');
  main.append(
    headingWithTip('h1', 'Campaigns', 'Content calendar slots, slice approvals, live calendar feeds, and scheduled social publishing.'),
    host,
  );

  async function refreshCalendar() {
    const q = new URLSearchParams();
    if (selectedCampaignId) q.set('campaignId', selectedCampaignId);
    if (selectedChannel) q.set('channel', selectedChannel);
    if (selectedStatus) q.set('status', selectedStatus);
    const qs = q.toString();
    const data = await api(`/api/v1/campaigns/calendar${qs ? `?${qs}` : ''}`);
    const campaigns = Array.isArray(data?.campaigns) ? data.campaigns : [];
    const items = Array.isArray(data?.items) ? data.items : [];

    const campaignSelect = el('select', {
      'aria-label': 'Filter by campaign',
      onchange: (e) => {
        selectedCampaignId = e.target.value;
        mintedFeed = null;
        void refreshCalendar();
      },
    },
      el('option', { value: '' }, 'All campaigns'),
      ...campaigns.map((c) => el('option', { value: c.id, selected: c.id === selectedCampaignId ? 'selected' : null }, c.name)));

    const channelOptions = Object.keys(CHANNEL_NAMES);
    const channelSelect = el('select', {
      'aria-label': 'Filter by channel',
      onchange: (e) => {
        selectedChannel = e.target.value;
        void refreshCalendar();
      },
    },
      el('option', { value: '' }, 'All channels'),
      ...channelOptions.map((ch) => el('option', { value: ch, selected: ch === selectedChannel ? 'selected' : null }, channelName(ch))));

    const statusOptions = ['planned', 'ready', 'in-review', 'approved', 'scheduled', 'published', 'needs-fix', 'expired', 'withdrawn'];
    const statusSelect = el('select', {
      'aria-label': 'Filter by status',
      onchange: (e) => {
        selectedStatus = e.target.value;
        void refreshCalendar();
      },
    },
      el('option', { value: '' }, 'All statuses'),
      ...statusOptions.map((st) => el('option', { value: st, selected: st === selectedStatus ? 'selected' : null }, keyWords(st))));

    let dispatchBtn = null;
    if (canAction('delivery.create')) {
      dispatchBtn = el('button', {
        type: 'button',
        class: 'primary',
        onclick: async () => {
          dispatchBtn.disabled = true;
          try {
            const out = await api('/api/v1/deliveries/dispatch-due', { method: 'POST', body: {} });
            toast(`Dispatched ${out?.delivered ?? 0} of ${out?.checked ?? 0} due deliveries`);
            await refreshCalendar();
          } catch (err) {
            toast(err.message || 'Could not dispatch due deliveries');
            dispatchBtn.disabled = false;
          }
        },
      }, 'Dispatch due');
    }

    const hasActiveFilter = Boolean(selectedCampaignId || selectedChannel || selectedStatus);
    const clearFilters = () => {
      selectedCampaignId = '';
      selectedChannel = '';
      selectedStatus = '';
      mintedFeed = null;
      void refreshCalendar();
    };
    const clearFilterBtn = hasActiveFilter
      ? el('button', { type: 'button', class: 'btn', onclick: clearFilters }, 'Clear filters')
      : null;

    const toolbar = el('div', { class: 'cal-toolbar' },
      campaignSelect,
      channelSelect,
      statusSelect,
      clearFilterBtn,
      el('span', { class: 'cal-spacer' }),
      dispatchBtn);

    const readyCount = items.filter((s) => ['scheduled', 'ready', 'approved'].includes(s.scheduleStatus)).length;
    const attentionCount = items.filter((s) => ['in-review', 'needs-fix', 'expired'].includes(s.scheduleStatus) || s.approvalState === 'pending' || s.approvalState === 'stale').length;
    const publishedCount = items.filter((s) => s.scheduleStatus === 'published').length;
    const summaryTiles = campaigns.length ? el('div', { class: 'grid tiles' },
      tile('Calendar slots', fmt(items.length)),
      tile('Scheduled & ready', fmt(readyCount)),
      tile('In review / attention', fmt(attentionCount)),
      tile('Published', fmt(publishedCount)),
    ) : null;

    const feedCampaignId = selectedCampaignId || campaigns[0]?.id || '';
    const activeFeedCampaign = campaigns.find((c) => c.id === feedCampaignId) ?? null;
    let feedCard = null;
    if (activeFeedCampaign) {
      const mintToken = async (rotate) => {
        try {
          const out = await api(`/api/v1/campaigns/${encodeURIComponent(activeFeedCampaign.id)}/calendar-token`, {
            method: 'POST',
            body: { rotate },
          });
          mintedFeed = out;
          toast(rotate ? 'Calendar feed token rotated' : 'Calendar feed link ready');
          await refreshCalendar();
        } catch (err) {
          toast(err.message || 'Could not generate calendar feed link');
        }
      };

      const feedInput = mintedFeed?.url
        ? el('input', { type: 'text', readonly: 'readonly', value: mintedFeed.url, 'aria-label': 'Calendar subscription URL' })
        : null;
      const copyBtn = mintedFeed?.url
        ? el('button', {
            type: 'button',
            onclick: async () => {
              try {
                await navigator.clipboard.writeText(mintedFeed.url);
                flashCopied(copyBtn, 'Copy URL', 'Copied \u2713');
                toast('Calendar feed URL copied');
              } catch {
                feedInput?.select?.();
              }
            },
          }, 'Copy URL')
        : null;

      feedCard = el('section', { class: 'cal-feed', 'aria-label': 'Calendar feed subscription' },
        el('div', { class: 'appr-head' },
          el('div', { class: 'appr-headmain' },
            el('div', { class: 'appr-title' }, `Live .ics feed: ${activeFeedCampaign.name}`)),
          el('div', { class: 'chips' },
            el('button', { type: 'button', onclick: () => void mintToken(false) }, 'Get .ics link'),
            mintedFeed ? el('button', { type: 'button', onclick: () => void mintToken(true) }, 'Rotate token') : null)),
        mintedFeed?.url ? el('div', { class: 'cal-feed-box' }, feedInput, copyBtn) : null);
    }

    if (!items.length) {
      host.replaceChildren(...[
        summaryTiles,
        toolbar,
        feedCard,
        el('div', { class: 'card' },
          el('p', { class: 'empty' }, campaigns.length
            ? 'No calendar slots match the selected filters.'
            : 'No campaigns have been synced yet. Sync a content calendar from Lolly or create a campaign through the API.'),
          hasActiveFilter ? el('p', {}, el('button', { type: 'button', class: 'btn', onclick: clearFilters }, 'Show all slots')) : null),
      ].filter(Boolean));
      return;
    }

    const groups = new Map();
    for (const slot of items) {
      const anchor = slot.publishAt || slot.targetAt || '';
      const dayKey = anchor && anchor.length >= 10 ? anchor.slice(0, 10) : 'unscheduled';
      if (!groups.has(dayKey)) groups.set(dayKey, []);
      groups.get(dayKey).push(slot);
    }

    const daySections = [...groups.entries()].map(([dayKey, daySlots]) =>
      el('section', { class: 'cal-day-group' },
        el('h2', { class: 'cal-day-head' }, formatDayLabel(dayKey)),
        el('div', { class: 'cal-slot-list' },
          ...daySlots.map((slot) => {
            const ed = slot.editorial || {};
            const channelBadge = el('span', { class: 'chip' }, channelName(slot.channel));
            const totals = resultsLine(slot.results);
            const statusBadge = el('span', { class: statusToneClass(slot.scheduleStatus) }, keyWords(slot.scheduleStatus || 'planned'));
            const approvalBadge = el('span', { class: 'chip' }, approvalLabel(slot.approvalState));
            const copyText = ed.postCopy || '';
            const tagsText = Array.isArray(ed.hashtags) && ed.hashtags.length ? ed.hashtags.join(' ') : '';
            return el('article', { class: 'appr-card' },
              el('div', { class: 'appr-head' },
                el('div', { class: 'appr-headmain' },
                  el('div', { class: 'appr-title' }, slot.title || slot.cellKey),
                  el('div', { class: 'cal-slot-meta' },
                    el('span', {}, slot.campaignName || slot.campaignId),
                    '·',
                    el('span', { class: 'mono' }, `${slot.toolId}.${slot.format}`),
                    slot.publishAt ? el('span', {}, `· Publish ${when(slot.publishAt)}${slot.timezone ? ` (${slot.timezone})` : ''}`) : null,
                    slot.embargoUntil ? el('span', {}, `· Embargo until ${when(slot.embargoUntil)}`) : null,
                    slot.destinationId ? el('span', {}, `· Target ${slot.destinationId}`) : null,
                    slot.assignee ? el('span', {}, `· Assignee ${slot.assignee}`) : null)),
                el('div', { class: 'chips' }, channelBadge, statusBadge, approvalBadge)),
              copyText ? el('p', { class: 'cal-copy-preview' }, copyText) : null,
              tagsText ? el('p', { class: 'muted cal-hashtags' }, tagsText) : null,
              (totals || ed.utmUrl || slot.publishedUrl)
                ? el('div', { class: 'cal-slot-links' },
                    totals ? el('span', { class: 'cal-results', title: `Updated ${when(slot.results.checkedAt)}` }, totals) : null,
                    ed.utmUrl ? el('a', { href: ed.utmUrl, target: '_blank', rel: 'noopener noreferrer' }, ed.ctaLabel ? `${ed.ctaLabel} ↗` : 'Campaign link ↗') : null,
                    slot.publishedUrl ? el('a', { href: slot.publishedUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Published post ↗') : null)
                : null);
          }))));

    const averages = channelAverages(items);
    const comparison = averages.length > 1 ? el('section', { class: 'cal-compare' },
      el('h2', { class: 'cal-day-head' }, 'Average per post'),
      el('table', { class: 'cal-compare-table' },
        el('thead', {}, el('tr', {}, ...['Channel', 'Posts', 'Views', 'Interactions'].map((name) => el('th', { scope: 'col' }, name)))),
        el('tbody', {}, ...averages.map((row) => el('tr', {},
          el('th', { scope: 'row' }, channelName(row.channel)),
          el('td', {}, fmt(row.posts)),
          el('td', {}, row.views === null ? el('span', { 'aria-label': 'Not reported' }, '–') : fmt(row.views)),
          el('td', {}, fmt(row.interactions))))))) : null;

    host.replaceChildren(...[summaryTiles, toolbar, comparison, feedCard, ...daySections].filter(Boolean));
  }

  await refreshCalendar();
}

async function viewHome(main, params) {
  if (typeof renderHomeTasksView !== 'function') {
    await viewOverview(main);
    return;
  }
  await renderHomeTasksView(main, params, {
    partnerReview: (host, scope) => mountPartnerContainment(host, scope, { el, api, exitCard: endPartnershipCard }),
    el,
    api,
    session,
    canView: (id) => session?.console?.views?.[id] === true,
    canAction: (action) => Array.isArray(session?.console?.actions) && session.console.actions.includes(action),
    instanceName,
    navIcon,
    openSpotlight,
    navigate: (href) => {
      if (/^(?:https?:\/\/|\/)/.test(href)) { location.href = href; return; }
      location.hash = href;
    },
    lollyHref,
    when,
    announce,
    toast,
    registry: typeof defaultActionRegistry === 'object' ? defaultActionRegistry : undefined,
    win: window,
  });
}

const VIEWS = {
  home: { title: 'Home', render: viewHome },
  setup: { title: 'Server setup', render: async main => {
    if (typeof renderReadinessSetupPanel === 'function') {
      const readiness = await renderReadinessSetupPanel(main, { el, api, toast });
      if (readiness.skipped && readiness.data?.reason === 'delegated-task') return;
      if (readiness.skipped) {
        const advanced = el('details', { class: 'card oc-advanced-setup' },
          el('summary', {}, el('span', { class: 'section-h' }, 'Advanced deployment configuration'), el('span', { class: 'muted' }, 'Optional')));
        const host = el('div', { class: 'stack' });
        advanced.append(host);
        main.append(advanced);
        let mounted = false;
        advanced.addEventListener('toggle', async () => {
          if (!advanced.open || mounted) return;
          mounted = true;
          const editor = await setupView(host, { el, field, api });
          if (main.isConnected) activeToolPolicyEditor = editor; else editor.dispose();
        });
        return;
      }
    }
    const editor = await setupView(main, { el, field, api });
    if (main.isConnected) activeToolPolicyEditor = editor; else editor.dispose();
  } },
  tokens: { title: 'Access tokens', render: main => tokensView(main, { el, field, api, can: action => session?.console?.actions.includes(action), refresh: route }) },
  chains: { title: 'Approval chains', render: async main => {
    const { chains } = await api('/api/v1/chains');
    const host = el('div');
    let editEditor = null;
    const newDetails = el('details', { class: 'compose-section', open: chains.length ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, 'New approval chain')));
    const createEditor = createChainEditor(null, {
      el, field, api,
      onClose: () => { newDetails.open = false; },
      onSaved: () => { newDetails.open = false; toast('Approval chain saved'); void route(); },
    });
    newDetails.append(createEditor.element);
    const edit = chain => {
      const open = () => {
        editEditor?.dispose();
        const close = () => { editEditor?.dispose(); editEditor = null; host.replaceChildren(); };
        editEditor = createChainEditor(chain, {
          el, field, api,
          onClose: close,
          onSaved: () => { close(); toast('Approval chain saved'); void route(); },
        });
        host.replaceChildren(editEditor.element); scrollIntoViewMotionSafe(host);
        host.querySelector('input')?.focus();
      };
      if (editEditor) editEditor.requestDiscard(open);
      else if (createEditor.isDirty() || createEditor.isBusy()) createEditor.requestDiscard(open);
      else open();
    };
    const compositeEditor = {
      isDirty: () => Boolean(editEditor?.isDirty() || createEditor.isDirty()),
      isBusy: () => Boolean(editEditor?.isBusy() || createEditor.isBusy()),
      requestDiscard: (proceed) => {
        if (editEditor && (editEditor.isDirty() || editEditor.isBusy())) editEditor.requestDiscard(proceed);
        else createEditor.requestDiscard(proceed);
      },
      dispose: () => { editEditor?.dispose(); editEditor = null; createEditor.dispose(); },
    };
    if (main.isConnected) activeToolPolicyEditor = compositeEditor;
    else compositeEditor.dispose();
    const chainRows = chains.map(chain => el('tr', {},
      el('td', {}, el('strong', {}, chain.name), el('div', { class: 'muted mono' }, chain.id)),
      el('td', {}, el('span', { class: 'status live' }, 'Active')),
      el('td', {}, `${chain.steps.length} ${chain.steps.length === 1 ? 'step' : 'steps'}`,
        chain.steps.length ? el('div', { class: 'muted' }, chain.steps.map(s => s.name).join(' -> ')) : null),
      el('td', { class: 'num' }, `v${chain.version ?? 0}`),
      el('td', {}, el('button', { type: 'button', onclick: () => edit(chain) }, 'Edit chain'))));
    const openNew = el('button', { type: 'button', class: 'primary page-action', onclick: () => {
      newDetails.open = true; scrollIntoViewMotionSafe(newDetails); createEditor.element.querySelector('input')?.focus();
    } }, navIcon('chains'), 'New chain');
    main.append(
      el('div', { class: 'page-heading' },
        headingWithTip('h1', 'Approval chains', 'Configure ordered reviewers, then preview which steps can complete.'),
        openNew),
      el('div', { class: 'card stack' },
        el('h2', { class: 'flush' }, 'Configured chains'),
        chains.length
          ? dataTable(['Chain', 'Status', 'Steps', { label: 'Version', num: true }, { label: 'Actions', w: '1%', sort: false }], chainRows)
          : el('p', { class: 'empty' }, 'No approval chains yet. Create one below to govern review steps.')),
      host,
      newDetails);
  } },
  overview: { title: 'Overview', render: viewOverview },
  activity: { title: 'Activity', render: viewActivity },
  agents: { title: 'Agents', render: viewAgents },
  instance: { title: 'Settings', render: viewInstance },
  design: { title: 'Design system', render: viewDesignSystem },
  'brand-pages': { title: 'Brand pages', render: viewBrandPages },
  'first-use': { title: 'First-use experience', render: async main => {
    const editor = await renderFirstExperienceView(main, { el, api, toast, canEdit: canAction('policy.edit') });
    if (editor && main.isConnected) activeToolPolicyEditor = editor; else editor?.dispose?.();
  } },
  flags: { title: 'Feature flags', render: viewFeatureFlags },
  limits: { title: 'Limits and quotas', render: viewLimits },
  fleet: { title: 'Connected apps', render: viewFleet },
  rooms: { title: 'Live rooms', render: viewRooms },
  links: { title: 'Share links', render: viewLinks },
  placements: { title: 'Placements', render: viewPlacements },
  // Navigation and saved bookmarks share the same view renderers.
  tools: { title: 'Tools', render: viewTools },
  catalog: { title: 'Assets', render: viewCatalog },
  providers: { title: 'Asset sources', render: viewProviders },
  injectables: { title: 'App additions', render: viewInjectables },
  approvals: { title: 'Approvals', render: viewApprovals },
  messages: { title: 'Messages', render: viewMessages },
  support: { title: 'Support desk', render: (main, params) => {
    if (typeof renderSupportDeskView !== 'function') return;
    return renderSupportDeskView(main, params, {
      el, api, session, instanceName, announce, toast, navigate: (href) => { location.hash = href; },
    });
  } },
  audit: { title: 'Audit', render: viewAudit },
  projects: { title: 'Projects', render: viewProjects },
  'work-rendering': { title: 'Work renders', render: (main, params) => renderWork(main, params, { api, el }) },
  campaigns: { title: 'Campaigns', render: viewCampaigns },
  users: { title: 'People', render: viewUsers },
  contractors: { title: 'Contractors', render: viewContractors },
  programmes: { title: 'Partner programmes', render: viewProgrammes },
  grants: { title: 'Permissions', render: viewGrants },
  preview: { title: 'Access preview', render: viewPreview },
  docs: { title: 'Docs', render: viewDocs },
  verify: { title: 'Verify', render: viewVerify, hidden: true },
};

// Narrow registration point so follow-on task views (85 to 90) register routes
// and directory actions cleanly without editing app.js.
if (typeof globalThis !== 'undefined') {
  globalThis.__LW_CONSOLE_HOME__ = {
    registry: typeof defaultActionRegistry === 'object' ? defaultActionRegistry : null,
    registerView(id, def) {
      if (!id || !def || typeof def.render !== 'function') throw new Error('Invalid console view registration');
      VIEWS[id] = def;
    },
    registerTask(def) {
      return typeof defaultActionRegistry?.register === 'function' ? defaultActionRegistry.register(def) : null;
    },
  };
}

if (typeof registerOperatorConfidence === 'function') {
  registerOperatorConfidence({
    registry: typeof defaultActionRegistry === 'object' ? defaultActionRegistry : null,
    registerView(id, def) {
      VIEWS[id] = {
        ...def,
        render: async (main, params) => {
          if (id === 'health' && !canView('overview') && !canView('fleet') && !canView('setup')) {
            throw Object.assign(new Error('Permission required'), { status: 403 });
          }
          if (id === 'recovery' && !canView('recovery')) {
            throw Object.assign(new Error('Permission required'), { status: 403 });
          }
          if (id === 'diagnostics' && !canView('diagnostics')) {
            throw Object.assign(new Error('Permission required'), { status: 403 });
          }
          return def.render(main, params);
        },
      };
    },
    viewDeps: () => ({ el, api, toast }),
  });
}

let brandedServicesRegistered = false;
function maybeRegisterBrandedServices(sess) {
  if (brandedServicesRegistered || !sess?.capabilities?.brandedServices) return;
  if (typeof registerBrandedServices !== 'function') return;
  brandedServicesRegistered = true;
  registerBrandedServices({
    registry: typeof defaultActionRegistry === 'object' ? defaultActionRegistry : null,
    registerView(id, def) {
      VIEWS[id] = {
        ...def,
        render: async (main, params) => {
          if (!session?.capabilities?.brandedServices || !canView('branded-services')) {
            throw Object.assign(new Error('Branded services are not enabled on this instance'), { status: 403 });
          }
          return def.render(main, params);
        },
      };
    },
    viewDeps: () => ({ el, api, toast }),
  });
}

let session = null;
const canView = id => session?.console?.views?.[id] ?? (id === 'agents' ? false : true);
const canAction = action => session?.console?.actions?.includes(action) ?? true;
let instanceName = 'Lolly Work';
// GET /api/auth/config, cached at boot (provider, providerName).
let authConfig = null;

// Where the Lolly app lives. Same-origin ('') when the instance serves the
// shell at / (instance.shellDir); an absolute origin when instance.appUrl is
// set (dev Vite server, split deploy). Read off /healthz at boot.
let lollyAppUrl = '';
function lollyHref(path) { return `${lollyAppUrl}${path}`; }
function lollySessionHref(id) { return lollyHref(`/#/team/${encodeURIComponent(id)}`); }

// The real, theme-paired brand wordmark for the rail/gate, or null when the pack
// ships none (blank packs keep the generic CSS mark). Both variants render and
// CSS shows the on-theme one, so a theme flip needs no re-render. The hidden
// variant is aria-hidden with empty alt so a reader announces the mark once.
function brandLogoEl(cls) {
  if (!brandLogos.light && !brandLogos.dark) return null;
  const named = brandLogos.light ? 'light' : 'dark';
  return el('span', { class: `brand-logo ${cls}` },
    brandLogos.light
      ? el('img', { class: 'brand-logo__img brand-logo__light', src: brandLogos.light, alt: named === 'light' ? instanceName : '', 'aria-hidden': named === 'light' ? null : 'true', decoding: 'async' })
      : null,
    brandLogos.dark
      ? el('img', { class: 'brand-logo__img brand-logo__dark', src: brandLogos.dark, alt: named === 'dark' ? instanceName : '', 'aria-hidden': named === 'dark' ? null : 'true', decoding: 'async' })
      : null,
  );
}

const NAV_GROUPS = [
  { title: 'Workspace', ids: ['home', 'overview', 'projects', 'campaigns', 'work-rendering', 'users', 'approvals', 'support', 'messages'] },
  { title: 'Assets & tools', ids: ['catalog', 'placements', 'tools', 'design', 'brand-pages', 'providers'] },
  { title: 'Administration', collapsible: true, ids: ['programmes', 'contractors', 'links'] },
  { title: 'Monitoring', collapsible: true, ids: ['agents', 'activity', 'rooms', 'audit', 'fleet', 'recovery'] },
  { title: 'Settings', ids: ['instance', 'docs'] },
  { title: 'Settings sections', searchOnly: true, ids: SETTINGS_ROUTES },
];
const NAV_TERMS = {
  home: 'start tasks pinned search home',
  support: 'support helpdesk customer service why denied export disappeared cannot open',
  campaigns: 'calendar social schedule publishing bluesky mastodon linkedin discord ics',
  catalog: 'catalog library images files', placements: 'embed embeds public address website oembed', providers: 'providers integrations connectors assets',
  users: 'invite invitations accounts requests', grants: 'grants roles rights',
  tokens: 'api scim service provisioning credentials', instance: 'deployment configuration preferences',
  injectables: 'injectables banners resources', fleet: 'fleet clients versions', rooms: 'collaboration sessions',
  recovery: 'backup restore recovery diagnostics storage portability health', health: 'health status sign-in render delivery',
  design: 'brand palette colour typography logo tokens', 'first-use': 'welcome onboarding featured tools utilities theme default view favourites', flags: 'features toggles',
};

// The count after the Approvals label, drawn from the cached value.
function waitingBadge() {
  const n = waitingCount ?? 0;
  return el('span', { class: 'nav-count', hidden: n ? null : '', 'aria-label': n ? `${fmt(n)} waiting on you` : null }, n ? fmt(n) : '');
}

function consoleNavigation(current) {
  const active = SETTINGS_ROUTES.includes(current) ? 'instance' : current;
  const available = NAV_GROUPS.map(group => ({ ...group, ids: group.ids.filter(id => VIEWS[id] && !VIEWS[id].hidden && canView(id)) })).filter(group => group.ids.length);
  const picker = el('select', { class: 'mobile-section-picker', 'aria-label': 'Console section', onchange: event => {
    if (event.target.value === 'docs') { location.href = resolveDocHref(); return; }
    location.hash = `#/${event.target.value}`;
  } },
    ...available.map(group => el('optgroup', { label: group.title },
      ...group.ids.map(id => el('option', { value: id, selected: id === current ? 'selected' : null }, VIEWS[id].title)))));
  const groups = available.map(group => {
    const opened = group.ids.includes(current);
    const node = el(group.collapsible ? 'details' : 'section', {
      class: 'rail-group', 'aria-label': group.title, open: group.collapsible && opened ? '' : null,
      hidden: group.searchOnly ? '' : null, 'data-search-only': group.searchOnly ? '' : null,
    }, group.title === 'Settings' ? null : el(group.collapsible ? 'summary' : 'h2', { class: 'rail-group-title' }, group.title),
    ...group.ids.map(id => el('a', { href: id === 'docs' ? resolveDocHref() : `#/${id}`, 'aria-current': id === active && !group.searchOnly ? 'page' : null,
      title: VIEWS[id].title, 'data-search': NAV_TERMS[id] ?? '' }, navIcon(id), el('span', {}, VIEWS[id].title),
    id === 'approvals' && !group.searchOnly ? waitingBadge() : null)));
    return { node, group, beforeSearch: opened };
  });
  const empty = el('p', { class: 'nav-empty', role: 'status', hidden: 'true' }, 'No sections match. Try “people”, “assets” or “settings”.');
  const search = el('input', { type: 'search', class: 'nav-search', placeholder: 'Find a section…', 'aria-label': 'Find a console section', autocomplete: 'off' });
  let searching = false;
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    let count = 0;
    for (const entry of groups) {
      const { node, group } = entry;
      if (!searching && query) entry.beforeSearch = node.open;
      let found = 0;
      for (const link of node.querySelectorAll('a')) {
        link.hidden = !`${group.title} ${link.textContent} ${link.dataset.search}`.toLowerCase().includes(query);
        if (!link.hidden) found++;
      }
      node.hidden = !found || (group.searchOnly && !query);
      if (group.collapsible) node.open = query ? found > 0 : entry.beforeSearch;
      if (!node.hidden) count += found;
    }
    searching = !!query;
    empty.hidden = count > 0;
  });
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape') { search.value = ''; search.dispatchEvent(new Event('input')); }
    if (event.key === 'Enter') {
      const first = groups.find(({ node, group }) => !node.hidden && (!group.collapsible || node.open))?.node.querySelector('a:not([hidden])');
      if (first) { event.preventDefault(); first.click(); }
    }
  });
  const kbdHint = /Mac|iPhone|iPad/i.test(navigator?.platform ?? '') ? '\u2318K' : 'Ctrl+K';
  const spotlightHint = el('button', {
    type: 'button',
    class: 'nav-spotlight-btn',
    'aria-label': `Open command palette (${kbdHint})`,
    title: `Jump to section, setting, or doc (${kbdHint})`,
    onclick: () => openSpotlight(search.value.trim()),
  }, kbdHint);
  const searchRow = el('div', { class: 'nav-search-wrap' }, search, spotlightHint);
  return el('nav', { id: 'rail-nav', 'aria-label': 'Console sections' }, picker, searchRow, ...groups.map(({ node }) => node), empty);
}

function consoleReducedMotion() {
  try { return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches; }
  catch { return false; }
}

function runConsoleTransition(mutate) {
  if (typeof document !== 'undefined' && !consoleReducedMotion() && typeof document.startViewTransition === 'function') {
    document.startViewTransition(mutate);
    return;
  }
  mutate();
}

function syncRailCurrent(rail, current) {
  const active = SETTINGS_ROUTES.includes(current) ? 'instance' : current;
  const picker = rail.querySelector('.mobile-section-picker');
  if (picker) picker.value = current;
  for (const link of rail.querySelectorAll('#rail-nav a[href^="#/"]')) {
    const searchOnly = link.closest('.rail-group')?.hasAttribute('data-search-only');
    if (!searchOnly && link.getAttribute('href') === `#/${active}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    if (link.getAttribute('href') === `#/${current}`) {
      const details = link.closest('details.rail-group');
      if (details && !details.hasAttribute('data-search-only')) details.open = true;
    }
  }
  paintWaitingCount();
}

function shell(current, content) {
  syncChromeToolsVisibility();
  const sessionKey = `${session?.user?.email ?? ''}:${session?.user?.role ?? ''}:${instanceName}:${session?.providerLogoutPath ?? ''}`;
  const existingRail = $app.querySelector(':scope > aside.rail');
  const existingMain = $app.querySelector(':scope > main');
  if (existingRail && existingMain && existingRail.getAttribute('data-session-key') === sessionKey) {
    syncRailCurrent(existingRail, current);
    runConsoleTransition(() => existingMain.replaceWith(content));
    applyRailState();
    if (typeof matchMedia === 'function' && matchMedia('(max-width: 600px)').matches) {
      document.querySelector('#rail-nav a[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
    return;
  }
  const logo = brandLogoEl('brand-logo--rail');
  $app.replaceChildren(
    el('aside', { class: 'rail', 'data-session-key': sessionKey },
      logo
        ? el('div', { class: 'brand brand--logo' }, logo, el('small', { class: 'brand-sub' }, instanceName))
        : el('div', { class: 'brand' }, el('span', { class: 'brand-name' }, instanceName), el('small', {}, 'Administration')),
      el('a', { class: 'back', href: lollyHref('/') }, 'Open Lolly →'),
      railToggleBtn(),
      consoleNavigation(current),
      el('div', { class: 'session' },
        el('div', { class: 'who', title: session?.user?.email ?? '' }, session?.user?.email ?? ''),
        el('div', {}, roleLabel(session?.user?.role)),
        el('p', {}, el('button', { onclick: async () => { await api('/api/auth/logout', { method: 'POST' }); location.reload(); } }, 'Sign out')),
        session?.providerLogoutPath === '/api/auth/logout-provider' ? el('a', { href: '/api/auth/logout-provider' }, 'Sign out of identity provider') : null),
    ),
    content,
  );
  applyRailState(); // keep the toggle's aria + html attribute correct after each re-render
  if (typeof matchMedia === 'function' && matchMedia('(max-width: 600px)').matches) {
    document.querySelector('#rail-nav a[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
}

function gate(inner) {
  syncChromeToolsVisibility();
  $app.replaceChildren(
    el('div', { class: 'gate' },
      el('div', { class: 'gate-card' },
        (() => {
          const logo = brandLogoEl('brand-logo--gate');
          return el('div', { class: logo ? 'gate-head gate-head--logo' : 'gate-head' },
            logo ?? el('div', { class: 'gate-mark', 'aria-hidden': 'true' }),
            el('div', {},
              el('div', { class: 'gate-name' }, instanceName),
              el('div', { class: 'gate-kicker' }, 'Administration')));
        })(),
        ...inner)));
}

// The current route id (the '#/<view>' segment, minus any '?query'), parsed the
// same way route() does — used by boot() to decide whether a session-less visitor
// landed on a public route.
function currentRouteId() {
  const raw = location.hash.replace(/^#\/?/, '');
  const qi = raw.indexOf('?');
  return (qi >= 0 ? raw.slice(0, qi) : raw) || (taskHomeEnabled() ? 'home' : 'overview');
}

// The sign-in gate — shown when there is no session and the route isn't public,
// and reachable from the public docs header's "Sign in". Uses the cached auth
// config (re-fetched if boot never got it). A .gate centres itself with flexbox,
// so it renders correctly whether #app is the admin grid or the public block flow.
async function signInGate() {
  const cfg = authConfig ?? await api('/api/auth/config').catch(() => null);
  const returnTo = encodeURIComponent('/admin');
  // Several sign-ins (or email and password alone): the button leads to the
  // server's chooser or form, so it names none of them.
  const plainSignIn = (cfg?.providers ?? []).length > 1 || cfg?.provider === 'password';
  gate([
    el('p', { class: 'gate-lede' }, 'Sign in to manage your organisation’s tools, approvals and catalog.'),
    cfg?.provider === 'oidc' || cfg?.provider === 'password'
      ? el('a', { class: 'btn primary gate-go', href: `/api/auth/login?returnTo=${returnTo}` }, plainSignIn ? 'Sign in' : `Sign in with ${cfg?.providerName || 'SSO'}`)
      : cfg?.provider === 'proxy'
        // The reverse proxy in front of the deploy already holds the session
        // (YunoHost's portal, Authelia); one click turns it into ours.
        ? el('a', { class: 'btn primary gate-go', href: `/api/auth/proxy?returnTo=${returnTo}` }, `Continue with ${cfg?.providerName || 'your sign-in'}`)
      : cfg?.provider === 'dev'
        ? el('form', { class: 'gate-form', onsubmit: (e) => { e.preventDefault(); location.href = `/api/auth/dev?email=${encodeURIComponent(new FormData(e.target).get('email'))}&returnTo=${returnTo}`; } },
            el('label', { for: 'gate-email' }, 'Work email'),
            el('input', { id: 'gate-email', name: 'email', type: 'email', autocomplete: 'email', placeholder: 'you@example.com', autofocus: 'true' }),
            el('button', { class: 'primary gate-go' }, 'Continue'),
            el('p', { class: 'gate-hint' }, 'Development sign-in, no password required.'),
            // Email and password beside the dev sign-in (restricted evaluation).
            (cfg?.providers ?? []).some((p) => p.kind === 'password')
              ? el('p', { class: 'gate-hint' }, el('a', { href: `/api/auth/login?returnTo=${returnTo}` }, 'Sign in with email and password'))
              : null)
        : el('p', { class: 'empty' }, 'No identity provider is configured on this deployment.'),
  ]);
}

// Alerts the server raises for administrators (GET /api/v1/alerts): today the
// blob offload trigger. Shown as a banner above every view for anyone who can
// read the overview; asked for at most once a minute, and never by a person
// without that permission. The same alerts reach administrators by email.
let alertCache = { at: 0, alerts: [] };
async function deploymentAlerts() {
  if (!session?.console || !canAction('telemetry.view')) return [];
  if (Date.now() - alertCache.at < 60_000) return alertCache.alerts;
  const answer = await api('/api/v1/alerts').catch(() => null);
  alertCache = { at: Date.now(), alerts: Array.isArray(answer?.alerts) ? answer.alerts : [] };
  return alertCache.alerts;
}

// Views replace their own children as they load and refresh, so the banner is
// put back whenever a view's re-render removes it.
function showAlertBanner(main, alerts) {
  if (!alerts.length || !main.isConnected) return;
  const banner = el('section', { class: 'card alert-banner', 'aria-label': 'Deployment alerts' },
    el('ul', { class: 'alert-list' }, ...alerts.map((alert) => el('li', { class: 'alert-item' },
      el('strong', {}, alert.title), ' ', alert.detail, ' ',
      alert.href ? el('a', { href: alert.href }, 'What to do next') : null))));
  main.prepend(banner);
  new MutationObserver(() => { if (!banner.isConnected && main.isConnected) main.prepend(banner); })
    .observe(main, { childList: true });
}

// Requests waiting for the signed-in person's decision, shown beside Approvals
// in the rail. One cached count: the rail renders from it at once and the badge
// updates in place when a fetch answers. null (unknown, or the fetch failed)
// shows no badge. The sequence number drops an answer that a newer one beat.
let waitingCount = null;
let waitingSeq = 0;
const countWaiting = (approvals) => approvals.filter((a) =>
  a.relation === 'inbox' && a.approvable !== false && a.state !== 'waiting_for_proof' && a.state !== 'changes_requested').length;
function paintWaitingCount() {
  const badge = document.querySelector('#rail-nav a[href="#/approvals"] .nav-count');
  if (!badge) return;
  const n = waitingCount ?? 0;
  badge.textContent = n ? fmt(n) : '';
  badge.hidden = !n;
  if (n) badge.setAttribute('aria-label', `${fmt(n)} waiting on you`);
  else badge.removeAttribute('aria-label');
}
// A view that already holds the approvals list sets the count from that list.
function noteWaitingCount(approvals) {
  if (!Array.isArray(approvals)) return;
  waitingSeq++;
  waitingCount = countWaiting(approvals);
  paintWaitingCount();
}
async function refreshWaitingCount() {
  const seq = ++waitingSeq;
  let next = null;
  if (session?.console && canView('approvals')) {
    try { next = countWaiting((await api('/api/v1/approvals')).approvals ?? []); } catch { next = null; }
  }
  if (seq === waitingSeq) { waitingCount = next; paintWaitingCount(); }
  return waitingCount;
}

const SESSION_TTL_MS = 60_000;
let sessionCheckedAt = 0;
let sessionRefreshPromise = null;
function revalidateSessionInBackground() {
  if (sessionRefreshPromise || !session?.console) return;
  sessionRefreshPromise = api('/api/auth/session').then(
    (next) => {
      session = next;
      sessionCheckedAt = Date.now();
    },
    (failure) => {
      if (failure?.status === 401) {
        session = null;
        sessionCheckedAt = 0;
        void signInGate();
      }
    },
  ).finally(() => { sessionRefreshPromise = null; });
}

let disposeAgentView = null;
async function route() {
  if (activeAccountInspector) {
    const inspector = activeAccountInspector, targetHash = location.hash;
    const proceed = () => {
      inspector.close(false, true);
      history.replaceState(null, '', `${location.pathname}${location.search}${targetHash}`);
      void route();
    };
    if (inspector.isDirty() || inspector.isBusy()) {
      history.replaceState(null, '', `${location.pathname}${location.search}${renderedRouteHash}`);
      inspector.requestDiscard(proceed);
      return;
    }
    inspector.close(false, true);
  }
  if (activeToolPolicyEditor) {
    const targetHash = location.hash;
    const proceed = () => {
      activeToolPolicyEditor?.dispose(); activeToolPolicyEditor = null;
      history.replaceState(null, '', `${location.pathname}${location.search}${targetHash}`);
      void route();
    };
    if (activeToolPolicyEditor.isDirty() || activeToolPolicyEditor.isBusy()) {
      history.replaceState(null, '', `${location.pathname}${location.search}${renderedRouteHash}`);
      activeToolPolicyEditor.requestDiscard(proceed);
      return;
    }
    activeToolPolicyEditor.dispose(); activeToolPolicyEditor = null;
  }
  disposeAgentView?.(); disposeAgentView = null;
  releaseSubmissionFiles();
  renderedRouteHash = location.hash;
  if (session?.console && sessionCheckedAt > 0 && Date.now() - sessionCheckedAt >= SESSION_TTL_MS) {
    revalidateSessionInBackground();
  }
  // Every navigation asks again; the rail below paints the cached count first.
  const counting = refreshWaitingCount();
  // Hash is '#/<view>' with an optional '?query' (deep links: #/users?focus=<id>,
  // #/overview?day=<date>). Split the two; params reach the view as a 2nd arg.
  const { id, params } = consoleRoute(location.hash);
  if (currentRouteId() === 'instance' && id !== 'instance') {
    const query = params.toString();
    history.replaceState(null, '', `#/${id}${query ? `?${query}` : ''}`);
    renderedRouteHash = location.hash;
  }
  // Overview is admin-only, so an approver, author or member landing on the
  // default route gets a permission error instead of their work. Send each role
  // to the first section it can open; an explicit #/overview still renders its
  // denial. replaceState (not a hash assignment) keeps the redirect out of
  // history, so Back does not bounce through it again.
  // A person who cannot see Overview and has requests waiting for a decision
  // opens on Approvals, so the choice waits for the count.
  const LANDING = { approver: 'approvals', author: 'projects', member: 'projects' };
  const home = LANDING[session?.user?.role ?? ''];
  if (id === 'overview' && !location.hash.includes('overview') && (home || !canView('overview'))) {
    const waiting = !canView('overview') && canView('approvals') ? await counting : 0;
    const landing = waiting > 0 ? 'approvals' : [home, 'projects', 'tools', 'approvals'].find(id => id && canView(id));
    try { history.replaceState(null, '', `#/${landing}`); } catch { /* ignore */ }
    return route();
  }
  const view = VIEWS[id] ?? VIEWS.overview;
  // id + tabindex make <main> the skip-link target and focus anchor.
  const main = el('main', { id: 'main', tabindex: '-1' });
  const hasSettingsBack = SETTINGS_ROUTES.includes(id) && canView('instance');
  if (hasSettingsBack) main.append(el('p', { class: 'settings-back' }, el('a', { href: '#/instance' }, '← Settings')));
  shell(id, main);
  // Loading state: shown synchronously, swapped in the same microtask when the
  // view + alerts settle so content never shifts vertically after first paint.
  const loading = loadingCard(view.title);
  main.append(loading);
  const alertsPromise = deploymentAlerts();
  let alertList = [];
  try {
    if ((id === 'instance' || LEGACY_INSTANCE_VIEWS.includes(id)) && !canView(id)) throw Object.assign(new Error('Permission required'), { status: 403 });
    [, alertList] = await Promise.all([view.render(main, params), alertsPromise]);
  } catch (err) {
    alertList = await alertsPromise;
    loading.remove();
    if (err.status === 401) {
      session = null;
      sessionCheckedAt = 0;
      await signInGate();
      return;
    }
    if (err.status === 403) {
      const suggestions = typeof defaultActionRegistry?.emptyStateSuggestions === 'function'
        ? defaultActionRegistry.emptyStateSuggestions(strictAccessContext(), { limit: 3 })
        : [];
      const fallbackLinks = suggestions.length
        ? suggestions.map((action) => el('a', { class: 'btn', href: resolveActionHref(action, strictAccessContext()) }, action.title))
        : [
            canView('approvals') ? el('a', { class: 'btn', href: '#/approvals' }, 'Go to Approvals') : null,
            canView('projects') ? el('a', { class: 'btn', href: '#/projects' }, 'Open Projects') : null,
          ].filter(Boolean);
      main.append(el('h1', {}, view.title),
        el('p', { class: 'sub' }, 'This section needs a permission your account does not have. An administrator can grant it.'),
        el('p', { class: 'home-state-actions' },
          taskHomeEnabled() ? el('a', { class: 'btn primary', href: '#/home' }, 'Back to Home') : null,
          ...fallbackLinks));
    } else {
      main.append(
        el('h1', {}, view.title),
        el('p', { class: 'sub' }, 'Something went wrong loading this view.'),
        el('p', {}, el('button', { class: 'primary', onclick: route }, 'Try again')),
        el('p', { class: 'muted mono', style: 'margin-top:8px;font-size:12px' }, err.message || ''));
    }
  }
  loading.remove();
  showAlertBanner(main, alertList);
  if (!main.isConnected) return;
  if (hasSettingsBack && !main.querySelector(':scope > .settings-back')) {
    const backEl = el('p', { class: 'settings-back' }, el('a', { href: '#/instance' }, '← Settings'));
    const bannerEl = main.querySelector(':scope > .alert-banner');
    if (bannerEl) bannerEl.after(backEl);
    else main.prepend(backEl);
  }
  document.title = `${view.title} · ${instanceName}`;
  // Focus the view heading and announce it, so keyboard/SR users re-orient after
  // a navigation (or a mutation-triggered re-render) instead of losing focus.
  // Keep focus when the view already restored focus intentionally (e.g. Back to Home).
  const alreadyFocusedInMain = document.activeElement && main.contains(document.activeElement) && document.activeElement !== main;
  const focusHeading = main.querySelector('[data-doc-anchor]') ?? main.querySelector('h1');
  if (focusHeading && !alreadyFocusedInMain) {
    focusHeading.setAttribute('tabindex', '-1'); focusHeading.focus();
    if (focusHeading.hasAttribute('data-doc-anchor')) focusHeading.scrollIntoView({ block: 'start' });
  }
  announce(`${view.title} loaded`);
}

// The tab favicon is the fixed Lolly mark — the green-and-white swirl, matching
// the open-source /info docs — declared in index.html. It is a PRODUCT icon, not
// brand chrome, so (unlike the brand logo/wordmark) it is deliberately NOT
// re-tinted per deployment or per theme: the console tab reads as Lolly wherever
// it runs. This just self-heals the icon link so a browser that cached an older
// data-URI favicon still lands on the served swirl; a no-op on a normal load.
function updateFavicon() {
  try {
    const href = '/admin/icons/icon-192.png';
    let link = document.querySelector('link[rel="icon"][type="image/png"]');
    if (!link) { link = document.createElement('link'); link.rel = 'icon'; link.type = 'image/png'; document.head.appendChild(link); }
    if (link.getAttribute('href') !== href) link.setAttribute('href', href);
  } catch { /* keep the static favicon */ }
}

// ── theme: light / dark / brand (mirrors the web shell). A single top-right
//    button cycles them; the choice persists. With no stored choice the console
//    follows the OS for light/dark (a pre-boot script in index.html applies any
//    stored pin before first paint); 'brand' is the pack-tinted chrome. ────────
const THEMES = ['light', 'dark', 'brand'];
const THEME_META = {
  light: { label: 'Light', icon: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"/>' },
  dark: { label: 'Dark', icon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z"/>' },
  brand: { label: 'Brand', icon: '<path d="M12 2.7l5.7 5.6a8 8 0 1 1-11.4 0z"/>' },
};
const THEME_KEY = 'lw-theme';

// Collapsible sidebar — persisted, applied as a [data-rail] attribute on <html>
// so CSS (not a re-render) shrinks the rail to icons at any width. A pre-boot
// inline script in index.html sets the attribute before first paint (no flash).
const RAIL_KEY = 'lw-rail-collapsed';
function railCollapsed() {
  try { return localStorage.getItem(RAIL_KEY) === '1'; } catch { return false; }
}
function applyRailState() {
  const c = railCollapsed();
  if (c) document.documentElement.setAttribute('data-rail', 'collapsed');
  else document.documentElement.removeAttribute('data-rail');
  for (const group of document.querySelectorAll('details.rail-group')) {
    if (c && !group.hasAttribute('data-expanded-before-collapse')) {
      group.dataset.expandedBeforeCollapse = String(group.open); group.open = true;
    } else if (!c && group.hasAttribute('data-expanded-before-collapse')) {
      group.open = group.dataset.expandedBeforeCollapse === 'true'; delete group.dataset.expandedBeforeCollapse;
    }
  }
  const b = document.getElementById('rail-toggle');
  if (b) {
    b.setAttribute('aria-expanded', String(!c));
    b.setAttribute('aria-label', c ? 'Expand sidebar' : 'Collapse sidebar');
    b.setAttribute('title', c ? 'Expand sidebar' : 'Collapse sidebar');
  }
}
function toggleRail() {
  const next = !railCollapsed();
  try { localStorage.setItem(RAIL_KEY, next ? '1' : '0'); } catch { /* private mode */ }
  runConsoleTransition(() => applyRailState());
  announce(next ? 'Sidebar collapsed' : 'Sidebar expanded');
}
function railToggleBtn() {
  return el('button', { id: 'rail-toggle', class: 'rail-toggle', type: 'button', 'aria-controls': 'rail-nav', onclick: toggleRail }, svgIcon('<path d="M15 18l-6-6 6-6"/>', '', '2'));
}

const LARGE_TEXT_KEY = 'lw-large-text';
function isLargeText() {
  if (document.documentElement.getAttribute('data-a11y-text') === 'large') return true;
  try { return localStorage.getItem(LARGE_TEXT_KEY) === '1'; } catch { return false; }
}
function syncLargeTextButton(btn) {
  if (!btn) return;
  const on = isLargeText();
  btn.setAttribute('aria-pressed', String(on));
  const label = on ? 'Large text: On. Switch to standard text size.' : 'Large text: Off. Switch to large text.';
  btn.setAttribute('aria-label', label);
  btn.setAttribute('title', label);
}
function setLargeText(on) {
  if (on) document.documentElement.setAttribute('data-a11y-text', 'large');
  else document.documentElement.removeAttribute('data-a11y-text');
  try { localStorage.setItem(LARGE_TEXT_KEY, on ? '1' : '0'); } catch { /* private mode */ }
  for (const btn of document.querySelectorAll('#a11y-text-toggle, .pub-nav button')) {
    if (btn.id === 'a11y-text-toggle' || btn.textContent === 'Aa') syncLargeTextButton(btn);
  }
  for (const table of document.querySelectorAll('.tbl-scroll')) table.dispatchEvent(new Event('console-panel-visible'));
}
function toggleLargeText() {
  const next = !isLargeText();
  setLargeText(next);
  announce(next ? 'Large text on' : 'Large text off');
}

const SETTINGS_DESC_BY_ID = new Map(SETTINGS_SECTIONS.flatMap((s) => s.items));
let spotlightController = null;

function spotlightTasks() {
  if (!session?.console || typeof defaultActionRegistry?.toSpotlightItems !== 'function') return [];
  return defaultActionRegistry.toSpotlightItems(strictAccessContext(), { navIcon });
}

function spotlightSections() {
  if (!session?.console) return [];
  const cur = consoleRoute(location.hash).id;
  const seen = new Set();
  const out = [];
  for (const group of NAV_GROUPS) {
    for (const id of group.ids) {
      if (seen.has(id) || !VIEWS[id] || VIEWS[id].hidden || !canView(id)) continue;
      seen.add(id);
      const isSetting = SETTINGS_ROUTES.includes(id);
      out.push({
        id,
        title: VIEWS[id].title,
        sub: SETTINGS_DESC_BY_ID.get(id) || (isSetting ? 'Settings' : group.title),
        keywords: `${group.title} ${NAV_TERMS[id] ?? ''}`,
        href: id === 'docs' ? resolveDocHref() : `#/${id}`,
        current: id === cur,
        badge: id === cur ? 'Current' : isSetting ? 'Settings' : group.title,
        icon: () => navIcon(id),
      });
    }
  }
  return out;
}

function spotlightActions() {
  const curTheme = activeTheme();
  const nextTheme = THEMES[(THEMES.indexOf(curTheme) + 1) % THEMES.length];
  const large = isLargeText();
  const items = [
    {
      title: `Switch theme to ${THEME_META[nextTheme].label}`,
      sub: `Current theme: ${THEME_META[curTheme].label}`,
      keywords: 'theme light dark brand appearance colour mode',
      badge: 'Theme',
      keepFocus: true,
      icon: () => svgIcon(THEME_META[nextTheme].icon, ''),
      run: cycleTheme,
    },
    {
      title: large ? 'Turn off Large text' : 'Turn on Large text',
      sub: 'Scale console typography and icons by 1.2x',
      keywords: 'accessibility large text font size zoom comfort a11y',
      badge: large ? 'On' : 'Off',
      keepFocus: true,
      run: toggleLargeText,
    },
  ];
  if (session?.console) {
    const collapsed = railCollapsed();
    items.push(
      {
        title: collapsed ? 'Expand sidebar' : 'Collapse sidebar',
        sub: 'Toggle left navigation labels',
        keywords: 'sidebar rail collapse expand layout',
        keepFocus: true,
        run: toggleRail,
      },
      {
        title: 'Open Lolly app',
        sub: 'Return to the creative workspace',
        keywords: 'lolly app gallery studio home',
        run: () => { location.href = lollyHref('/'); },
      },
    );
  }
  return items;
}

async function loadSpotlightDocs() {
  if (!session?.console || !canView('docs')) return [];
  const entries = typeof SPOTLIGHT_DOC_ENTRIES !== 'undefined' ? SPOTLIGHT_DOC_ENTRIES : [];
  return entries.map((d, idx) => ({
    kind: 'doc',
    title: d.title,
    sub: d.sub,
    keywords: `${d.slug} ${d.keywords} docs guide`,
    href: resolveDocHref(d.slug),
    badge: 'Doc',
    featured: idx < 4,
  }));
}

function ensureSpotlightMounted() {
  if (spotlightController || typeof mountConsoleSpotlight !== 'function') return spotlightController;
  spotlightController = mountConsoleSpotlight({
    el,
    getTasks: spotlightTasks,
    getSections: spotlightSections,
    getActions: spotlightActions,
    loadDocs: loadSpotlightDocs,
    onNavigate: (href) => {
      if (/^(?:https?:\/\/|\/)/.test(href)) { location.href = href; return; }
      location.hash = href;
    },
    reducedMotion: consoleReducedMotion,
  });
  return spotlightController;
}

function openSpotlight(initialQuery = '') {
  if (!session?.console) return;
  ensureSpotlightMounted()?.open(initialQuery);
}

function syncChromeToolsVisibility() {
  const bar = document.getElementById('chrome-tools');
  if (bar) bar.hidden = false;
  const searchBtn = document.getElementById('spotlight-toggle');
  if (searchBtn) searchBtn.hidden = !session?.console;
}

function storedTheme() {
  try { const t = localStorage.getItem(THEME_KEY); return THEMES.includes(t) ? t : null; } catch { return null; }
}
/** The theme actually painting now: an explicit pin, else the OS light/dark. */
function activeTheme() {
  const pin = document.documentElement.getAttribute('data-theme');
  if (THEMES.includes(pin)) return pin;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
/** Re-tint the favicon + the (non-media) theme-color meta from the live plane. */
function applyThemeChrome() {
  updateFavicon();
  try {
    const plane = getComputedStyle(document.documentElement).getPropertyValue('--plane').trim();
    let m = document.querySelector('meta[name="theme-color"]:not([media])');
    if (!m) { m = document.createElement('meta'); m.setAttribute('name', 'theme-color'); document.head.appendChild(m); }
    if (plane) m.setAttribute('content', plane);
  } catch { /* meta is a nicety — never block on it */ }
}
function syncThemeButton(btn) {
  const cur = activeTheme();
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  btn.querySelector('svg').innerHTML = THEME_META[cur].icon;
  btn.setAttribute('aria-label', `Theme: ${THEME_META[cur].label}. Switch to ${THEME_META[next].label}.`);
  btn.setAttribute('title', `Theme: ${THEME_META[cur].label}. Switch to ${THEME_META[next].label}.`);
}
function setTheme(name) {
  runConsoleTransition(() => {
    document.documentElement.setAttribute('data-theme', name);
    try { localStorage.setItem(THEME_KEY, name); } catch { /* private mode - session-only */ }
    const btn = document.getElementById('theme-toggle');
    if (btn) syncThemeButton(btn);
    applyThemeChrome();
  });
  const btn = document.getElementById('theme-toggle');
  if (btn && !consoleReducedMotion()) {
    btn.querySelector('svg')?.animate?.(
      [{ transform: 'rotate(-28deg) scale(0.86)' }, { transform: 'none' }],
      { duration: 220, easing: 'cubic-bezier(.22, 1, .36, 1)' },
    );
  }
}
function cycleTheme() {
  const next = THEMES[(THEMES.indexOf(activeTheme()) + 1) % THEMES.length];
  setTheme(next);
  announce(`${THEME_META[next].label} theme`);
}
function mountThemeToggle() {
  if (document.getElementById('theme-toggle')) return;
  if (isLargeText()) document.documentElement.setAttribute('data-a11y-text', 'large');
  const kbdHint = /Mac|iPhone|iPad/i.test(navigator?.platform ?? '') ? '\u2318K' : 'Ctrl+K';
  const searchBtn = el('button', {
    id: 'spotlight-toggle',
    class: 'btn--glass chrome-tool-btn chrome-tool-search',
    type: 'button',
    hidden: '',
    'aria-label': `Jump to section or docs (${kbdHint})`,
    title: `Jump to section or docs (${kbdHint})`,
    onclick: () => openSpotlight(),
  },
    svgIcon('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
    el('span', { class: 'chrome-tool-label' }, 'Jump'),
    el('kbd', { class: 'chrome-kbd' }, kbdHint),
  );
  const textBtn = el('button', {
    id: 'a11y-text-toggle',
    class: 'btn--glass chrome-tool-btn',
    type: 'button',
    onclick: toggleLargeText,
  }, 'Aa');
  syncLargeTextButton(textBtn);
  const btn = el('button', {
    id: 'theme-toggle',
    class: 'btn--glass theme-toggle',
    type: 'button',
    onclick: cycleTheme,
  }, svgIcon(''));
  const bar = el('div', { id: 'chrome-tools', class: 'chrome-tools', role: 'toolbar', 'aria-label': 'Console display and search controls' }, searchBtn, textBtn, btn);
  document.body.insertBefore(bar, $app); // before #app: global controls should not be the last tab stop on the page
  syncThemeButton(btn);
  syncChromeToolsVisibility();
  applyThemeChrome();
  // Keep the icon honest if the OS flips while the console is unpinned.
  try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!storedTheme()) syncThemeButton(btn); }); } catch { /* older browsers */ }
  window.addEventListener('storage', (event) => {
    if (event.key === LARGE_TEXT_KEY) setLargeText(event.newValue === '1');
  });
}

async function boot() {
  if (typeof globalThis !== 'undefined' && typeof globalThis.__LW_CONSOLE_PROBE__ === 'function') {
    globalThis.__LW_CONSOLE_PROBE__({
      consoleNavigation, renderProjectDetail, actSessionObj, actToolObj, actProjectObj,
      setReleaseSession: (value) => { session = value; },
    });
    return;
  }
  const healthPromise = api('/healthz').catch(() => null);
  const brandPromise = applyBrandChrome().catch(() => {});
  const configPromise = api('/api/auth/config').catch(() => null);
  const sessionPromise = api('/api/auth/session').then(
    (data) => ({ ok: true, data }),
    (error) => ({ ok: false, error }),
  );
  const [health, , cfg, sessResult] = await Promise.all([
    healthPromise, brandPromise, configPromise, sessionPromise,
  ]);
  if (health) {
    instanceName = health.name;
    if (typeof health.appUrl === 'string' && /^https?:\/\//.test(health.appUrl)) {
      lollyAppUrl = health.appUrl.replace(/\/+$/, '');
    }
    if (typeof health.docsBase === 'string' && health.docsBase) {
      applyDocsBase(health.docsBase);
    } else if (lollyAppUrl) {
      applyDocsBase(`${lollyAppUrl}/info`);
    }
    document.title = `${health.name} · Console`;
  }
  updateFavicon();
  mountThemeToggle();
  ensureSpotlightMounted();
  if (typeof installSpatialFocusNav === 'function') installSpatialFocusNav(window);
  applyRailState();
  window.addEventListener('resize', () => {
    for (const table of document.querySelectorAll('.tbl-scroll')) table.dispatchEvent(new Event('console-panel-visible'));
  });
  if (cfg) {
    authConfig = cfg;
    if (authConfig?.providerName) idpDisplayName = authConfig.providerName;
  }
  if (!sessResult.ok) {
    await signInGate();
    return;
  }
  session = sessResult.data;
  maybeRegisterBrandedServices(session);
  sessionCheckedAt = Date.now();
  if (session.kind !== 'member') {
    gate([el('p', { class: 'gate-lede' }, 'You’re here on a guest link. Sign in with your work account to manage the deployment.')]);
    return;
  }
  // Signed in: start route rendering while pack theming refines in parallel.
  window.addEventListener('hashchange', route);
  await Promise.all([
    route(),
    applyPackTheme().then(() => updateFavicon()).catch(() => {}),
  ]);
}

boot();
