// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createRouter } from '../server/src/api/router.ts';
import { registerTeamAuditRoutes } from '../server/src/audit/routes.ts';
import { investigate, teamFilters } from '../server/src/audit/team-audit.ts';
import { deriveAuditMacKey } from '../server/src/audit/chain.ts';
import { runRetention } from '../server/src/audit/retention.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import type { Store, UserRecord } from '../server/src/store/types.ts';
import { withFreshPostgres } from './pg-test-schema.ts';
import { renderHomeTasksView } from '../console/home-tasks.js';

const secret = 'investigation-test';
const macKey = deriveAuditMacKey(secret);
const admin = { userId: 'audit', role: 'admin' as const, groups: [] };
const at = (hour: number) => new Date(Date.UTC(2026, 10, 1, hour)).toISOString();
const clock = { now: Date.parse(at(24)), auditDays: 0, macKey };
const path = '/api/v1/audit/team';
const search = new URLSearchParams({ team: 'project:summit', mode: 'members', since: '2026-11-01T11:00:00+10:00',
  until: '2026-11-01T20:00:00+10:00', timezone: 'Australia/Brisbane' });
const ids = (events: { id: string }[]) => events.map(e => e.id);
const append = (store: Store, hour: number, actor: string, action: string, subject: string, payload?: Record<string, unknown>) =>
  store.appendAudit({ at: at(hour), actor, action, subject, ...(payload ? { payload } : {}) });

function fixture(store: Store, exportsEnabled = true, auditDays = 0) {
  const router = createRouter();
  const state = { now: clock.now, id: 'audit', role: 'admin' };
  store.setAuditMacKey?.(macKey);
  registerTeamAuditRoutes(router, { store, secret, macKey, auditDays, exportsEnabled, now: () => state.now,
    requireAction: async (_req, _res, action) => {
      assert.equal(action, 'audit.export');
      return { id: state.id, role: state.role, groups: [] } as unknown as UserRecord;
    } });
  // Exercise the actual handlers, headers and response bytes without a port.
  async function call(url: string, method = 'GET', status = 200) {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = url;
    req.headers = { host: 'localhost' };
    req.push(null);
    const output: Buffer[] = [];
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { output.push(Buffer.from(chunk)); done(); } });
    const res = new ServerResponse(req);
    res.assignSocket(socket as Socket);
    const finish = once(res, 'finish');
    await router.dispatch(req, res);
    await finish;
    const bytes = Buffer.concat(output);
    socket.destroy();
    req.socket.destroy();
    const raw = bytes.subarray(bytes.indexOf('\r\n\r\n') + 4).toString();
    assert.equal(res.statusCode, status, raw);
    assert.match(bytes.subarray(0, bytes.indexOf('\r\n\r\n')).toString(), /cache-control: .*no-store/i);
    return JSON.parse(raw);
  }
  return { state, call };
}

