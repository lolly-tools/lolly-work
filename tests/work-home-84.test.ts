// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 84 ("One task on the first visit to Lolly Work") unit and integration tests.
 *
 * Covers:
 *   - Permission filtering across delegated administrator, reviewer, support-only,
 *     full operator and ordinary member (zero leakage of hidden scopes/counts)
 *   - Reaching the first question within two interactions, target disambiguation
 *     (display name, programme, organisation), multi-step progress, Back/Cancel
 *   - Deep-link precedence and independent rollback of the Home layout
 *   - Loading, offline, unavailable, server-403, empty instance and no-matches
 *     states without ever showing a false reassuring zero
 *   - Shared action directory parity across Home, Jump (spotlight.js) and empty
 *     states, operator pinned actions, expandable service health, and Plan 85-90
 *     extensibility without editing console/app.js
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { workHttp } from './work-http.ts';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { consoleAccess } from '../server/src/setup/console-access.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import type { Grant, PrincipalCtx } from '../server/src/rbac/evaluate.ts';
import {
  BUILTIN_ACTIONS,
  createActionRegistry,
  type ActionAccessContext,
} from '../console/action-directory.js';
import {
  HOME_LAYOUT_KEY,
  describeCurrentRole,
  isTaskHomeEnabled,
  registerTaskSourceLoader,
  renderHomeTasksView,
  unregisterTaskSourceLoader,
} from '../console/home-tasks.js';
import { mountConsoleSpotlight } from '../console/spotlight.js';
import { readConsoleSource } from './console-source.ts';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeEl(doc: any) {
  return function el(tag: string, attrs: Record<string, unknown> = {}, ...children: unknown[]) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined) continue;
      if (k === 'class') node.setAttribute('class', String(v));
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(typeof c === 'object' ? c : doc.createTextNode(String(c)));
    }
    return node;
  };
}

function makeSession(principal: PrincipalCtx, grants: Grant[] = [], email = 'person@harbour.test') {
  const access = consoleAccess(principal, grants);
  return {
    kind: 'member',
    user: { sub: principal.userId || email, email, groups: principal.groups, role: principal.role },
    console: access,
  };
}

