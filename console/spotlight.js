// SPDX-License-Identifier: MPL-2.0
/**
 * Shared console human-factors primitives inherited from Lolly 1.2.5:
 *   - svgIcon: single SVG builder for chrome glyphs
 *   - wireCopyFeedback: tactile inline "Copied" confirmation + clipboard fallback
 *   - mountConsoleSpotlight: frosted command palette (Cmd/Ctrl+K and /) across
 *     permitted sections, deep Settings destinations, packaged docs, and actions
 *   - installSpatialFocusNav: Alt + Arrow 2D spatial keyboard focus jump
 */

export function svgIcon(paths, cls = 'nav-ico', strokeWidth = '1.75', doc = document) {
  const s = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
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

export function wireCopyFeedback(button, getValue, opts = {}) {
  const idleLabel = opts.idleLabel ?? button.textContent ?? 'Copy';
  const copiedLabel = opts.copiedLabel ?? 'Copied \u2713';
  const durationMs = opts.durationMs ?? 1600;
  let timer = null;
  const run = async () => {
    const text = typeof getValue === 'function' ? getValue() : String(getValue ?? '');
    if (!text) return false;
    try {
      const nav = opts.navigator ?? button?.ownerDocument?.defaultView?.navigator ?? (typeof navigator !== 'undefined' ? navigator : null);
      if (!nav?.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await nav.clipboard.writeText(text);
      clearTimeout(timer);
      button.textContent = copiedLabel;
      button.classList.add('is-copied');
      if (typeof opts.toast === 'function' && opts.message) opts.toast(opts.message);
      timer = setTimeout(() => {
        button.textContent = idleLabel;
        button.classList.remove('is-copied');
      }, durationMs);
      return true;
    } catch {
      opts.onFallback?.();
      return false;
    }
  };
  button.onclick = () => void run();
  return run;
}

const SEARCH_GLYPH = '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>';
const DOC_GLYPH = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/>';
const ACTION_GLYPH = '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>';

function isEditableElement(target) {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'INPUT') {
    const type = (target.type || 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'submit', 'reset'].includes(type);
  }
  return tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.closest('[contenteditable="true"]'));
}