async function journey(store: Store) {
  const { call, state } = fixture(store);
  const project = 'project:summit';
  await append(store, 0, 'user:lead', 'project.create', project, { visibility: { groups: ['studio'] } });
  await append(store, 0, 'user:ann', 'session.update', 'session:before');
  await append(store, 1, 'user:manager', 'project.member.add', project, { userId: 'ann' });
  await append(store, 1, 'user:ann', 'session.update', 'session:outside', { email: 'private@test.example', secret: 'sensitive', outcome: 'success' });
  await append(store, 2, 'user:lead', 'project.update', project, { name: 'New name', visibility: 'private' });
  await append(store, 3, 'agent:bot', 'session.update', 'session:poster', { invitedBy: 'user:ann', projectId: 'summit', agentLabel: 'sensitive' });
  await append(store, 4, 'user:ann', 'session.update', 'session:denied', { projectId: 'summit' });
  await append(store, 5, 'user:manager', 'project.member.remove', project, { userId: 'ann' });
  await append(store, 5, 'user:ann', 'session.update', 'session:after', { projectId: 'summit' });
  await append(store, 6, 'user:manager', 'user.delete', 'user:ann');
  await append(store, 10, 'user:lead', 'session.update', 'session:end');
  await store.putGrant({ principal: '*', action: 'audit.export', effect: 'deny', resource: 'session:denied' });
  const first = await call(path + '?' + search + '&limit=1');
  assert.deepEqual(ids(first.events), ['a6']);
  assert.equal(first.events[0].authority, 'user:ann');
  assert.equal(first.events[0].actor, 'agent:bot');
  assert.equal(first.coverage.observed, 3);
  assert.deepEqual(first.coverage.gaps, []);
  assert.equal(first.filters.since, at(1));
  assert.equal(first.filters.until, at(10));
  assert.equal(first.filters.timezone, 'Australia/Brisbane');
  assert.doesNotMatch(JSON.stringify(first), /payload|sensitive|session:denied/);
  const pinned = '?snapshot=' + first.snapshot + '&pin=a6';
  await append(store, 2, 'user:lead', 'session.update', 'session:late');
  const second = await call(path + pinned + '&cursor=' + first.next);
  assert.deepEqual(ids(second.events), ['a5', 'a4']);
  assert.equal(second.next, null);
  assert.equal(second.events[1].outcome, 'success');
  assert.deepEqual(ids(second.pinned), ['a6']);
  const report = await call(path + '/report' + pinned, 'POST');
  state.id = 'colleague';
  assert.deepEqual(ids((await call(path + pinned)).events), ['a6', 'a5', 'a4']);
  await call(report.href, 'GET', 400);
  state.id = 'audit';
  const file = await call(report.href);
  assert.equal(file.reference, report.reference);
  assert.equal(file.generatedAt, at(24));
  assert.deepEqual(file.filters, first.filters);
  assert.deepEqual(file.coverage, first.coverage);
  assert.deepEqual(ids(file.events), ids([...first.events, ...second.events]));
  assert.doesNotMatch(JSON.stringify(file), /private@|sensitive|session:denied|payload|session:late|New name/);
  assert.deepEqual((await store.listAudit()).slice(-2).map(e => e.action), ['audit.report.issue', 'audit.report.download']);
  const resourceQuery = new URLSearchParams(search);
  resourceQuery.set('mode', 'resources');
  assert.deepEqual(ids((await call(path + '?' + resourceQuery)).events), ['a9', 'a8', 'a6', 'a5', 'a3']);
  const fresh = await call(path + '?' + search);
  assert.deepEqual(ids(fresh.events), ['a6', 'a12', 'a5', 'a4']);
  await call(path + '?snapshot=' + fresh.snapshot + '&cursor=' + first.next, 'GET', 400);
  state.role = 'member';
  for (const url of [path + pinned, report.href]) {
    const denied = await call(url, 'GET', 403);
    assert.deepEqual(Object.keys(denied), ['error']);
    assert.doesNotMatch(JSON.stringify(denied), /count|total|observed|a6|matches/);
  }
  state.role = 'admin';
  state.now = Date.parse(report.expiresAt);
  await call(report.href, 'GET', 410);
  return ids(file.events);
}

test('event-time joins, departure, rename, deleted identity, delegated authority, offset boundaries, scoped paging and report access', async () => {
  assert.deepEqual(await journey(createMemoryStore()), ['a6', 'a5', 'a4']);
});
test('Postgres and memory return identical pages and exports across backdated writes', { skip: !process.env.LW_TEST_DATABASE_URL }, async () => {
  const expected = await journey(createMemoryStore());
  await withFreshPostgres(process.env.LW_TEST_DATABASE_URL!, async store => { assert.deepEqual(await journey(store), expected); });
});