function flush(ms = 20) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function makeHarness(opts: {
  session: ActionAccessContext['session'];
  hash?: string;
  api?: (path: string, init?: Record<string, unknown>) => Promise<unknown>;
  onLine?: boolean;
  instanceName?: string;
}) {
  const dom = new JSDOM('<!doctype html><html><body><main id="main"></main></body></html>', {
    url: `https://work.test/admin${opts.hash ?? '#/home'}`,
  });
  const win = dom.window;
  const doc = win.document;
  const main = doc.getElementById('main')!;
  const el = makeEl(doc);
  const copied: string[] = [];
  const announced: string[] = [];
  const toasts: string[] = [];
  const navigations: string[] = [];
  const spotlightCalls: string[] = [];
  const apiCalls: Array<{ path: string; method: string }> = [];

  Object.defineProperty(win.navigator, 'clipboard', {
    value: { writeText: async (text: string) => { copied.push(text); } },
    configurable: true,
  });
  Object.defineProperty(win.navigator, 'onLine', {
    value: opts.onLine ?? true,
    configurable: true,
  });

  const api = async (path: string, init?: Record<string, unknown>) => {
    const method = String(init?.method ?? 'GET');
    apiCalls.push({ path, method });
    if (opts.api) return await opts.api(path, init);
    return {};
  };

  return {
    dom,
    win,
    doc,
    main,
    el,
    copied,
    announced,
    toasts,
    navigations,
    spotlightCalls,
    apiCalls,
    async render(hash = opts.hash ?? '#/home', registry = createActionRegistry(BUILTIN_ACTIONS)) {
      win.history.replaceState(null, '', hash);
      const raw = hash.replace(/^#\/?/, '');
      const qi = raw.indexOf('?');
      const params = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
      await renderHomeTasksView(main, params, {
        el,
        api,
        partnerReview: (host: typeof main, scope: unknown) => host.append(el('section', { class: 'partner-containment' }, scope ? 'Target' : 'History')),
        session: opts.session,
        instanceName: opts.instanceName ?? 'Harbour Studio',
        openSpotlight: (q = '') => { spotlightCalls.push(q); },
        navigate: (href: string) => {
          navigations.push(href);
          win.history.replaceState(null, '', href);
        },
        lollyHref: (p: string) => `https://app.harbour.test${p}`,
        when: (iso: string) => iso.slice(0, 10),
        announce: (msg: string) => { announced.push(msg); },
        toast: (msg: string) => { toasts.push(msg); },
        registry,
        win,
        navigator: win.navigator,
        storage: win.localStorage,
      });
    },
  };
}

test('brand tasks use the workspace grants and require their destination view', () => {
  const registry = createActionRegistry(BUILTIN_ACTIONS);
  const session = makeSession({ userId: 'brand', groups: [], role: 'brand-manager' }, [], 'brand@harbour.test');
  const brandIds = (ctx: Parameters<typeof registry.listPermitted>[0]) =>
    registry.listPermitted(ctx).filter(a => a.id.startsWith('manage-brand') || a.id === 'manage-design-system').map(a => a.destination);
  assert.deepEqual(brandIds({ session }), ['#/design', '#/brand-pages']);
  const ctx = (views: string[], actions: string[]) => ({
    authenticated: true, canView: (id: string) => views.includes(id), canAction: (id: string) => actions.includes(id),
  });
  assert.deepEqual(brandIds(ctx(['design'], ['brand.switch'])), ['#/design']);
  assert.deepEqual(brandIds(ctx(['design'], ['brand.edit'])), ['#/design']);
  assert.deepEqual(brandIds(ctx(['brand-pages'], ['brand.page.publish'])), ['#/brand-pages']);
  assert.deepEqual(brandIds(ctx(['design', 'brand-pages'], ['catalog.read'])), []);
  assert.deepEqual(brandIds(ctx([], ['brand.page.publish', 'brand.edit'])), []);
});

test('permission-filtered action directory enforces role scopes with zero leakage across all five roles', () => {
  const registry = createActionRegistry(BUILTIN_ACTIONS);

  const grants: Grant[] = [
    { principal: 'user:del-admin', action: 'programme.manage', resource: '*', effect: 'allow' },
    { principal: 'user:del-admin', action: 'audit.export', resource: '*', effect: 'allow' },
    { principal: 'user:support-1', action: 'message.send', resource: '*', effect: 'allow' },
  ];

  const delegatedAdmin = makeSession({ userId: 'del-admin', groups: ['partners-ops'], role: 'member' }, grants, 'del@harbour.test');
  const reviewer = makeSession({ userId: 'rev-1', groups: ['approver'], role: 'approver' }, grants, 'rev@harbour.test');
  const supportOnly = makeSession({ userId: 'support-1', groups: ['helpdesk'], role: 'member' }, grants, 'sup@harbour.test');
  const fullOperator = makeSession({ userId: 'owner-1', groups: ['owner'], role: 'owner' }, grants, 'ops@harbour.test');
  const ordinaryMember = makeSession({ userId: 'mem-1', groups: ['staff'], role: 'member' }, grants, 'mem@harbour.test');

  const idsOf = (s: ReturnType<typeof makeSession>) => registry.listPermitted({ session: s }).map((a) => a.id);

  // Delegated admin: gets partner containment + team audit, NOT server setup/health/grants/review
  const delIds = idsOf(delegatedAdmin);
  assert.ok(delIds.includes('block-partner'));
  assert.ok(delIds.includes('audit-team'));
  assert.ok(!delIds.includes('configure-server'));
  assert.ok(!delIds.includes('check-service-health'));
  assert.ok(!delIds.includes('manage-permissions'));
  assert.ok(!delIds.includes('review-piece'));
  assert.equal(describeCurrentRole({ session: delegatedAdmin }), 'Delegated administrator');
  assert.deepEqual(registry.search('server setup', { session: delegatedAdmin }), []);
  assert.deepEqual(registry.search('service health', { session: delegatedAdmin }), []);

  // Reviewer: gets review-piece + member tasks, NOT partner/audit/access-help/operator
  const revIds = idsOf(reviewer);
  assert.ok(revIds.includes('review-piece'));
  assert.ok(revIds.includes('open-project'));
  assert.ok(!revIds.includes('block-partner'));
  assert.ok(!revIds.includes('audit-team'));
  assert.ok(!revIds.includes('help-access'));
  assert.ok(!revIds.includes('check-service-health'));
  assert.equal(describeCurrentRole({ session: reviewer }), 'Reviewer');
  assert.deepEqual(registry.search('block partner', { session: reviewer }), []);
  assert.deepEqual(registry.search('audit team', { session: reviewer }), []);

  // Support-only: gets help-access + member tasks, NOT partner/audit/review/operator
  const supIds = idsOf(supportOnly);
  assert.ok(supIds.includes('help-access'));
  assert.ok(supIds.includes('open-project'));
  assert.ok(!supIds.includes('block-partner'));
  assert.ok(!supIds.includes('audit-team'));
  assert.ok(!supIds.includes('review-piece'));
  assert.ok(!supIds.includes('check-service-health'));
  assert.ok(!supIds.includes('configure-server'));
  assert.equal(describeCurrentRole({ session: supportOnly }), 'Support');
  assert.deepEqual(registry.search('block partner', { session: supportOnly }), []);
  assert.equal(registry.getPermitted('block-partner', { session: supportOnly }), null);

  // Full operator: sees all core admin, support, review and operator tasks
  const opIds = idsOf(fullOperator);
  for (const id of ['block-partner', 'audit-team', 'help-access', 'review-piece', 'open-project', 'check-service-health', 'manage-permissions', 'configure-server']) {
    assert.ok(opIds.includes(id), `operator should see ${id}`);
  }
  assert.equal(describeCurrentRole({ session: fullOperator }), 'Owner');

  // Ordinary member: sees only member tasks, zero admin/support/review leakage
  const memIds = idsOf(ordinaryMember);
  assert.deepEqual(memIds, ['open-project', 'check-campaigns', 'manage-assets']);
  assert.equal(describeCurrentRole({ session: ordinaryMember }), 'Member');
  for (const hiddenQuery of ['block partner', 'suspend', 'audit team', 'help someone', 'why was i denied', 'review a piece', 'service health', 'server setup']) {
    assert.deepEqual(registry.search(hiddenQuery, { session: ordinaryMember }), [], `member search "${hiddenQuery}" must not leak`);
  }

  // Unauthenticated / null session: fail-closed
  assert.deepEqual(registry.listPermitted({ session: null }), []);
});

test('first question reached within two interactions with disambiguation, multi-step progress, Back/Cancel and copied feedback', async () => {
  const operator = makeSession({ userId: 'owner-1', groups: ['owner'], role: 'owner' }, [], 'ops@harbour.test');

  const h = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/approvals') return { approvals: [] };
      if (path === '/api/v1/projects') return { projects: [{ id: 'p-summit', name: 'Summit 2026', myRole: 'owner', updatedAt: '2026-12-19T10:00:00Z' }] };
      if (path === '/api/v1/programmes') {
        return {
          programmes: [
            { id: 'resellers-emea', name: 'Resellers EMEA', members: ['u1', 'u2'] },
            { id: 'global-si', name: 'Global SI Partners', members: ['u2'] },
          ],
        };
      }
      if (path === '/api/v1/programmes/resellers-emea/people') {
        return {
          companies: [{ id: 'northwind-emea', name: 'Northwind' }],
          people: [
            { id: 'u-alex', name: 'Alex Morgan', email: 'alex@northwind.example', company: { id: 'northwind-emea', name: 'Northwind' } },
          ],
        };
      }
      if (path === '/api/v1/programmes/global-si/people') {
        return {
          companies: [{ id: 'northwind-si', name: 'Northwind' }],
          people: [
            { id: 'u-alex', name: 'Alex Morgan', email: 'alex@northwind.example', company: { id: 'northwind-si', name: 'Northwind' } },
          ],
        };
      }
      return {};
    },
  });

  try {
    // 1. Render Home: instance name, current role, "What do you need to do?", one task filter
    await h.render('#/home');
    await flush();
    assert.match(String(h.main.textContent), /Harbour Studio/);
    assert.match(String(h.main.textContent), /Owner/);
    assert.equal(h.main.querySelector('h1')?.textContent, 'What do you need to do?');
    // The quick controls hold Search on every page, so Home has its task filter and no second search.
    assert.equal(h.main.querySelectorAll('input[type="search"], .home-search-btn').length, 1);

    // 2. Interaction 1: open "Block a partner" -> reaches first question "Which partner?"
    const blockLink = h.main.querySelector('a[data-task-id="block-partner"]');
    assert.ok(blockLink);
    assert.equal(blockLink.getAttribute('href'), '#/home?task=block-partner');
    await h.render(blockLink.getAttribute('href')!);
    assert.equal(h.main.querySelector('h1')?.textContent, 'Which partner?');
    assert.match(String(h.main.querySelector('.home-progress')?.textContent), /Step 1 of 2/);

    // Disambiguation: display name, programme, organisation, duplicate company name, multi-programme person
    const text = String(h.main.textContent);
    assert.match(text, /Programme: Resellers EMEA/);
    assert.match(text, /Programme: Global SI Partners/);
    assert.match(text, /Organisation: Northwind/);
    assert.match(text, /Multiple companies share this name/);
    assert.match(text, /Also belongs to Global SI Partners/);

    // Filter down to Alex Morgan, then select (Interaction 2 -> Step 2 Review scope)
    const filter = h.main.querySelector('.home-filter-input');
    filter.value = 'Alex';
    filter.dispatchEvent(new h.win.Event('input'));
    const candidates = [...h.main.querySelectorAll('.home-candidate-btn')];
    assert.equal(candidates.length, 2, 'Alex appears once per programme so operator picks the exact relationship');

    const panels = () => [...h.main.querySelectorAll('.partner-containment')].map(node => node.textContent);
    assert.deepEqual(panels(), ['History']);
    candidates[0].click();
    assert.deepEqual(panels(), ['Target']);
    assert.match(String(h.main.querySelector('.home-progress')?.textContent), /Step 2 of 2/);
    assert.match(String(h.main.textContent), /Read-only handoff/);
    assert.match(String(h.main.textContent), /Programme administrator/);

    // Subtle copied confirmation
    const copyBtn = h.main.querySelector('.home-copy-btn');
    copyBtn.click();
    await flush();
    assert.equal(h.copied.length, 1);
    assert.match(h.copied[0]!, /alex@northwind\.example/);
    assert.equal(copyBtn.textContent, 'Copied \u2713');

    // Open link is strictly read-only into existing partner record (zero mutating API calls)
    const openRecord = h.main.querySelector('.home-handoff-actions a.primary');
    assert.equal(openRecord.getAttribute('href'), '#/programmes?id=resellers-emea&company=northwind-emea');
    assert.ok(h.apiCalls.every((c) => c.method === 'GET'), 'opening task and target never mutates data');

    // Back from Step 2 returns to Step 1, preserves filter text, and restores focus to the chosen match
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const backBtn = [...h.main.querySelectorAll('button')].find((b: any) => b.textContent?.includes('Back to matches'));
    backBtn.click();
    assert.deepEqual(panels(), ['History']);
    assert.match(String(h.main.querySelector('.home-progress')?.textContent), /Step 1 of 2/);
    assert.equal(h.main.querySelector('.home-filter-input').value, 'Alex');
    assert.equal(h.doc.activeElement?.getAttribute('data-candidate-id'), 'person:resellers-emea:u-alex');

    // Cancel returns cleanly to #/home and restores focus to Block a partner
    const cancelBtn = h.main.querySelector('.home-cancel-btn');
    cancelBtn.click();
    assert.equal(h.navigations.at(-1), '#/home');
    await h.render('#/home');
    const returnedLink = h.main.querySelector('a[data-task-id="block-partner"]');
    assert.equal(returnedLink?.getAttribute('data-state'), 'returned');
    assert.equal(h.doc.activeElement, returnedLink);

    // Single-step task (Audit a team) omits progress stepper
    await h.render('#/home?task=audit-team');
    assert.equal(h.main.querySelector('h1')?.textContent, 'Which team or group?');
    assert.equal(h.main.querySelector('.home-progress'), null, 'single-step task must not show progress');
  } finally {
    h.dom.window.close();
  }
});

