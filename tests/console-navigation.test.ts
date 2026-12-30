// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { docsHref, setDocsBase, SPOTLIGHT_DOC_ENTRIES } from '../console/docs-links.js';
import { readConsoleSource } from './console-source.ts';
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const source = readConsoleSource()
  .replace(/^import .*;$/gm, '').replace(/\nboot\(\);\s*$/, '');

function page() {
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', { url: 'https://work.test/admin#/users', runScripts: 'outside-only' });
  const w = dom.window;
  setDocsBase('/info');
  w.docsHref = docsHref;
  w.setDocsBase = setDocsBase;
  w.SPOTLIGHT_DOC_ENTRIES = SPOTLIGHT_DOC_ENTRIES;
  w.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
  w.eval(`${source}\nwindow.helpers = { consoleNavigation, consoleRoute, viewInstance, viewBrandPages, viewOverview, viewDocs, applyRailState, views: VIEWS, route, setEditor: e => { activeToolPolicyEditor = e; renderedRouteHash = location.hash; }, sectionTabs, el, setSession: s => { session = s; } };`);
  return { dom, w, helpers: w.helpers };
}

test('task navigation and its mobile picker expose only permitted sections; search finds direct provider access', async () => {
  const p = page();
  try {
    const views = Object.fromEntries(Object.keys(p.helpers.views).map(id => [id, ['users', 'providers'].includes(id)]));
    p.helpers.setSession({ console: { views, actions: [] } });
    const nav = p.helpers.consoleNavigation('users'); p.w.document.body.append(nav);
    assert.deepEqual([...nav.querySelectorAll('a')].map((a: any) => a.textContent), ['People', 'Asset sources']);
    assert.deepEqual([...nav.querySelectorAll('option')].map((o: any) => o.value), ['users', 'providers']);
    assert.equal(nav.querySelector('[aria-current=page]').textContent, 'People');
    const search = nav.querySelector('input');
    search.value = 'assets'; search.dispatchEvent(new p.w.Event('input'));
    assert.equal(nav.querySelector('a[href="#/users"]').hidden, true);
    assert.equal(nav.querySelector('a[href="#/providers"]').hidden, false, 'a task-group name also matches its sections');
    const navigated = new Promise<void>(resolve => {
      p.w.addEventListener('hashchange', () => resolve(), { once: true });
    });
    search.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Enter' }));
    await navigated;
    assert.equal(p.w.location.hash, '#/providers');
    search.value = 'no such section'; search.dispatchEvent(new p.w.Event('input'));
    assert.equal(nav.querySelector('.nav-empty').hidden, false);
    search.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(search.value, '');
    assert.equal(nav.querySelector('.nav-empty').hidden, true);
    assert.equal(nav.querySelector('a[href="#/users"]').hidden, false);
  } finally { p.dom.window.close(); }
});

test('task panels keep edited controls and selection; keyboard activation and counts remain accessible', () => {
  const p = page();
  try {
    const input = p.helpers.el('input', { value: 'Unsaved draft' });
    const check = p.helpers.el('input', { type: 'checkbox', checked: 'checked' });
    const tabs = p.helpers.sectionTabs('Accounts', [
      { id: 'directory', label: 'Directory', content: input },
      { id: 'requests', label: 'Requests', content: check, count: 2 },
    ]);
    p.w.document.body.append(tabs.element);
    const buttons = [...tabs.element.querySelectorAll('[role=tab]')] as any[];
    input.value = 'Changed draft';
    buttons[0].dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));
    assert.equal(p.w.document.activeElement, buttons[1]);
    assert.equal(buttons[1].getAttribute('aria-selected'), 'true');
    assert.equal(tabs.element.querySelector('#accounts-directory').hidden, true);
    assert.equal(check.checked, true);
    tabs.setCount('requests', 1); assert.equal(buttons[1].textContent, 'Requests 1');
    tabs.setCount('requests', 0); assert.equal(buttons[1].querySelector('.tab-count').hidden, true);
    buttons[1].dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Home', cancelable: true }));
    assert.equal(p.w.document.activeElement, buttons[0]);
    assert.equal(input.value, 'Changed draft');
    assert.equal(buttons[0].getAttribute('aria-controls'), 'accounts-directory');
    assert.equal(tabs.element.querySelector('#accounts-directory').getAttribute('aria-labelledby'), buttons[0].id);
  } finally { p.dom.window.close(); }
});


