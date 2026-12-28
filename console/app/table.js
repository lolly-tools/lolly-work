/** The shared table, its filters, sorting and bulk actions. */
import { compareValues } from '../table-sort.js';
import { $tip, announce, el, fmt, when } from './page.js';
import { navIcon } from '../app.js';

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

export function dataTable(cols, rows, opts = {}) {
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
      // A spreadsheet runs a cell that starts like a formula, and names and titles come
      // from anyone. Such a cell is kept as text, as the usage report does. Plain
      // numbers stay numbers.
      const esc = (raw) => {
        const s = /^[=+\-@\t\r]/.test(raw) && !/^[-+]?[\d.,]*%?$/.test(raw) ? `'${raw}` : raw;
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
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
export const errSpan = () => el('span', { class: 'form-err', role: 'status' });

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

export function helpTip(docOrText, textOrLabel = '', maybeLabel = '') {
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

export function headingWithTip(docOrTag, tagOrTitle, titleOrTip, tipOrAttrs = '', maybeAttrs = {}) {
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
export let _fieldSeq = 0;
/** Other console files count through here: an import is read-only. */
export function nextFieldSeq() { return ++_fieldSeq; }
export function field(labelText, control, attrs = {}, tipText = '') {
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
export function numCell(value, formatted) {
  return el('td', { class: 'num', 'data-sort': Number.isFinite(value) ? String(value) : '' }, formatted ?? fmt(value));
}
export function whenCell(iso) {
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
export function armConfirmButton(attrs, idleLabel, armedLabel, onConfirm) {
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
export function loadingCard(label) {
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
export function showTip(evt, html) {
  _tipPending = { clientX: evt.clientX, clientY: evt.clientY, html };
  if (typeof requestAnimationFrame !== 'function') {
    paintTip();
    return;
  }
  if (!_tipFrame) _tipFrame = requestAnimationFrame(paintTip);
}
export const hideTip = () => {
  _tipPending = null;
  if (_tipFrame && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(_tipFrame);
    _tipFrame = 0;
  }
  if ($tip) $tip.hidden = true;
};