test('unauthorised direct task link and support-only scope never call forbidden endpoints or leak counts', async () => {
  const grants: Grant[] = [
    { principal: 'user:support-1', action: 'message.send', resource: '*', effect: 'allow' },
  ];
  const member = makeSession({ userId: 'mem-1', groups: ['staff'], role: 'member' }, grants, 'mem@harbour.test');
  const support = makeSession({ userId: 'support-1', groups: ['helpdesk'], role: 'member' }, grants, 'sup@harbour.test');

  const hMember = makeHarness({ session: member });
  const hSupport = makeHarness({
    session: support,
    api: async (path) => {
      if (path === '/api/v1/messages') return { messages: [{ id: 'm1', title: 'Login guidance', severity: 'info' }] };
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    },
  });

  try {
    // Ordinary member pasting #/home?task=block-partner gets honest denial + zero API calls
    await hMember.render('#/home?task=block-partner');
    assert.equal(hMember.main.querySelector('[data-home-state="denied"]') !== null, true);
    assert.equal(hMember.apiCalls.length, 0, 'denied task must not probe hidden endpoints');
    assert.ok(hMember.main.querySelector('a[href="#/home"]'), 'offers safe return to Home');

    // Support-only user opening Help someone get access ONLY calls /api/v1/messages
    await hSupport.render('#/home?task=help-access');
    assert.equal(hSupport.main.querySelector('h1')?.textContent, 'Who needs help?');
    assert.deepEqual(hSupport.apiCalls.map((c) => c.path), ['/api/v1/messages']);
    assert.match(String(hSupport.main.textContent), /Login guidance/);
  } finally {
    hMember.dom.window.close();
    hSupport.dom.window.close();
  }
});