test('overlapping groups count once, SCIM counts end known membership and never imply a join', async () => {
  const store = createMemoryStore();
  for (const name of ['red', 'blue']) await append(store, 1, 'user:manager', 'group.create', 'group:' + name);
  await append(store, 2, 'user:manager', 'user.local-groups', 'user:deleted', { localGroups: ['red', 'blue'] });
  await append(store, 3, 'user:deleted', 'session.update', 'session:one');
  await append(store, 4, 'user:manager', 'user.local-groups', 'user:deleted', { localGroups: ['blue'] });
  await append(store, 5, 'user:deleted', 'agent.project-write', 'project:p', { agentId: 'bot' });
  await append(store, 6, 'scim', 'scim.group.patch', 'group:blue', { before: 1, after: 1 });
  await append(store, 7, 'user:deleted', 'session.update', 'session:unknown');
  const result = await investigate(store, admin, { ...teamFilters(search), teams: ['group:red', 'group:blue'] }, clock);
  assert.deepEqual(ids(result.events), ['a6', 'a4']);
  assert.equal(result.events[0]?.authority, 'user:deleted');
  assert.deepEqual(result.coverage.gaps, [{ reason: 'membership unknown', team: 'group:blue', since: at(6), until: at(10) }]);
});

test('real retention anchor, current-only opt-in and exact gaps survive export. A changed roster invalidates the snapshot', async () => {
  const store = createMemoryStore();
  const { call } = fixture(store, true, 1);
  const person = await store.upsertUserBySub({ sub: 'idp', role: 'member', groups: ['red'], email: 'private@test' });
  await append(store, -2, 'user:manager', 'group.create', 'group:red');
  await append(store, 1, 'user:' + person.id, 'session.update', 'session:old');
  await append(store, 3, 'user:manager', 'user.local-groups', 'user:deleted', { localGroups: ['red'] });
  await append(store, 4, 'user:deleted', 'session.update', 'session:observed');
  const config = parseConfig(JSON.stringify({ instance: { name: 'Local', baseUrl: 'http://localhost', pack: '/tmp' }, dev: { enabled: true }, policy: { retention: { auditDays: 1 } } }));
  assert.equal((await runRetention({ store, config, now: () => new Date(clock.now) })).auditTrimmed, 1);
  const query = new URLSearchParams({ team: 'group:red', mode: 'members', since: at(-3), until: at(6) });
  const history = await call(path + '?' + query);
  assert.deepEqual(ids(history.events), ['a4']);
  const current = await call(path + '?' + query + '&current=1');
  const issue = await call(path + '/report?snapshot=' + current.snapshot, 'POST');
  const report = await call(issue.href);
  assert.deepEqual(ids(report.events), ['a4', 'a2']);
  assert.equal(report.events[1].basis, 'current-only');
  assert.equal(report.coverage.observed, 1);
  assert.equal(report.coverage.currentOnly, 1);
  assert.deepEqual(report.coverage.gaps, [
    { since: at(-3), until: at(0), reason: 'beyond retention' },
    { since: at(0), until: at(1), reason: 'before first retained evidence' },
    { since: at(1), until: at(6), reason: 'membership unknown', team: 'group:red' },
  ]);
  query.set('until', at(1));
  const quiet = await call(path + '?' + query);
  assert.equal(quiet.state, 'empty');
  assert.deepEqual(quiet.coverage.gaps, report.coverage.gaps.slice(0, 2));
  query.set('until', at(-1));
  assert.equal((await call(path + '?' + query)).state, 'expired');
  await store.deleteUser(person.id);
  await call(issue.href, 'GET', 410);
});