test('console Docs navigation links to /info/ on combined installs and https://lolly.tools/info/ when standalone', () => {
  const p = page();
  try {
    const views = Object.fromEntries(Object.keys(p.helpers.views).map(id => [id, ['overview', 'docs'].includes(id)]));
    p.helpers.setSession({ console: { views, actions: [] } });
    const combinedNav = p.helpers.consoleNavigation('overview');
    const combinedDocs = [...combinedNav.querySelectorAll('a')].find((a: any) => a.textContent === 'Docs');
    assert.equal(combinedDocs.getAttribute('href'), '/info/');

    setDocsBase('https://lolly.tools/info');
    const standaloneNav = p.helpers.consoleNavigation('overview');
    const standaloneDocs = [...standaloneNav.querySelectorAll('a')].find((a: any) => a.textContent === 'Docs');
    assert.equal(standaloneDocs.getAttribute('href'), 'https://lolly.tools/info/');
  } finally {
    setDocsBase('/info');
    p.dom.window.close();
  }
});

test('settings bookmarks resolve to one page and preserve unrelated query parameters', () => {
  const p = page();
  try {
    for (const id of ['tools', 'catalog', 'providers', 'design', 'brand-pages', 'flags', 'injectables', 'limits']) {
      const route = p.helpers.consoleRoute(`#/instance?tab=${id}&focus=example`);
      assert.equal(route.id, id);
      assert.equal(route.params.get('focus'), 'example');
      assert.equal(route.params.has('tab'), false);
      assert.equal(typeof p.helpers.views[route.id].render, 'function');
    }
    assert.equal(p.helpers.consoleRoute('#/instance?tab=unknown').id, 'instance');
    assert.equal(p.helpers.consoleRoute('#/users?tab=requests').params.get('tab'), 'requests');
  } finally { p.dom.window.close(); }
});

test('settings show only permitted tasks and give each task a direct destination', async () => {
  const p = page();
  try {
    p.helpers.setSession({ console: { views: Object.fromEntries(Object.keys(p.helpers.views).map(id => [id, ['design', 'tokens'].includes(id)])) } });
    const main = p.w.document.getElementById('app');
    await p.helpers.viewInstance(main, new URLSearchParams());
    assert.equal(main.querySelectorAll('h1').length, 1);
    assert.equal(main.querySelector('h1').textContent, 'Settings');
    assert.deepEqual([...main.querySelectorAll('a')].map((a: any) => a.getAttribute('href')), ['#/design', '#/tokens']);
    assert.equal(main.querySelectorAll('[role=tab]').length, 0);
    assert.equal(main.querySelectorAll('.settings-section').length, 2);
  } finally { p.dom.window.close(); }
});

test('search reveals secondary settings, restores disclosures and keeps the active monitoring section open', () => {
  const p = page();
  try {
    const nav = p.helpers.consoleNavigation('fleet'); p.w.document.body.append(nav);
    const monitoring = nav.querySelector('details[aria-label="Monitoring"]');
    const administration = nav.querySelector('details[aria-label="Administration"]');
    assert.equal(monitoring.open, true);
    assert.equal(administration.open, false);
    assert.equal(nav.querySelector('[aria-current=page]').textContent, 'Connected apps');
    const search = nav.querySelector('input');
    search.value = 'scim'; search.dispatchEvent(new p.w.Event('input'));
    const tokens = nav.querySelector('a[href="#/tokens"]');
    assert.equal(tokens.hidden, false); assert.equal(tokens.parentElement.hidden, false);
    assert.equal(monitoring.open, false);
    search.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(tokens.parentElement.hidden, true);
    assert.equal(monitoring.open, true); assert.equal(administration.open, false);
    p.w.localStorage.setItem('lw-rail-collapsed', '1'); p.helpers.applyRailState();
    assert.equal(administration.open, true, 'the icon rail exposes secondary destinations');
    p.w.localStorage.removeItem('lw-rail-collapsed'); p.helpers.applyRailState();
    assert.equal(administration.open, false); assert.equal(monitoring.open, true);
  } finally { p.dom.window.close(); }
});