test('loading, offline, unavailable, server-403, empty instance and no-matches never show a false reassuring zero', async () => {
  const operator = makeSession({ userId: 'owner-1', groups: ['owner'], role: 'owner' }, [], 'ops@harbour.test');

  // 1. Loading state: skeleton shown synchronously, zero reassuring "0"
  const deferred: { resolve: ((val: unknown) => void) | null } = { resolve: null };
  const hLoading = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/programmes') {
        return await new Promise((resolve) => { deferred.resolve = resolve; });
      }
      return {};
    },
  });

  try {
    const pendingRender = hLoading.render('#/home?task=block-partner');
    await flush(5);
    const skeleton = hLoading.main.querySelector('[aria-busy="true"]');
    assert.ok(skeleton, 'loading skeleton renders while request is in flight');
    assert.doesNotMatch(String(hLoading.main.querySelector('.home-task-body')?.textContent), /\b0\b/, 'never show a reassuring 0 while loading');
    deferred.resolve?.({ programmes: [] });
    await pendingRender;
    // Empty instance (200 OK with 0 programmes) shows honest empty state + permitted suggestions
    assert.ok(hLoading.main.querySelector('[data-home-state="empty"]'));
    assert.match(String(hLoading.main.textContent), /No partner programmes or companies have been set up/);
    assert.ok(hLoading.main.querySelector('.home-empty-suggestions a'), 'empty state offers permitted tasks from shared directory');
  } finally {
    hLoading.dom.window.close();
  }

  // 2. Offline state
  const hOffline = makeHarness({
    session: operator,
    onLine: false,
    api: async () => { throw new TypeError('Failed to fetch'); },
  });
  try {
    await hOffline.render('#/home?task=block-partner');
    assert.ok(hOffline.main.querySelector('[data-home-state="offline"]'));
    assert.match(String(hOffline.main.textContent), /offline/i);
    assert.doesNotMatch(String(hOffline.main.querySelector('.home-task-body')?.textContent), /\b0\b/);
  } finally {
    hOffline.dom.window.close();
  }

  // 3. Unavailable 503 endpoint + Home work cards failure
  const hDown = makeHarness({
    session: operator,
    api: async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); },
  });
  try {
    await hDown.render('#/home?task=block-partner');
    assert.ok(hDown.main.querySelector('[data-home-state="unavailable"]'));
    assert.match(String(hDown.main.textContent), /currently unavailable/i);
    assert.doesNotMatch(String(hDown.main.querySelector('.home-task-body')?.textContent), /\b0\b/);

    // Member work cards on Home also show unavailable, never a reassuring 0
    await hDown.render('#/home');
    await flush();
    const workSection = hDown.main.querySelector('.home-member-work');
    assert.ok(workSection?.querySelector('[data-home-state="unavailable"]'));
    assert.doesNotMatch(String(workSection?.textContent), /\b0\b/);
  } finally {
    hDown.dom.window.close();
  }

  // 4. Server 403 remains authoritative even if client view flag was stale
  const h403 = makeHarness({
    session: operator,
    api: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); },
  });
  try {
    await h403.render('#/home?task=block-partner');
    assert.ok(h403.main.querySelector('[data-home-state="denied"]'));
    assert.match(String(h403.main.textContent), /server declined access/i);
  } finally {
    h403.dom.window.close();
  }

  // 5. No matches on filter + Clear filter recovery
  const hNoMatch = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/projects') return { projects: [{ id: 'p1', name: 'Summit Poster', myRole: 'owner' }] };
      return {};
    },
  });
  try {
    await hNoMatch.render('#/home?task=open-project');
    const input = hNoMatch.main.querySelector('.home-filter-input');
    input.value = 'nonexistent-xyz';
    input.dispatchEvent(new hNoMatch.win.Event('input'));
    assert.ok(hNoMatch.main.querySelector('[data-home-state="no-matches"]'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const clearBtn = [...hNoMatch.main.querySelectorAll('button')].find((b: any) => b.textContent === 'Clear filter');
    clearBtn.click();
    assert.equal(hNoMatch.main.querySelectorAll('.home-candidate').length, 1);
  } finally {
    hNoMatch.dom.window.close();
  }
});

test('shared directory parity between Home and Jump (spotlight.js), operator pins, expandable service health and 85-90 extensibility', async () => {
  const operator = makeSession({ userId: 'owner-1', groups: ['owner'], role: 'owner' }, [], 'ops@harbour.test');
  const member = makeSession({ userId: 'mem-1', groups: ['staff'], role: 'member' }, [], 'mem@harbour.test');
  const registry = createActionRegistry(BUILTIN_ACTIONS);

  // Extensibility: register a Plan 89 task + custom source loader without editing app.js
  registry.register({
    id: 'check-render-queue',
    title: 'Inspect render queue',
    summary: 'Check waiting or delayed remote render jobs.',
    icon: 'overview',
    aliases: ['render queue', 'work rendering'],
    keywords: 'render queue jobs worker',
    requiresViews: ['overview'],
    requiresActions: ['telemetry.view'],
    destination: '#/overview',
    taskHref: '#/home?task=check-render-queue',
    returnPath: '#/home',
    firstQuestion: {
      prompt: 'Which render job?',
      source: 'custom-renders',
      multiStep: false,
      directHref: '#/overview',
      directLabel: 'Open overview',
    },
  });
  registerTaskSourceLoader('custom-renders', async () => ({
    status: 'ready',
    items: [{ id: 'job-1', kind: 'Render job', label: 'Summit poster PDF', organisation: 'Harbour Studio', href: '#/overview' }],
  }));

  let navigatedTo = '';
  const h = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/approvals') return { approvals: [] };
      if (path === '/api/v1/projects') return { projects: [] };
      if (path === '/healthz') return { ok: true, name: 'Harbour Studio' };
      if (path === '/api/v1/alerts') return { alerts: [] };
      if (path === '/api/v1/audit?limit=1') return { chain: { ok: false, badSeq: 42 } };
      if (path === '/api/v1/fleet') throw Object.assign(new Error('Down'), { status: 503 });
      if (path === '/api/v1/stats/overview') return { links: { live: 3 } };
      return {};
    },
  });

  try {
    // Home renders operator tasks + newly registered Plan 89 task
    await h.render('#/home', registry);
    await flush();
    const homeTaskIds = [...h.main.querySelectorAll('.home-task-link')].map((a) => a.getAttribute('data-task-id'));
    assert.ok(homeTaskIds.includes('block-partner'));
    assert.ok(homeTaskIds.includes('check-render-queue'));

    // Jump (spotlight.js) uses the exact same shared directory
    const spotlight = mountConsoleSpotlight({
      el: h.el,
      win: h.win,
      getTasks: () => registry.toSpotlightItems({ session: operator }),
      getSections: () => [],
      getActions: () => [],
      onNavigate: (href: string) => { navigatedTo = href; },
    });
    spotlight.open('suspend partner');
    const opts = [...spotlight.panel.querySelectorAll('.spotlight-opt')];
    assert.equal(opts.length, 1);
    assert.match(String(opts[0]?.textContent), /Block a partner/);
    spotlight.panel.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert.equal(navigatedTo, '#/home?task=block-partner', 'Jump opens read-only task flow without mutating');

    // Member Jump has zero leakage of operator tasks or custom Plan 89 task
    const memberSpot = mountConsoleSpotlight({
      el: h.el,
      win: h.win,
      getTasks: () => registry.toSpotlightItems({ session: member }),
      getSections: () => [],
      getActions: () => [],
    });
    memberSpot.open('render queue');
    assert.equal(memberSpot.panel.querySelectorAll('.spotlight-opt').length, 0);
    memberSpot.close();

    // Operator pinning persists cleanly and filters out unpermitted pins
    const pinBtn = h.main.querySelector('button[data-pin-task="block-partner"]');
    pinBtn.click();
    assert.ok(h.main.querySelector('.home-pinned a[data-pinned-action="block-partner"]'));
    await h.render('#/home', registry);
    assert.ok(h.main.querySelector('.home-pinned a[data-pinned-action="block-partner"]'), 'pin survives re-render');

    // Expandable service health is collapsed by default, loads lazily, shows broken chain + Unavailable (never 0!)
    const healthDetails = h.main.querySelector('details.home-health');
    assert.ok(healthDetails);
    assert.equal(healthDetails.open, false, 'service health starts collapsed');
    assert.ok(!h.apiCalls.some((c) => c.path === '/api/v1/fleet'), 'health endpoints are not fetched before expansion');
    healthDetails.open = true;
    healthDetails.dispatchEvent(new h.win.Event('toggle'));
    await flush();
    const healthText = String(healthDetails.textContent);
    assert.match(healthText, /Reachable/);
    assert.match(healthText, /Broken at #42/);
    assert.match(healthText, /Connected appsUnavailable/);
    assert.match(healthText, /3 live/);
    assert.ok(healthDetails.querySelector('[data-tone="critical"]'));

    // Copy status summary feedback
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const copySummary = [...healthDetails.querySelectorAll('button')].find((b: any) => b.textContent === 'Copy status summary');
    copySummary.click();
    await flush();
    assert.equal(copySummary.textContent, 'Copied \u2713');

    // Custom source loader works end-to-end
    await h.render('#/home?task=check-render-queue', registry);
    assert.equal(h.main.querySelector('h1')?.textContent, 'Which render job?');
    assert.match(String(h.main.textContent), /Summit poster PDF/);

    // Member never gets the service health panel
    const hMem = makeHarness({ session: member });
    try {
      await hMem.render('#/home', registry);
      await flush();
      assert.equal(hMem.main.querySelector('details.home-health'), null);
    } finally {
      hMem.dom.window.close();
    }
  } finally {
    unregisterTaskSourceLoader('custom-renders');
    h.dom.window.close();
  }
});

