// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mountConsoleSpotlight, installSpatialFocusNav } from '../console/spotlight.js';
import { renderFirstExperienceView } from '../console/first-experience.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeDomHelper(doc: any) {
  return function el(tag: string, attrs: Record<string, unknown> = {}, ...children: unknown[]) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined) continue;
      if (k === 'class') node.setAttribute('class', String(v));
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, String(v));
    }
    if (tag === 'input') {
      if (node.type === 'checkbox') node.classList.add('field-check');
      else if (node.type === 'radio') node.classList.add('field-radio');
      else if (!['hidden', 'range', 'color', 'file', 'submit', 'button'].includes(node.type)) node.classList.add('field-input');
    } else if (tag === 'textarea') node.classList.add('field-input');
    else if (tag === 'select') node.classList.add('field-select');
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(typeof c === 'object' ? c : doc.createTextNode(String(c)));
    }
    return node;
  };
}

test('shell-controls.css and landing.css inherit Lolly 1.2.5 components without duplicate primitives', () => {
  const controlsCss = readFileSync(new URL('../console/shell-controls.css', import.meta.url), 'utf8');
  const stylesCss = readFileSync(new URL('../console/styles.css', import.meta.url), 'utf8');
  const landingCss = readFileSync(new URL('../console/landing.css', import.meta.url), 'utf8');

  assert.match(controlsCss, /--ui-liquid-glass-blur:/, 'Liquid Glass tokens inherited');
  assert.match(controlsCss, /\.btn--glass \{/, 'Glass pill primitive inherited');
  assert.match(controlsCss, /\.close-btn \{/, 'Shared close button primitive inherited');
  assert.match(controlsCss, /\.chip--status \{/, 'Chip variants inherited');
  assert.match(controlsCss, /\.card--sub \{/, 'Nested sub-card surface inherited');
  assert.match(controlsCss, /:where\(summary\)::after \{/, 'Scaled disclosure chevron inherited');
  assert.match(controlsCss, /\.modal \{/, 'Dialog modal chrome inherited');
  assert.match(controlsCss, /\.spotlight-panel--modal \{/, 'Spotlight command palette chrome inherited');
  assert.match(controlsCss, /html\[data-a11y-text="large"\] \{/, 'Large text scale multiplier inherited');
  assert.match(controlsCss, /@keyframes lolly-focus-snap \{/, '1.2.5 spring focus snap inherited');

  assert.match(landingCss, /@import url\('\.\/shell-controls\.css'\);/, 'landing shares shell-controls.css');
  assert.doesNotMatch(landingCss, /--field-chevron/, 'landing no longer duplicates .field-select');
  assert.doesNotMatch(stylesCss, /var\(--mono\)/, 'fixed broken --mono reference in calendar feed box');
  assert.doesNotMatch(stylesCss, /^summary::after \{/m, 'styles.css no longer duplicates summary disclosure arrow');
});

test('Spotlight command palette opens on Cmd/Ctrl+K and /, filters sections, settings, actions and docs, and restores focus', async () => {
  const dom = new JSDOM('<!doctype html><html><body><button id="opener" type="button">Menu</button><input id="plain" type="text"></body></html>', {
    url: 'https://work.test/admin#/overview',
  });
  const win = dom.window;
  const doc = win.document;
  const el = makeDomHelper(doc);

  try {
    let navigatedTo = '';
    let toggledLarge = 0;
    const spotlight = mountConsoleSpotlight({
      el,
      win,
      getSections: () => [
        { id: 'overview', title: 'Overview', sub: 'Workspace', keywords: 'dashboard', href: '#/overview', current: true, badge: 'Current' },
        { id: 'campaigns', title: 'Campaigns', sub: 'Workspace', keywords: 'calendar social ics bluesky', href: '#/campaigns', badge: 'Workspace' },
        { id: 'first-use', title: 'First-use experience', sub: 'Choose starting theme and shelves', keywords: 'welcome onboarding', href: '#/first-use', badge: 'Settings' },
      ],
      getActions: () => [
        { title: 'Turn on Large text', sub: 'Scale console typography by 1.2x', keywords: 'accessibility large text a11y', badge: 'Off', keepFocus: true, run: () => { toggledLarge++; } },
      ],
      loadDocs: async () => [
        { kind: 'doc', title: 'Platform deployment', sub: 'Deploy & operate', keywords: 'kubernetes rancher helm', href: '/info/operate/platform-deployment.html', badge: 'Doc', featured: true },
      ],
      onNavigate: (href: string) => { navigatedTo = href; },
    });

    const opener = doc.getElementById('opener');
    opener.focus();

    // "/" outside editable inputs opens Spotlight
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    assert.equal(spotlight.isOpen(), true);
    await new Promise((r) => setTimeout(r, 10));

    // Filter by keyword ("bluesky" -> Campaigns)
    spotlight.input.value = 'bluesky';
    spotlight.input.dispatchEvent(new win.Event('input', { bubbles: true }));
    const opts = [...spotlight.panel.querySelectorAll('.spotlight-opt')];
    assert.equal(opts.length, 1);
    assert.match(String(opts[0]?.textContent ?? ''), /Campaigns/);

    // Enter activates highlighted result
    spotlight.panel.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert.equal(navigatedTo, '#/campaigns');
    assert.equal(spotlight.isOpen(), false);

    // "/" inside an editable input is ignored, while Cmd+K opens Spotlight
    const plainInput = doc.getElementById('plain');
    plainInput.focus();
    plainInput.dispatchEvent(new win.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    assert.equal(spotlight.isOpen(), false);

    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }));
    assert.equal(spotlight.isOpen(), true);

    // Filter docs ("helm" -> Platform deployment) and close with Escape restoring focus
    spotlight.input.value = 'helm';
    spotlight.input.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.match(String(spotlight.panel.textContent ?? ''), /Platform deployment/);

    spotlight.panel.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(spotlight.isOpen(), false);
    assert.equal(doc.activeElement, plainInput);

    // Quick action invocation
    spotlight.open('large text');
    spotlight.panel.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert.equal(toggledLarge, 1);
  } finally {
    win.close();
  }
});

test('Alt + Arrow 2D spatial focus jumps across laid-out controls and skips editable fields', () => {
  const dom = new JSDOM('<!doctype html><html><body><button id="tl">Top Left</button><button id="tr">Top Right</button><button id="bl">Bottom Left</button><input id="ed" type="text"></body></html>');
  const win = dom.window;
  const doc = win.document;

  const rect = (left: number, top: number, width = 100, height = 36) => () => ({
    left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}),
  });

  const tl = doc.getElementById('tl');
  const tr = doc.getElementById('tr');
  const bl = doc.getElementById('bl');
  const ed = doc.getElementById('ed');
  tl.getBoundingClientRect = rect(20, 20);
  tr.getBoundingClientRect = rect(180, 20);
  bl.getBoundingClientRect = rect(20, 100);
  ed.getBoundingClientRect = rect(180, 100);

  try {
    installSpatialFocusNav(win);
    tl.focus();

    tl.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, tr);

    tr.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, tl);

    tl.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, bl);

    // Inside a text input, Alt+ArrowLeft is left alone for native word-cursor movement
    ed.focus();
    ed.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, ed);
  } finally {
    win.close();
  }
});

test('First-use experience sticky save bar supports Discard, Cmd/Ctrl+S save, and route-leave protection', async () => {
  const dom = new JSDOM('<!doctype html><html><body><main id="app"></main></body></html>', { url: 'https://work.test/admin#/first-use' });
  const win = dom.window;
  const doc = win.document;
  const main = doc.getElementById('app')!;

  function el(tag: string, attrs: Record<string, unknown> = {}, ...kids: unknown[]) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined) continue;
      if (k.startsWith('on') && typeof v === 'function') (node as Record<string, unknown>)[k] = v;
      else node.setAttribute(k, String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(typeof kid === 'object' ? kid : doc.createTextNode(String(kid)));
    }
    return node;
  }

  let puts = 0;
  const api = async (_path: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
    if (opts?.method === 'PUT') {
      puts++;
      return { policy: opts.body };
    }
    return { policy: null, catalogTools: [], utilityItems: [] };
  };

  try {
    const handle = await renderFirstExperienceView(main, { el, api, toast: () => {}, canEdit: true });
    assert.equal(handle.isDirty(), false);
    const saveBar = doc.querySelector('.save-bar')!;
    assert.ok(saveBar);
    assert.equal(saveBar.classList.contains('is-dirty'), false);

    // Edit theme policy -> save bar enters dirty state and reveals Discard changes
    const themePolicy = doc.querySelector('select[aria-label="Theme policy"]');
    themePolicy.value = 'locked';
    themePolicy.dispatchEvent(new win.Event('change'));
    assert.equal(handle.isDirty(), true);
    assert.equal(saveBar.classList.contains('is-dirty'), true);

    // Route-leave guard prompts before discarding
    let left = false;
    handle.requestDiscard(() => { left = true; });
    assert.equal(left, false);
    assert.match(String(doc.querySelector('.policy-discard')?.textContent ?? ''), /unsaved changes/i);

    // Discard button reverts edits cleanly
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const discardBtn = [...doc.querySelectorAll('button')].find((b: any) => b.textContent === 'Discard changes');
    assert.equal(discardBtn.hidden, false);
    discardBtn.click();
    assert.equal(handle.isDirty(), false);
    assert.equal(saveBar.classList.contains('is-dirty'), false);

    // Re-edit and save via Ctrl+S keyboard shortcut
    themePolicy.value = 'default';
    themePolicy.dispatchEvent(new win.Event('change'));
    assert.equal(handle.isDirty(), true);
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(puts, 1);
    assert.equal(handle.isDirty(), false);
    handle.dispose();
  } finally {
    win.close();
  }
});