test('denial precedes reads, empty differs from unavailable and exports can be independently disabled', async () => {
  const store = createMemoryStore();
  const { call, state } = fixture(store, false);
  const empty = await call(path + '?' + search);
  assert.equal(empty.state, 'empty');
  assert.equal(empty.exportsEnabled, false);
  await call(path + '/report?snapshot=' + empty.snapshot, 'POST', 403);
  assert.throws(() => teamFilters(new URLSearchParams({ team: 'group:red', mode: 'members', since: '2026-11-01T00:00', until: at(1) })));
  let reads = 0;
  store.listAudit = async () => { reads++; throw Error('sensitive'); };
  state.role = 'member';
  await call(path + '?' + search, 'GET', 403);
  assert.equal(reads, 0);
  state.role = 'admin';
  assert.doesNotMatch(JSON.stringify(await call(path + '?' + search, 'GET', 503)), /sensitive|observed/);
});

test('a modified chain fails closed', async () => {
  const store = createMemoryStore();
  const { call } = fixture(store);
  const row = await append(store, 2, 'user:lead', 'project.create', 'project:summit');
  store.listAudit = async () => [{ ...row, actor: 'user:other' }];
  await call(path + '?' + search, 'GET', 503);
});

test('resource changes follow historical group visibility, share expiry and removal, including outside actors', async () => {
  const store = createMemoryStore();
  const project = 'project:work';
  await append(store, 0, 'user:manager', 'project.create', project, { visibility: { groups: ['studio'] } });
  await append(store, 1, 'user:outside', 'session.update', 'session:work', { projectId: 'work' });
  await append(store, 2, 'user:outside', 'session.view', 'session:work', { projectId: 'work' });
  await append(store, 3, 'user:manager', 'project.sharing', project, { groups: [{ group: 'studio', expiresAt: at(5) }] });
  await append(store, 4, 'user:outside', 'project.file-upload', project, { name: 'confidential' });
  await append(store, 5, 'user:outside', 'session.update', 'session:work', { projectId: 'work' });
  await append(store, 6, 'user:manager', 'project.sharing', project, { groups: [{ group: 'studio' }] });
  await append(store, 7, 'user:manager', 'project.update', project, { visibility: 'private' });
  await append(store, 8, 'user:outside', 'session.update', 'session:work', { projectId: 'work' });
  const result = await investigate(store, admin, { ...teamFilters(search), teams: ['group:studio'], mode: 'resources' }, clock);
  assert.deepEqual(ids(result.events), ['a8', 'a7', 'a5', 'a4', 'a2']);
  assert.doesNotMatch(JSON.stringify(result.events), /confidential/);
});