test('Jump with real console sections never leaks hidden scopes and audit-only delegated admin cannot see Service health', async () => {
  const grants: Grant[] = [
    { principal: 'user:audit-only', action: 'audit.export', resource: '*', effect: 'allow' },
  ];
  const member = makeSession({ userId: 'mem-1', groups: ['staff'], role: 'member' }, grants, 'mem@harbour.test');
  const auditOnly = makeSession({ userId: 'audit-only', groups: ['auditors'], role: 'member' }, grants, 'aud@harbour.test');

  // 1. Real console/app.js spotlightSections() + spotlightTasks() wired into Jump
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', {
    url: 'https://work.test/admin#/home',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  const appSource = readConsoleSource()
    .replace(/^import .*;$/gm, '')
    .replace(/\nboot\(\);\s*$/, '');
  try {
    const registry = createActionRegistry(BUILTIN_ACTIONS);
    w.isTaskHomeEnabled = isTaskHomeEnabled;
    w.renderHomeTasksView = renderHomeTasksView;
    w.defaultActionRegistry = registry;
    w.mountConsoleSpotlight = mountConsoleSpotlight;
    w.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
    w.eval(`${appSource}\nwindow.helpers = { spotlightSections, spotlightTasks, views: VIEWS, el, setSession: (s) => { session = s; } };`);

    // Verify every built-in action destination maps to a registered view in VIEWS
    const viewKeys = new Set(Object.keys(w.helpers.views));
    for (const action of BUILTIN_ACTIONS) {
      const routeId = action.destination.replace(/^#\/?/, '').split('?')[0]!;
      assert.ok(viewKeys.has(routeId), `destination "${action.destination}" must map to a registered console view`);
    }

    // Ordinary member using real spotlightSections + spotlightTasks: zero leakage on forbidden task queries
    w.helpers.setSession(member);
    const spot = mountConsoleSpotlight({
      el: w.helpers.el,
      win: w,
      getTasks: () => w.helpers.spotlightTasks(),
      getSections: () => w.helpers.spotlightSections(),
      getActions: () => [],
    });
    for (const forbidden of ['block partner', 'audit team', 'review piece', 'help access', 'server setup', 'service health']) {
      spot.open(forbidden);
      assert.equal(spot.panel.querySelectorAll('.spotlight-opt').length, 0, `member Jump must not match "${forbidden}" via tasks or sections`);
      spot.close();
    }

    // Audit-only delegated admin sees Audit a team, NOT Block a partner or Service health
    w.helpers.setSession(auditOnly);
    spot.open('audit team');
    assert.ok(spot.panel.querySelectorAll('.spotlight-opt').length >= 1);
    spot.close();
    spot.open('block partner');
    assert.equal(spot.panel.querySelectorAll('.spotlight-opt').length, 0);
    spot.close();
    spot.open('service health');
    assert.equal(spot.panel.querySelectorAll('.spotlight-opt').length, 0);
    spot.close();
  } finally {
    dom.window.close();
  }

  // 2. Audit-only delegated admin does NOT get the expandable Service health panel on Home
  const hAudit = makeHarness({
    session: auditOnly,
    api: async (path) => {
      if (path === '/api/v1/approvals') return { approvals: [] };
      if (path === '/api/v1/projects') return { projects: [] };
      return {};
    },
  });
  try {
    await hAudit.render('#/home');
    await flush();
    assert.equal(hAudit.main.querySelector('details.home-health'), null, 'audit-only delegated admin must not see Service health');
    assert.ok(hAudit.main.querySelector('a[data-task-id="audit-team"]'));
    assert.equal(hAudit.main.querySelector('a[data-task-id="check-service-health"]'), null);
  } finally {
    hAudit.dom.window.close();
  }
});

test('partner detail failures, >12 programmes, partial source errors and missing health fields never fabricate zero or healthy status', async () => {
  const operator = makeSession({ userId: 'owner-1', groups: ['owner'], role: 'owner' }, [], 'ops@harbour.test');

  // 1. 15 programmes (>12) with one failing detail call even when p.members is []
  const programmes = Array.from({ length: 15 }, (_, idx) => ({
    id: `prog-${idx + 1}`,
    name: `Programme ${idx + 1}`,
    members: [],
  }));
  const hPartners = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/programmes') return { programmes };
      if (path === '/api/v1/programmes/prog-2/people') throw Object.assign(new Error('Down'), { status: 503 });
      if (path === '/api/v1/programmes/prog-15/people') {
        return {
          companies: [{ id: 'co-15', name: 'Fifteenth Partner Co' }],
          people: [{ id: 'u-15', name: 'Pia Fifteenth', email: 'pia@fifteenth.example', company: { id: 'co-15', name: 'Fifteenth Partner Co' } }],
        };
      }
      return { companies: [], people: [] };
    },
  });
  try {
    await hPartners.render('#/home?task=block-partner');
    const bodyText = String(hPartners.main.textContent);
    assert.match(bodyText, /Partner details for 1 programme could not be loaded/);
    assert.match(bodyText, /Partner details unavailable/);
    assert.match(bodyText, /Pia Fifteenth/, 'programmes beyond 12 must still load member details');
    const prog2Card = [...hPartners.main.querySelectorAll('.home-candidate')].find((c) => c.textContent?.includes('Programme 2'));
    assert.ok(prog2Card);
    assert.doesNotMatch(String(prog2Card.textContent), /0 people/, 'failed detail fetch must never render 0 people');
  } finally {
    hPartners.dom.window.close();
  }

  // 2. Partial source failure in audit-team warns when one source fails and never claims empty when all items came from failed source
  const hPartialTeam = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/groups') throw Object.assign(new Error('Groups down'), { status: 503 });
      if (path === '/api/v1/projects') return { projects: [{ id: 'p1', name: 'Summit', myRole: 'owner' }] };
      return {};
    },
  });
  try {
    await hPartialTeam.render('#/home?task=audit-team');
    assert.match(String(hPartialTeam.main.textContent), /Some team sources \(groups\) are unavailable/);
    assert.match(String(hPartialTeam.main.textContent), /Summit/);
  } finally {
    hPartialTeam.dom.window.close();
  }

  const hFailedEmptyTeam = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/groups') throw Object.assign(new Error('Groups down'), { status: 503 });
      if (path === '/api/v1/projects') return { projects: [] };
      return {};
    },
  });
  try {
    await hFailedEmptyTeam.render('#/home?task=audit-team');
    assert.ok(hFailedEmptyTeam.main.querySelector('[data-home-state="unavailable"]'), 'partial failure with zero rows must show unavailable, not empty');
  } finally {
    hFailedEmptyTeam.dom.window.close();
  }

  // 3. Service health with missing fields (including /healthz without boolean ok) returns Unavailable
  const hMissingHealth = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/approvals') return { approvals: [] };
      if (path === '/api/v1/projects') return { projects: [] };
      if (path === '/healthz') return { name: 'Harbour Studio' };
      if (path === '/api/v1/alerts') return {};
      if (path === '/api/v1/audit?limit=1') return {};
      if (path === '/api/v1/fleet') return {};
      if (path === '/api/v1/stats/overview') return {};
      return {};
    },
  });
  try {
    await hMissingHealth.render('#/home');
    await flush();
    const healthDetails = hMissingHealth.main.querySelector('details.home-health');
    healthDetails.open = true;
    healthDetails.dispatchEvent(new hMissingHealth.win.Event('toggle'));
    await flush();
    const text = String(healthDetails.textContent);
    assert.ok(healthDetails.querySelector('[data-home-state="partial-unavailable"]'));
    assert.doesNotMatch(text, /Reachable/, 'missing boolean ok on /healthz must not say Reachable');
    assert.doesNotMatch(text, /None reported/, 'missing alerts array must not say None reported');
    assert.doesNotMatch(text, /Verified/, 'missing audit chain field must not say Verified');
    assert.doesNotMatch(text, /0 connected/, 'missing fleet clients must not say 0 connected');
    assert.doesNotMatch(text, /0 live/, 'missing live links must not say 0 live');
    assert.equal(healthDetails.querySelectorAll('[data-tone="unavailable"]').length, 5);
  } finally {
    hMissingHealth.dom.window.close();
  }

  // 4. All-healthy Service health never renders literal "null" in the DOM
  const hHealthy = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/approvals') return { approvals: [] };
      if (path === '/api/v1/projects') return { projects: [] };
      if (path === '/healthz') return { ok: true, name: 'Harbour Studio' };
      if (path === '/api/v1/alerts') return { alerts: [] };
      if (path === '/api/v1/audit?limit=1') return { chain: { ok: true } };
      if (path === '/api/v1/fleet') return { clients: [{ shell: 'web', count: 2 }] };
      if (path === '/api/v1/stats/overview') return { links: { live: 1 } };
      return {};
    },
  });
  try {
    await hHealthy.render('#/home');
    await flush();
    const healthDetails = hHealthy.main.querySelector('details.home-health');
    healthDetails.open = true;
    healthDetails.dispatchEvent(new hHealthy.win.Event('toggle'));
    await flush();
    const text = String(healthDetails.textContent);
    assert.match(text, /Reachable/);
    assert.match(text, /Verified/);
    assert.match(text, /None reported/);
    assert.doesNotMatch(text, /\bnull\b/, 'healthy Service health panel must never render literal "null"');
  } finally {
    hHealthy.dom.window.close();
  }
});