test('overview actions respect permissions, requests open their queue and missing links do not look like zero', async () => {
  const p = page();
  try {
    p.helpers.setSession({ console: { views: { fleet: false, users: true, links: true, audit: false, agents: false, catalog: false, design: false, approvals: true }, actions: [] } });
    const called: string[] = [];
    p.w.fetch = async (url: string) => {
      called.push(url);
      const data = url === '/api/v1/telemetry/summary' ? { days: [{ date: '2026-11-10', events: 3, exports: 1, users: 1 }], totals: { activeUsers: 1 }, topTools: [], formats: [] }
        : url === '/api/v1/access-requests?status=open' ? { requests: [{ id: 'ask' }] }
        : url === '/api/v1/approvals' ? { approvals: [] } : null;
      return { ok: data !== null, status: data ? 200 : 503, json: async () => data, text: async () => 'Unavailable' };
    };
    const main = p.w.document.getElementById('app'); await p.helpers.viewOverview(main);
    assert.deepEqual([...main.querySelectorAll('.quick-actions a')].map((a: any) => a.textContent), ['Review approvals']);
    assert.equal(main.querySelector('.needs-link').getAttribute('href'), '#/users?tab=requests');
    assert.match(main.textContent, /Live share links nowUnavailable/);
    assert.equal(main.querySelector('.zero-banner'), null);
    assert.ok(!called.some(path => /fleet|audit|agents/.test(path)));
    const details = [...main.querySelectorAll('details.overview-detail')];
    assert.equal(details[0].open, true, 'Usage and exports opens by default to match the hero preview');
    assert.ok(details.slice(1).every((d: any) => !d.open), 'secondary analytics remain collapsed by default');
  } finally { p.dom.window.close(); }
});

test('following a legacy settings bookmark still asks before discarding a draft', async () => {
  const p = page();
  try {
    let asked = false; let disposed = false;
    p.helpers.setEditor({ isDirty: () => true, isBusy: () => false, dispose: () => { disposed = true; }, requestDiscard: () => { asked = true; } });
    p.w.history.replaceState(null, '', '#/instance?tab=design');
    await p.helpers.route();
    assert.equal(asked, true); assert.equal(disposed, false);
    assert.equal(p.w.location.hash, '#/users');
  } finally { p.dom.window.close(); }
});


test('brand pages keep a page heading when publication is disabled', async () => {
  const p = page();
  try {
    p.w.fetch = async () => ({ ok: false, status: 404, json: async () => ({ error: { message: 'Disabled' } }) });
    const main = p.w.document.getElementById('app'); await p.helpers.viewBrandPages(main);
    assert.equal(main.querySelectorAll('h1').length, 1);
    assert.equal(main.querySelector('h1').textContent, 'Brand pages');
    assert.match(main.textContent, /Brand pages are off/);
  } finally { p.dom.window.close(); }
});

test('section tabs track the active button with a transform indicator and respect reduced motion', async () => {
  const p = page();
  try {
    let reduced = false;
    p.w.matchMedia = (q: string) => ({ matches: q.includes('prefers-reduced-motion: reduce') ? reduced : false });
    const tabs = p.helpers.sectionTabs('Accounts', [
      { id: 'directory', label: 'Directory', content: p.helpers.el('div', {}, 'Dir') },
      { id: 'requests', label: 'Requests', content: p.helpers.el('div', {}, 'Req') },
    ]);
    p.w.document.body.append(tabs.element);
    const indicator = tabs.element.querySelector('.section-tabs-indicator');
    assert.ok(indicator, 'tablist renders an indicator element');
    assert.equal(indicator.getAttribute('aria-hidden'), 'true');
    assert.equal(indicator.style.opacity, '0', 'jsdom zero-width buttons keep the indicator hidden');

    const [first, second] = [...tabs.element.querySelectorAll('[role=tab]')] as any[];
    Object.defineProperties(first, { offsetLeft: { value: 0 }, offsetTop: { value: 0 }, offsetWidth: { value: 100 }, offsetHeight: { value: 36 } });
    Object.defineProperties(second, { offsetLeft: { value: 110 }, offsetTop: { value: 0 }, offsetWidth: { value: 120 }, offsetHeight: { value: 36 } });

    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(indicator.style.opacity, '1');
    assert.equal(indicator.classList.contains('is-ready'), false, 'initial placement snaps without sliding');
    assert.equal(indicator.style.transform, 'translate3d(10px, 39px, 0px) scaleX(80)');

    second.click();
    assert.equal(indicator.classList.contains('is-ready'), true, 'subsequent switch enables smooth glide');
    assert.equal(indicator.style.transform, 'translate3d(120px, 39px, 0px) scaleX(100)');

    reduced = true;
    first.click();
    assert.equal(indicator.classList.contains('is-ready'), false, 'reduced motion disables indicator glide');
    assert.equal(indicator.style.transform, 'translate3d(10px, 39px, 0px) scaleX(80)');
  } finally { p.dom.window.close(); }
});