test('incident reopens with permitted pins and exact partner preselection, with a return link to the same timeline', async () => {
  const require = createRequire(import.meta.url);
  const { JSDOM } = require('jsdom');
  const { renderTeamAudit, incidentReturn } = require('../console/team-audit.js');
  const dom = new JSDOM('<main></main>', { url: 'https://work.test/admin#/audit' });
  const win = dom.window;
  const main = win.document.querySelector('main');
  const el = (tag: string, attrs: Record<string, unknown> = {}, ...children: unknown[]) => {
    const node = win.document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, String(v));
    }
    node.append(...children.flat().filter(v => v != null));
    return node;
  };
  const store = createMemoryStore();
  const { call } = fixture(store);
  await append(store, 0, 'user:admin', 'programme.member.add', 'programme:blue', { user: 'pat' });
  await append(store, 2, 'user:pat', 'session.update', 'session:poster');
  const query = new URLSearchParams(search);
  query.set('team', 'group:programme-blue');
  query.set('pin', 'a2');
  try {
    await renderTeamAudit(main, query, { el, api: call, canAction: () => true });
    const hash = win.location.hash;
    assert.match(hash, /^#\/audit\?snapshot=.*&pin=a2$/);
    assert.match(main.textContent, /Actions by members/);
    assert.match(main.textContent, /Changes to team resources/);
    assert.match(main.textContent, /Unresolved checks/);
    assert.match(main.textContent, /Australia\/Brisbane/);
    assert.match(main.querySelector('time').textContent, /12:00:00/);
    assert.equal(main.querySelector('time').dateTime, at(2));
    const paged = new URLSearchParams(hash.split('?')[1]);
    paged.set('cursor', 'page2');
    const data = await call(path + '?' + query);
    let issued = '';
    main.replaceChildren();
    await renderTeamAudit(main, paged, { el, canAction: () => true, api: async (url: string, init?: { method: string }) => {
      if (init?.method === 'POST') {
        issued = url;
        return call(url, 'POST');
      }
      return { ...data, snapshot: paged.get('snapshot'), next: 'page3' };
    } });
    await [...main.querySelectorAll('button')].find(b => b.textContent === 'Create redacted report').onclick();
    assert.equal(issued, path + '/report?' + hash.split('?')[1]);
    assert.equal(win.location.hash, hash.replace('&pin=', '&cursor=page2&pin='));
    const handoff = main.querySelector('a[href^="#/home?task=block-partner"]').hash;
    const params = new URLSearchParams(handoff.split('?')[1]);
    assert.equal(params.get('target'), 'person:blue:pat');
    const pagedHash = win.location.hash;
    assert.equal(incidentReturn(params), pagedHash);
    assert.equal(incidentReturn(new URLSearchParams({ returnTo: 'https://other.test' })), '');
    await renderHomeTasksView(main, params, {
      win, el, canAction: () => true, canView: () => true,
      session: { console: { views: { programmes: true }, actions: ['programme.manage'] } },
      api: async path => path.endsWith('programmes') ? { programmes: [{ id: 'red', name: 'Red' }, { id: 'blue', name: 'Blue' }] }
        : { people: [{ id: 'pat', name: 'Pat', email: 'pat@test' }] },
    });
    assert.match(main.querySelector('.home-handoff-card').textContent, /Blue/);
    assert.equal(main.querySelector('.home-task-header a').hash, pagedHash);
    assert.equal(incidentReturn(new URLSearchParams(main.querySelector('.home-handoff-card a').hash.split('?')[1])), pagedHash);
  } finally { win.close(); }
});

test('Postgres adapter reads driver-shaped rows with the same IDs as memory, even without a listening database', async t => {
  const { default: pg } = await import('pg');
  const { createPostgresStore } = await import('../server/src/store/postgres.ts');
  const source = createMemoryStore();
  await journey(source);
  const rows = (await source.listAudit()).map(e => ({
    seq: String(e.seq), at: new Date(e.at), actor: e.actor, action: e.action, subject: e.subject,
    payload: e.payload ?? null, prev_hash: e.prevHash, hash: e.hash, mac: e.mac ?? null,
  }));
  const proto = pg.Pool.prototype as unknown as { query(sql: string): Promise<unknown> };
  t.mock.method(proto, 'query', async (sql: string) => {
    if (sql === 'select * from audit_log order by seq asc') return { rows };
    if (sql === 'select seq, hash from audit_anchor where id = 1') return { rows: [] };
    if (sql === 'select principal, action, resource, effect from grants') return { rows: await source.listGrants() };
    assert.fail(sql);
  });
  const postgres = await createPostgresStore('postgres://localhost/fixture');
  try {
    const initial = await investigate(postgres, admin, teamFilters(search), clock);
    assert.deepEqual(ids(initial.events), ['a6', 'a12', 'a5', 'a4']);
    assert.deepEqual(initial, await investigate(source, admin, initial.snapshot, clock));
  } finally { await postgres.close(); }
});