test('selection context is preserved on handoff for approvals, access requests and support notices', async () => {
  const grants: Grant[] = [
    { principal: 'user:support-1', action: 'message.send', resource: '*', effect: 'allow' },
  ];
  const operator = makeSession({ userId: 'owner-1', groups: ['owner'], role: 'owner' }, grants, 'ops@harbour.test');
  const support = makeSession({ userId: 'support-1', groups: ['helpdesk'], role: 'member' }, grants, 'sup@harbour.test');

  // 1. Review a piece links with ?focus=<id>; access-help links with &request=<id> and ?focus=<id>
  const hOp = makeHarness({
    session: operator,
    api: async (path) => {
      if (path === '/api/v1/approvals') {
        return { approvals: [{ id: 'appr-42', relation: 'inbox', title: 'Summit Poster', state: 'in_review', createdByName: 'Mina' }] };
      }
      if (path === '/api/v1/access-requests?status=open') {
        return { requests: [{ id: 'req-99', name: 'Sam Guest', email: 'sam@partner.test', reason: 'Need campaign access' }] };
      }
      if (path === '/api/v1/users?pageSize=50') return { users: [] };
      return {};
    },
  });
  const hSup = makeHarness({
    session: support,
    api: async (path) => {
      if (path === '/api/v1/messages') return { messages: [{ id: 'msg-7', title: 'SSO maintenance', severity: 'info' }] };
      return {};
    },
  });
  try {
    await hOp.render('#/home?task=review-piece');
    assert.equal(hOp.main.querySelector('.home-candidate-btn')?.getAttribute('href'), '#/approvals?focus=appr-42');

    await hOp.render('#/home?task=help-access');
    assert.equal(hOp.main.querySelector('.home-candidate-btn')?.getAttribute('href'), '#/users?tab=requests&request=req-99');

    await hSup.render('#/home?task=help-access');
    assert.equal(hSup.main.querySelector('.home-candidate-btn')?.getAttribute('href'), '#/messages?focus=msg-7');
  } finally {
    hOp.dom.window.close();
    hSup.dom.window.close();
  }

  // 2. Destination views in console/app.js highlight the focused approval, message, and request
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', {
    url: 'https://work.test/admin#/approvals?focus=appr-42',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  const appSource = readConsoleSource()
    .replace(/^import .*;$/gm, '')
    .replace(/\nboot\(\);\s*$/, '');
  try {
    w.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
    w.fetch = async (url: string) => {
      if (url === '/api/v1/approvals') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            approvals: [
              { id: 'appr-1', relation: 'inbox', title: 'Other Poster', state: 'in_review', steps: [{ name: 'Brand' }], stepIndex: 0 },
              { id: 'appr-42', relation: 'inbox', title: 'Summit Poster', state: 'in_review', steps: [{ name: 'Brand' }], stepIndex: 0 },
            ],
          }),
        };
      }
      if (url === '/api/v1/messages') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            messages: [
              { id: 'msg-1', title: 'Older note', kind: 'announcement', severity: 'info', audience: {}, acks: 1 },
              { id: 'msg-7', title: 'SSO maintenance', kind: 'announcement', severity: 'info', audience: {}, acks: 2 },
            ],
          }),
        };
      }
      if (url === '/api/v1/access-requests?status=open') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            requests: [
              { id: 'req-1', kind: 'join', email: 'other@partner.test', createdAt: '2026-12-18T10:00:00Z' },
              { id: 'req-99', kind: 'join', email: 'sam@partner.test', name: 'Sam Guest', createdAt: '2026-12-19T10:00:00Z' },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ requests: [], days: [], series: [] }) };
    };
    w.eval(`${appSource}\nwindow.helpers = { viewApprovals, viewMessages, requestsSection, setSession: (s) => { session = s; } };`);
    w.helpers.setSession(operator);

    const main = w.document.getElementById('app');
    await w.helpers.viewApprovals(main, new URLSearchParams('focus=appr-42'));
    assert.ok(main.querySelector('[data-approval-id="appr-42"].is-focused-item[data-doc-anchor="true"]'));
    assert.equal(main.querySelector('[data-approval-id="appr-1"].is-focused-item'), null);

    main.replaceChildren();
    await w.helpers.viewMessages(main, new URLSearchParams('focus=msg-7'));
    assert.ok(main.querySelector('tr[data-message-id="msg-7"].is-focused-item[data-doc-anchor="true"]'));
    assert.equal(main.querySelector('tr[data-message-id="msg-1"].is-focused-item'), null);

    const reqCard = await w.helpers.requestsSection(true, 'req-99');
    assert.ok(reqCard.querySelector('tr[data-request-id="req-99"].is-focused-item[data-doc-anchor="true"]'));
    assert.equal(reqCard.querySelector('tr[data-request-id="req-1"].is-focused-item'), null);
  } finally {
    dom.window.close();
  }
});