export function mountConsoleSpotlight({
  el,
  getTasks,
  getSections,
  getActions,
  loadDocs,
  onNavigate,
  reducedMotion = () => false,
  win = window,
}) {
  const doc = win.document;
  const listId = 'lw-spotlight-list';
  const backdrop = el('div', { class: 'spotlight-backdrop', hidden: '' });
  const input = el('input', {
    type: 'text',
    class: 'spotlight-input',
    placeholder: 'Jump to section, setting, doc, or action…',
    'aria-label': 'Jump to section, setting, doc, or action',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': listId,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  input.classList.remove('field-input');

  const escBtn = el('button', {
    type: 'button',
    class: 'spotlight-esc-btn',
    'aria-label': 'Close command palette',
  }, 'ESC');
  const head = el('div', { class: 'spotlight-head' },
    el('span', { class: 'spotlight-head-icon' }, svgIcon(SEARCH_GLYPH, '', '1.8', doc)),
    input,
    escBtn,
  );
  const list = el('div', { id: listId, class: 'spotlight-list', role: 'listbox', 'aria-label': 'Command palette results' });
  const foot = el('div', { class: 'spotlight-foot' },
    el('span', { class: 'spotlight-foot-item' }, el('kbd', { class: 'spotlight-foot-kbd' }, '\u2191\u2193'), 'Navigate'),
    el('span', { class: 'spotlight-foot-item' }, el('kbd', { class: 'spotlight-foot-kbd' }, '\u21b5'), 'Open'),
    el('span', { class: 'spotlight-foot-item' }, el('kbd', { class: 'spotlight-foot-kbd' }, 'esc'), 'Close'),
  );
  const panel = el('div', {
    id: 'console-spotlight',
    class: 'spotlight-panel spotlight-panel--modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Jump to section or action',
    hidden: '',
  }, head, list, foot);

  doc.body.append(backdrop, panel);

  let isOpen = false;
  let opener = null;
  let activeIndex = 0;
  let flatOptions = [];
  let cachedDocs = null;
  let docsLoading = false;

  function scoreItem(query, item) {
    if (!query) return 1;
    const title = (item.title || '').toLowerCase();
    const sub = (item.sub || '').toLowerCase();
    const aliases = Array.isArray(item.aliases) ? item.aliases.map((a) => String(a).toLowerCase()) : [];
    const keywords = (item.keywords || '').toLowerCase();
    if (title === query || aliases.includes(query)) return 120;
    if (title.startsWith(query) || aliases.some((a) => a.startsWith(query))) return 95;
    const words = query.split(/\s+/).filter(Boolean);
    const haystack = `${title} ${aliases.join(' ')} ${sub} ${keywords}`;
    if (!words.every((w) => haystack.includes(w))) return 0;
    if (title.includes(query)) return 75;
    if (aliases.some((a) => a.includes(query))) return 65;
    if (keywords.includes(query)) return 55;
    return 35;
  }

  function syncActive(nextIndex) {
    if (!flatOptions.length) {
      activeIndex = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const total = flatOptions.length;
    activeIndex = ((nextIndex % total) + total) % total;
    for (let i = 0; i < total; i++) {
      const entry = flatOptions[i];
      const active = i === activeIndex;
      entry.node.classList.toggle('is-active', active);
      entry.node.setAttribute('aria-selected', String(active));
      if (active) {
        input.setAttribute('aria-activedescendant', entry.node.id);
        entry.node.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }

  function renderResults() {
    const query = input.value.trim().toLowerCase();
    const tasks = (getTasks?.() ?? [])
      .map((item) => ({ ...item, score: scoreItem(query, item) }))
      .filter((item) => item.score > 0);
    if (query) tasks.sort((a, b) => b.score - a.score);

    const sections = (getSections?.() ?? [])
      .map((item) => ({ ...item, score: scoreItem(query, item) }))
      .filter((item) => item.score > 0);
    if (query) sections.sort((a, b) => b.score - a.score);

    const actions = (getActions?.() ?? [])
      .map((item) => ({ ...item, score: scoreItem(query, item) }))
      .filter((item) => item.score > 0);
    if (query) actions.sort((a, b) => b.score - a.score);

    const docItems = Array.isArray(cachedDocs)
      ? cachedDocs
          .map((item) => ({ ...item, score: scoreItem(query, item) }))
          .filter((item) => (query ? item.score > 0 : item.featured))
      : [];
    if (query) docItems.sort((a, b) => b.score - a.score);

    const groups = [];
    if (tasks.length) groups.push({ label: 'Tasks', items: query ? tasks.slice(0, 10) : tasks.slice(0, 8) });
    if (sections.length) groups.push({ label: 'Sections & settings', items: query ? sections.slice(0, 12) : sections.slice(0, 10) });
    if (actions.length) groups.push({ label: 'Quick actions', items: actions });
    if (docItems.length) groups.push({ label: 'Documentation', items: docItems.slice(0, 8) });

    list.replaceChildren();
    flatOptions = [];
    let optSeq = 0;

    for (const group of groups) {
      list.append(el('div', { class: 'spotlight-group-label' }, group.label));
      for (const item of group.items) {
        const optId = `lw-spot-opt-${++optSeq}`;
        const index = flatOptions.length;
        const iconNode = typeof item.icon === 'function'
          ? item.icon()
          : svgIcon(item.kind === 'doc' ? DOC_GLYPH : ACTION_GLYPH, '', '1.75', doc);
        const row = el('div', {
          id: optId,
          class: `spotlight-opt${item.current ? ' spotlight-opt--own' : ''}`,
          role: 'option',
          'aria-selected': 'false',
          onmouseenter: () => syncActive(index),
          onclick: () => activate(index),
        },
          el('span', { class: 'spotlight-opt-icon' }, iconNode),
          el('span', { class: 'spotlight-opt-text' },
            el('span', { class: 'spotlight-opt-title' }, item.title),
            item.sub ? el('span', { class: 'spotlight-opt-sub' }, item.sub) : null,
          ),
          item.badge ? el('span', { class: 'spotlight-opt-badge' }, item.badge) : null,
        );
        flatOptions.push({ node: row, item });
        list.append(row);
      }
    }

    if (!flatOptions.length) {
      list.append(el('div', { class: 'spotlight-empty', role: 'status' },
        docsLoading ? 'Searching sections and loading documentation…' : 'No matching sections, docs, or actions.'));
    }

    list.style.maxHeight = `${Math.max(220, Math.min(440, Math.floor((win.innerHeight || 760) * 0.56)))}px`;
    syncActive(0);
  }

  function activate(index) {
    const chosen = flatOptions[index]?.item;
    if (!chosen) return;
    close({ restoreFocus: Boolean(chosen.keepFocus) });
    if (typeof chosen.run === 'function') chosen.run();
    else if (chosen.href) onNavigate?.(chosen.href);
  }

  function ensureDocsLoaded() {
    if (cachedDocs !== null || docsLoading || typeof loadDocs !== 'function') return;
    docsLoading = true;
    Promise.resolve(loadDocs())
      .then((items) => { cachedDocs = Array.isArray(items) ? items : []; })
      .catch(() => { cachedDocs = []; })
      .finally(() => {
        docsLoading = false;
        if (isOpen) renderResults();
      });
  }

  function open(initialQuery = '') {
    if (!isOpen) opener = doc.activeElement;
    isOpen = true;
    backdrop.hidden = false;
    panel.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    if (!reducedMotion()) panel.classList.add('spotlight-anim');
    else panel.classList.remove('spotlight-anim');
    input.value = initialQuery;
    ensureDocsLoaded();
    renderResults();
    input.focus();
    input.select?.();
  }

  function close({ restoreFocus = true } = {}) {
    if (!isOpen) return;
    isOpen = false;
    backdrop.hidden = true;
    panel.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    if (restoreFocus && opener && typeof opener.focus === 'function' && opener.isConnected) {
      opener.focus();
    }
    opener = null;
  }

  // Back or Forward moves the page underneath, so the palette goes with the page it opened over.
  win.addEventListener('hashchange', () => close({ restoreFocus: false }));
  backdrop.addEventListener('click', () => close());
  escBtn.addEventListener('click', () => close());
  input.addEventListener('input', renderResults);
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      syncActive(activeIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      syncActive(activeIndex - 1);
    } else if (event.key === 'Home' && event.altKey) {
      event.preventDefault();
      syncActive(0);
    } else if (event.key === 'End' && event.altKey) {
      event.preventDefault();
      syncActive(flatOptions.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      activate(activeIndex);
    }
  });

  win.addEventListener('keydown', (event) => {
    const key = (event.key || '').toLowerCase();
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === 'k') {
      event.preventDefault();
      if (isOpen) close();
      else open();
      return;
    }
    if (!isOpen && event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (isEditableElement(event.target) || doc.querySelector('dialog[open]')) return;
      event.preventDefault();
      open();
    }
  });

  return { open, close, isOpen: () => isOpen, panel, input };
}

const SPATIAL_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function isVisibleControl(node, win) {
  if (!node || node.hidden || node.closest('[hidden]')) return false;
  const closedDetails = node.closest('details:not([open])');
  if (closedDetails && node.tagName !== 'SUMMARY' && !closedDetails.querySelector(':scope > summary')?.contains(node)) {
    return false;
  }
  const style = win.getComputedStyle?.(node);
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  const rect = node.getBoundingClientRect?.();
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

export function moveFocusSpatially(direction, win = window) {
  const doc = win.document;
  const openDialog = doc.querySelector('dialog[open], #console-spotlight:not([hidden])');
  const scope = openDialog || doc.body;
  const candidates = [...scope.querySelectorAll(SPATIAL_SELECTOR)].filter((n) => isVisibleControl(n, win));
  if (!candidates.length) return null;

  const current = doc.activeElement;
  if (!current || current === doc.body || !scope.contains(current) || !current.getBoundingClientRect) {
    candidates[0].focus();
    return candidates[0];
  }

  const from = current.getBoundingClientRect();
  const cx = from.left + from.width / 2;
  const cy = from.top + from.height / 2;

  let best = null;
  let bestScore = Infinity;

  for (const candidate of candidates) {
    if (candidate === current) continue;
    const r = candidate.getBoundingClientRect();
    const tx = r.left + r.width / 2;
    const ty = r.top + r.height / 2;
    const dx = tx - cx;
    const dy = ty - cy;

    let primary = 0;
    let ortho = 0;
    if (direction === 'ArrowRight') { primary = dx; ortho = Math.abs(dy); }
    else if (direction === 'ArrowLeft') { primary = -dx; ortho = Math.abs(dy); }
    else if (direction === 'ArrowDown') { primary = dy; ortho = Math.abs(dx); }
    else if (direction === 'ArrowUp') { primary = -dy; ortho = Math.abs(dx); }
    else return null;

    if (primary <= 2) continue;
    const score = primary + ortho * 2.35;
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  if (best) {
    best.focus();
    best.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  return best;
}

export function installSpatialFocusNav(win = window) {
  win.addEventListener('keydown', (event) => {
    if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    if (isEditableElement(event.target)) return;
    const moved = moveFocusSpatially(event.key, win);
    if (moved) event.preventDefault();
  });
}