test('session gate denies a support account before parsing filters and rechecks authority on download', async t => {
  const { buildApp } = await import('../server/src/api/app.ts');
  const { ResponseCapture } = await import('../server/src/agents/project-requests.ts');
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const pack = await mkdtemp(tmpdir() + '/team-audit-');
  t.after(() => rm(pack, { recursive: true, force: true }));
  await mkdir(pack + '/catalog/assets', { recursive: true });
  await writeFile(pack + '/catalog/assets/index.json', JSON.stringify({ version: 1, assets: [] }));
  const config = parseConfig(JSON.stringify({ instance: { name: 'Summit', baseUrl: 'http://localhost', pack },
    policy: { activity: { auditSessionUpdates: false } }, rateLimit: { enabled: false },
    dev: { enabled: true, users: [{ email: 'support@test', groups: ['staff'] }] } }));
  const store = createMemoryStore();
  store.setAuditMacKey?.(macKey);
  const app = buildApp({ config, store, secrets: { session: secret, link: 'links' } });
  let cookie = '';
  async function request(url: string, method = 'GET') {
    const req = new IncomingMessage(new Socket());
    req.url = url;
    req.method = method;
    req.headers = { cookie, host: 'localhost' };
    req.push(null);
    const res = new ResponseCapture();
    await app(req, res as unknown as ServerResponse);
    req.socket.destroy();
    return res;
  }
  const login = await request('/api/auth/dev?email=support@test');
  cookie = [login.getHeader('set-cookie') as string | string[]].flat().find(c => c.startsWith('lw_session='))!.split(';')[0]!;
  const denied = await request(path);
  assert.equal(denied.statusCode, 403);
  assert.doesNotMatch(Buffer.concat(denied.chunks).toString(), /total|count|observed|coverage/);
  const grant = { principal: 'group:staff', action: 'audit.export', resource: '*', effect: 'allow' as const };
  await store.putGrant(grant);
  const timeline = await request(path + '?' + search);
  assert.equal(timeline.statusCode, 200);
  const page = JSON.parse(Buffer.concat(timeline.chunks).toString());
  assert.match(page.coverage.limits, /Routine saves/);
  const issued = await request(path + '/report?snapshot=' + page.snapshot, 'POST');
  assert.equal(issued.statusCode, 200);
  const link = JSON.parse(Buffer.concat(issued.chunks).toString()).href;
  await store.deleteGrant(grant);
  assert.equal((await request(link)).statusCode, 403);
});

test('programme and company creation establish empty rosters before a partner reopens', async () => {
  const store = createMemoryStore();
  await append(store, 2, 'user:manager', 'programme.create', 'programme:blue');
  await append(store, 3, 'user:manager', 'programme.company.create', 'programme:blue', { company: 'north' });
  await append(store, 4, 'user:pat', 'session.update', 'session:before');
  await append(store, 5, 'user:manager', 'programme.member.reopen', 'user:pat',
    { groups: ['company-north'], memberships: ['blue'] });
  await append(store, 6, 'user:pat', 'session.update', 'session:after');
  for (const [team, created] of [['group:programme-blue', 2], ['group:company-north', 3]] as const) {
    const result = await investigate(store, admin, { ...teamFilters(search), teams: [team] }, clock);
    assert.deepEqual(ids(result.events), ['a5']);
    assert.deepEqual(result.coverage.gaps, [{ team, since: at(1), until: at(created), reason: 'membership unknown' }]);
  }
});

test('a retention sweep during the row read verifies against the advanced anchor', async () => {
  const store = createMemoryStore();
  await append(store, -1, 'user:owner', 'project.create', 'project:summit');
  await append(store, 2, 'user:owner', 'project.update', 'project:summit');
  const list = store.listAudit.bind(store);
  const { seq, hash } = (await list())[0]!;
  store.listAudit = async () => {
    await store.setAuditAnchor({ seq, hash });
    await store.trimAudit(seq);
    return list();
  };
  const result = await investigate(store, admin, { ...teamFilters(search), mode: 'resources' }, clock);
  assert.deepEqual(ids(result.events), ['a2']);
  assert.equal(result.snapshot.anchor, seq);
});

test('programme and company denies apply to their group aliases in both modes', async () => {
  const store = createMemoryStore();
  const { call } = fixture(store);
  for (const kind of ['programme', 'company']) {
    await store.putGrant({ principal: '*', action: 'audit.export', resource: kind + ':blue', effect: 'deny' });
    for (const mode of ['members', 'resources']) {
      const query = new URLSearchParams(search);
      query.set('team', 'group:' + kind + '-blue');
      query.set('mode', mode);
      await call(path + '?' + query, 'GET', 403);
    }
  }
});