test('deep-link precedence and independent rollback of Home layout', () => {
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', {
    url: 'https://work.test/admin#/projects?project=p-42',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  const appSource = readConsoleSource()
    .replace(/^import .*;$/gm, '')
    .replace(/\nboot\(\);\s*$/, '');
  try {
    w.isTaskHomeEnabled = isTaskHomeEnabled;
    w.renderHomeTasksView = renderHomeTasksView;
    w.defaultActionRegistry = createActionRegistry(BUILTIN_ACTIONS);
    w.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
    w.eval(`${appSource}\nwindow.helpers = { consoleRoute, currentRouteId, taskHomeEnabled, setSession: (s) => { session = s; } };`);

    const memberSession = makeSession({ userId: 'm1', groups: ['staff'], role: 'member' });
    w.helpers.setSession(memberSession);

    // Empty hash opens Home when task Home is enabled
    assert.equal(w.helpers.consoleRoute('').id, 'home');
    assert.equal(w.helpers.consoleRoute('#/').id, 'home');

    // Authorised deep links are ALWAYS preserved (never hijacked into Home)
    const deepProject = w.helpers.consoleRoute('#/projects?project=p-42');
    assert.equal(deepProject.id, 'projects');
    assert.equal(deepProject.params.get('project'), 'p-42');
    assert.equal(w.helpers.consoleRoute('#/approvals').id, 'approvals');
    assert.equal(w.helpers.consoleRoute('#/overview').id, 'overview');
    assert.equal(w.helpers.consoleRoute('#/users?focus=u1').id, 'users');
    assert.equal(w.helpers.consoleRoute('#/first-use').id, 'first-use');

    // Independent rollback: setting lw-home-layout = legacy restores legacy overview default
    w.localStorage.setItem(HOME_LAYOUT_KEY, 'legacy');
    assert.equal(w.helpers.taskHomeEnabled(), false);
    assert.equal(w.helpers.consoleRoute('').id, 'overview');

    // Removing rollback re-enables task Home
    w.localStorage.removeItem(HOME_LAYOUT_KEY);
    assert.equal(w.helpers.taskHomeEnabled(), true);
    assert.equal(w.helpers.consoleRoute('').id, 'home');
  } finally {
    dom.window.close();
  }
});

// Live server integration test: verify real /api/auth/session exposes views.home
// and real role endpoints enforce permissions end-to-end.
let packDir = '';
let server: Awaited<ReturnType<typeof workHttp>>;
const liveStore = createMemoryStore();

before(async () => {
  packDir = await mkdtemp(join(tmpdir(), 'lw-plan-84-'));
  for (const dir of ['assets', 'tools']) await mkdir(join(packDir, 'catalog', dir), { recursive: true });
  await writeFile(join(packDir, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [] }));
  await writeFile(join(packDir, 'catalog', 'assets', 'index.json'), JSON.stringify({ assets: [] }));

  const config = parseConfig(JSON.stringify({
    instance: { name: 'Harbour Studio', baseUrl: 'http://localhost', pack: packDir },
    rateLimit: { enabled: false },
    dev: {
      enabled: true,
      users: [
        { email: 'owner@harbour.test', name: 'Ada Owner', groups: ['owner'] },
        { email: 'reviewer@harbour.test', name: 'Robin Reviewer', groups: ['approver'] },
        { email: 'member@harbour.test', name: 'Mina Member', groups: ['staff'] },
      ],
    },
  }));
  const app = buildApp({
    config,
    store: liveStore,
    blobs: createMemoryBlobStore(),
    secrets: { session: 'plan-84-session', link: 'plan-84-link' },
  });
  server = await workHttp(app);
});

after(async () => {
  await server?.close();
  if (packDir) await rm(packDir, { recursive: true, force: true });
});

test('live server session grants views.home to every role while keeping strict server-side permission boundaries', async () => {
  const login = async (email: string) => {
    const res = await server.request(`/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
    const sessRes = await server.request(`/api/auth/session`, { headers: { cookie } });
    assert.equal(sessRes.status, 200);
    const session = (await sessRes.json()) as NonNullable<ActionAccessContext['session']>;
    return { cookie, session };
  };

  const owner = await login('owner@harbour.test');
  const reviewer = await login('reviewer@harbour.test');
  const member = await login('member@harbour.test');

  for (const who of [owner, reviewer, member]) {
    assert.equal(who.session.console?.views?.home, true, 'every authenticated user can open Home');
  }

  const registry = createActionRegistry(BUILTIN_ACTIONS);
  const ownerTasks = registry.listPermitted({ session: owner.session }).map((a) => a.id);
  const reviewerTasks = registry.listPermitted({ session: reviewer.session }).map((a) => a.id);
  const memberTasks = registry.listPermitted({ session: member.session }).map((a) => a.id);

  assert.ok(ownerTasks.includes('block-partner'));
  assert.ok(ownerTasks.includes('configure-server'));
  assert.ok(reviewerTasks.includes('review-piece'));
  assert.ok(!reviewerTasks.includes('block-partner'));
  assert.ok(!memberTasks.includes('review-piece'));
  assert.ok(!memberTasks.includes('block-partner'));

  // Render Home against live HTTP endpoints for the ordinary member
  const h = makeHarness({
    session: member.session,
    api: async (path) => {
      const res = await server.request(path, { headers: { cookie: member.cookie } });
      const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!res.ok) throw Object.assign(new Error(data?.error?.message || res.statusText), { status: res.status });
      return data;
    },
  });
  try {
    await h.render('#/home', registry);
    await flush(40);
    assert.equal(h.main.querySelector('h1')?.textContent, 'What do you need to do?');
    assert.equal(h.main.querySelector('details.home-health'), null);
    assert.equal(h.main.querySelector('a[data-task-id="block-partner"]'), null);
    assert.ok(h.main.querySelector('a[data-task-id="open-project"]'));
  } finally {
    h.dom.window.close();
  }
});

test('team picker uses activity links for groups when audit view is unavailable', async () => {
  for (const audit of [false, true]) {
    const session = makeSession({ userId: 'reviewer', role: 'admin', groups: [] });
    const h = makeHarness({
      session: { ...session, console: { ...session.console, views: { ...session.console.views, audit, activity: true } } },
      api: async () => ({ groups: [{ name: 'blue' }], projects: [] }),
    });
    try {
      await h.render('#/home?task=audit-team');
      assert.equal(h.main.querySelector('[data-candidate-id="group:blue"]')?.hash,
        audit ? '#/audit?team=group%3Ablue' : '#/activity?q=blue');
    } finally { h.dom.window.close(); }
  }
});

test('Work destination choices refresh without duplicates and cancel sends no body', async () => {
  const { renderWork } = createRequire(import.meta.url)('../console/work-rendering.js');
  const dom = new JSDOM();
  const doc = dom.window.document;
  const main = doc.createElement('main');
  const mutations: unknown[] = [];
  const api = async (url: string, options?: unknown) => {
    if (options) mutations.push(options);
    if (url === '/api/v1/destinations') return { destinations: [{ label: 'Archive', formats: ['png'] }] };
    return { jobs: [{ id: 'one', format: 'png', capabilities: { deliver: true, cancel: true } }], nextOffset: null };
  };
  await renderWork(main, new URLSearchParams(), { api, el: makeEl(doc) });
  const buttons = (label: string) => [...main.querySelectorAll('button')].filter(button => button.textContent === label);
  const click = async (label: string) => {
    buttons(label)[0].click();
    await new Promise(resolve => setImmediate(resolve));
  };
  await click('Choose destination');
  await click('Choose destination');
  assert.equal(buttons('Send to Archive').length, 1);
  await click('Cancel render');
  assert.deepEqual(mutations, [{ method: 'DELETE' }]);
  dom.window.close();

});

test('Account uses a modal above pending decisions and closes on a backdrop click', () => {
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', {
    url: 'https://work.test/admin#/approvals', runScripts: 'outside-only',
  });
  const w = dom.window;
  try {
    const source = readConsoleSource().replace(/^import .*;$/gm, '').replace(/\nboot\(\);\s*$/, '');
    w.eval(`${source}\nwindow.makeAccount = accountMenu;`);
    const menu = w.makeAccount();
    w.document.getElementById('app').append(menu);
    const dialog = menu.querySelector('dialog');
    assert.ok(dialog);
    let modal = false;
    dialog.showModal = () => { modal = true; };
    dialog.close = () => { modal = false; };
    dialog.getBoundingClientRect = () => ({ left: 100, right: 380, top: 300, bottom: 500 });
    menu.querySelector('button[aria-haspopup="dialog"]').click();
    assert.equal(modal, true);
    dialog.dispatchEvent(new w.MouseEvent('click', { clientX: 110, clientY: 310 }));
    assert.equal(modal, true, 'padding inside the dialog is not a dismissal');
    dialog.dispatchEvent(new w.MouseEvent('click', { clientX: 42, clientY: 320 }));
    assert.equal(modal, false);
  } finally { w.close(); }
});