test('current membership gives identical denials for missing and inaccessible private projects', async () => {
  const store = createMemoryStore();
  const { state, call } = fixture(store);
  state.id = (await store.upsertUserBySub({ sub: 'reader', email: 'reader@test', groups: [], role: 'member' })).id;
  state.role = 'member';
  await store.putGrant({ principal: 'user:' + state.id, action: 'audit.export', resource: '*', effect: 'allow' });
  const url = path + '?' + search + '&current=1';
  const missing = await call(url, 'GET', 403);
  await store.putProject({ id: 'summit', name: 'Private', visibility: 'private', ownerId: 'other', createdAt: at(0) });
  assert.deepEqual(await call(url, 'GET', 403), missing);
  await store.putProjectMember({ projectId: 'summit', userId: state.id, role: 'viewer', addedBy: 'user:other', addedAt: at(1) });
  await call(url);
});

test('resource timelines include lifecycle, branding, version and invitation mutations but exclude view-as', async () => {
  const store = createMemoryStore();
  const actions = ['programme.exit', 'programme.exit.schedule', 'programme.exit.cancel', 'programme.exit.change',
    'programme.limits', 'programme.company.kit', 'programme.company.logo', 'programme.company.profile.settings',
    'programme.template.retire', 'session.version.save', 'session.version.annotate', 'agent.project-invite'];
  for (const action of [...actions, 'programme.view-as.end']) {
    const subject = action.startsWith('programme.company.') ? 'company:north' : action.startsWith('session.') ? 'session:s'
      : action.startsWith('agent.') ? 'project:summit' : 'programme:blue';
    await append(store, 2, 'user:manager', action, subject, subject === 'session:s' ? { projectId: 'summit' } : {});
  }
  const result = await investigate(store, admin, { ...teamFilters(search), mode: 'resources',
    teams: ['group:programme-blue', 'group:company-north', 'project:summit'] }, clock);
  assert.deepEqual(result.events.map(e => e.action), actions.reverse());
});

test('empty sharing settings preserve legacy groups until explicit removal', async () => {
  const store = createMemoryStore();
  await append(store, 0, 'user:m', 'project.create', 'project:w', { visibility: { groups: ['studio'] } });
  await append(store, 1, 'user:m', 'project.sharing', 'project:w', { groups: [], settings: { viewersCanExport: false } });
  await append(store, 2, 'user:x', 'session.update', 'session:s', { projectId: 'w' });
  await append(store, 3, 'user:m', 'project.sharing', 'project:w', { groups: [], visibility: 'private' });
  await append(store, 4, 'user:x', 'session.update', 'session:s', { projectId: 'w' });
  await append(store, 5, 'user:m', 'project.sharing', 'project:w', { groups: [{ group: 'studio' }] });
  await append(store, 6, 'user:m', 'project.sharing', 'project:w', { groups: [] });
  await append(store, 7, 'user:x', 'session.update', 'session:s', { projectId: 'w' });
  const result = await investigate(store, admin, { ...teamFilters(search), mode: 'resources', teams: ['group:studio'] }, clock);
  assert.deepEqual(ids(result.events), ['a7', 'a6', 'a4', 'a3', 'a2']);
});

test('a report expiring during verification leaves no download entry', async () => {
  const store = createMemoryStore();
  const { state, call } = fixture(store);
  const page = await call(path + '?' + search);
  const issue = await call(path + '/report?snapshot=' + page.snapshot, 'POST');
  const list = store.listAudit.bind(store);
  store.listAudit = async () => {
    state.now = Date.parse(issue.expiresAt);
    return list();
  };
  await call(issue.href, 'GET', 410);
  assert.deepEqual((await list()).map(e => e.action), ['audit.report.issue']);
});
