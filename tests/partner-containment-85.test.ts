// SPDX-License-Identifier: MPL-2.0
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mountPartnerContainment } from '../console/partner-containment.js';
import { workHttp } from './work-http.ts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildApp } from '../server/src/api/app.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { linkPath, type LinkRecord } from '../server/src/links/sign.ts';
import { createPostgresStore } from '../server/src/store/postgres.ts';
import { mintInviteToken } from '../server/src/access/invite-token.ts';
import { mintGuestCookie, readMemberSession } from '../server/src/iam/sessions.ts';
import { hashServiceSecret } from '../server/src/iam/service-tokens.ts';
import { EXIT_ROW_BOUND } from '../server/src/programmes/exit.ts';
import { joinThroughDomain } from '../server/src/programmes/domain-routes.ts';
import type { HoldScope, IncidentReceipt } from '../server/src/programmes/hold.ts';
import type { previewContainment } from '../server/src/programmes/containment.ts';

type Preview = Awaited<ReturnType<typeof previewContainment>> & { expires: number; proof: string };
const endpoint = '/api/v1/partner-containment';
const at = '2026-01-01T00:00:00Z';
const until = '2099-01-01T00:00:00Z';
const scope = { programmeId: 'east', companyId: 'summit' };
const groups = ['programme-east', 'company-summit'];
const token = 'lwt_' + 'a'.repeat(32);
const headers = { authorization: 'Bearer ' + token };

async function fixture(t: TestContext) {
  const store = createMemoryStore();
  const pack = await mkdtemp(join(tmpdir(), 'partner-85-'));
  t.after(() => rm(pack, { recursive: true, force: true }));
  for (const kind of ['assets', 'tools']) {
    await mkdir(join(pack, 'catalog', kind), { recursive: true });
    await writeFile(join(pack, 'catalog', kind, 'index.json'), JSON.stringify({ version: 1, [kind]: [] }));
  }
  const config = parseConfig(JSON.stringify({
    instance: { name: 'Harbour', baseUrl: 'http://localhost', pack }, rateLimit: { enabled: false },
    proxyAuth: { enabled: true, displayName: 'Proxy' },
    idp: { additional: [{ id: 'email', kind: 'password' }] },
    policy: { guestLinks: { enabled: true } },
    dev: { enabled: true, users: ['owner','delegate','dual','sole','staff','other'].map(name => ({
      email: name + '@summit.test', groups: name === 'owner' ? ['owner'] : [],
    })) },
  }));
  async function boot() {
    const app = buildApp({ config, store, blobs: createMemoryBlobStore(), secrets: { session: 'session', link: 'link', proxyAuth: 'proxy-secret' },
      listCollabRooms: () => [{ sessionId: 'room', toolId: 'card', memberCount: 1, writerCount: 1, observerCount: 0,
        members: [{ name: 'Guest', role: 'writer', joinedAt: 1 }], opsApplied: 0, startedAt: 1 }] });
    const server = await workHttp(app);
    t.after(server.close);
    return server.request;
  }
  const base = await boot();
  const get = (path: string, cookie = '') => base(path, { headers: { cookie }, redirect: 'manual' });
  const post = (path: string, cookie: string, body: unknown) => base(path, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const login = async (name: string) => {
    const res = await get('/api/auth/dev?email=' + name + '@summit.test');
    assert.equal(res.status, 302);
    const cookie = res.headers.getSetCookie().find(c => c.startsWith('lw_session='))!.split(';')[0]!;
    const user = await store.getUserBySub('dev:' + name + '@summit.test');
    assert.ok(user);
    return { cookie, id: user.id };
  };
  const [owner,delegate,dual,sole,staff,other] = await Promise.all([
    login('owner'),login('delegate'),login('dual'),login('sole'),login('staff'),login('other'),
  ]);
  const metadata = { createdBy: owner.id, createdAt: at, updatedAt: at };
  for (const id of ['east', 'west']) {
    await store.putProgramme({ ...metadata, id, version: 1, name: id, team: 'Studio' });
    await store.putCompany({ ...metadata, id: id === 'east' ? 'summit' : 'summit-west', name: 'Summit', programmeId: id });
    await store.putProject({ id, name: id, ownerId: dual.id, createdAt: at, visibility: { groups: ['programme-' + id] } });
  }
  await store.setLocalGroups(dual.id, [...groups,'programme-west','company-summit-west']);
  await store.setLocalGroups(sole.id, groups);
  await store.setLocalGroups(other.id, ['programme-west','company-summit-west']);
  await store.putGrant({ principal: 'user:' + delegate.id, action: 'programme.manage', resource: '*', effect: 'allow' });
  const permission = { principal: 'user:' + delegate.id, action: 'programme.contain', resource: '*', effect: 'allow' as const };
  await store.putApiToken({ id: 'agent', label: 'Press', role: 'member', groups, createdBy: 'user:' + owner.id, createdAt: at,
    tokenHash: hashServiceSecret(token), expiresAt: until });
  await store.createInvitation({ id: 'invite', email: 'invite@summit.test', groups, createdAt: at, invitedBy: 'user:' + owner.id });
  const domain = { ...metadata, domain: 'summit.test', proof: 'admin' as const, token: 'private-dns',
    rules: [{ ...scope, addedBy: owner.id, addedAt: at }] };
  await store.putPartnerDomain(domain);
  await store.putSession({ id: 'room', projectId: 'east', toolId: 'card', toolVersion: '1', inputs: {}, meta: {},
    createdBy: dual.id, updatedBy: dual.id, updatedAt: at, rev: 1 });
  const share: LinkRecord = { id: 'public', kind: 'share', target: { toolId: 'card' }, exp: Date.parse(until)/1000,
    createdBy: sole.id, createdAt: at };
  await store.putLink(share);
  await store.putLink({ ...share, id: 'guest', createdBy: owner.id, kind: 'guest-edit', target: { toolId: 'card', sessionId: 'room',
    audience: { mode: 'restricted', users: [], groups: ['company-summit'] } } });
  const guest = mintGuestCookie({ name: 'Guest', linkId: 'guest', inviter: owner.id, toolId: 'card', sessionRef: 'room' },
    'session', false, 3600).split(';')[0]!;
  await store.putDelivery({ id: 'queued', principal: 'user:' + sole.id, name: 'Flyer', state: 'queued', attempt: 0,
    createdAt: at, updatedAt: at, destinationId: 'printer', destinationVersion: '1', size: 4, sha256: 'digest', requestHash: 'request',
    format: 'pdf', contentType: 'application/pdf', sourceRef: 'private' });
  const preview = async (s: HoldScope = scope, cookie = owner.cookie) => {
    const r = await get(endpoint + '/preview?' + new URLSearchParams({ ...s }), cookie);
    assert.equal(r.status, 200);
    return await r.json() as Preview;
  };
  const body = (p: Preview, action = 'hold', key = 'command-' + action) => ({
    key, action, reason: 'Incident 85', reviewOwner: 'Studio', scope: p.scope, version: p.version, expires: p.expires, proof: p.proof,
  });
  const commit = (b: unknown, cookie = owner.cookie) => post(endpoint + '/commit', cookie, b);
  const access = async (cookie: string) => {
    const res = await get('/api/v1/projects', cookie);
    assert.equal(res.status, 200);
    return ((await res.json()) as { projects: { id: string }[] }).projects.map(p => p.id).sort();
  };
  const proxy = (email: string) => base('/api/auth/proxy', { redirect: 'manual',
    headers: { 'x-lw-proxy-auth': 'proxy-secret', ynh_user: email.split('@')[0]!, ynh_user_email: email } });
  return { proxy, store, boot, base, get, post, owner, delegate, dual, sole, staff, other, permission, preview, body, commit, access, guest, share };
}

test('read-only impact resolves ambiguous names, staff, identities, rooms and pending work without leaking credentials', async t => {
  const f = await fixture(t);
  const before = await f.store.listAudit();
  const p = await f.preview();
  assert.match(p.instance, /Harbour/);
  assert.equal(p.team, 'Studio');
  assert.equal(p.duplicateCompanies[0]?.programmeId, 'west');
  assert.equal(p.selectors[0]?.staffShareDomain, true);
  assert.equal(p.signIns.find(u => u.id === f.dual.id)?.identities[0]?.provider, 'dev');
  assert.deepEqual(p.signIns.find(u => u.id === f.dual.id)?.otherProgrammes, ['programme-west']);
  assert.equal(p.signIns.length, 2);
  assert.equal(p.tokens[0]?.id, 'agent');
  assert.equal(p.invitations[0]?.id, 'invite');
  assert.equal(p.automaticEnrolment[0]?.domain, 'summit.test');
  assert.equal(p.liveRooms?.[0]?.id, 'room');
  assert.equal(p.scheduledDeliveries[0]?.id, 'queued');
  assert.equal(p.sharedLinks.length, 2);
  assert.doesNotMatch(JSON.stringify(p), /private-dns|tokenHash|sourceRef/);
  assert.deepEqual(await f.store.listAudit(), before);
  assert.equal((await f.get(endpoint + '/preview?programmeId=east&domain=summit.test', f.owner.cookie)).status, 400);
  assert.equal((await f.get(endpoint, f.staff.cookie)).status, 403);
  assert.equal((await f.get(endpoint + '/preview?programmeId=west&companyId=summit', f.owner.cookie)).status, 404);
});

test('scoped hold denies a live guest, bearer, sign-in, public link and queued worker while preserving ownership and west', async t => {
  const f = await fixture(t);
  const session = '/api/auth/session';
  const service = () => f.base(session, { headers });
  assert.equal((await service()).status, 200);
  assert.equal((await f.get(session, f.guest)).status, 200);
  assert.deepEqual(await f.access(f.dual.cookie), ['east','west']);
  const ownership = await f.store.listProjects();
  const p = await f.preview();
  const responses = await Promise.all([f.commit(f.body(p)), f.commit(f.body(p))]);
  const receipt = await responses[0]!.json() as IncidentReceipt;
  assert.equal(responses[0]!.status, 200, JSON.stringify(receipt));
  assert.deepEqual(await responses[1]!.json(), receipt);
  assert.deepEqual(await (await f.commit(f.body(p))).json(), receipt, 'lost response replay');
  assert.equal((await f.commit({ ...f.body(p), reason: 'different' })).status, 409);
  assert.deepEqual(await f.store.listProjects(), ownership);
  assert.deepEqual(await f.store.listProgrammeExits(), []);
  assert.equal((await f.get(session, f.sole.cookie)).status, 401);
  assert.equal((await f.get('/api/auth/dev?email=sole@summit.test')).status, 403);
  assert.deepEqual(await f.access(f.dual.cookie), ['west']);
  assert.deepEqual(await f.access(f.other.cookie), ['west']);
  assert.equal((await f.get(session, f.staff.cookie)).status, 200);
  assert.equal((await f.get(session, f.guest)).status, 401);
  assert.equal((await service()).status, 401);
  assert.equal((await f.get(linkPath(f.share, 'link'))).status, 410);
  await f.post('/api/v1/deliveries/dispatch-due', f.owner.cookie, {});
  assert.match((await f.store.getDelivery('queued', 'user:' + f.sole.id))?.error ?? '', /restricted/);
  const partner = await f.store.getUser(f.other.id);
  const joined = await joinThroughDomain(f.store, async () => {}, partner!, { email: partner!.email, verified: true, via: 'partner-domain', newAccount: false });
  assert.ok(!joined.groups.includes('programme-east'));
  assert.match(receipt.pending.join(' '), /downloaded copies/);
  assert.ok(receipt.unaffected.some(x => x.includes('west')));
  const events = (await f.store.listAudit()).filter(e => e.action.startsWith('programme.containment.'));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.subject, 'incident:' + receipt.incident);
  assert.deepEqual(events[0]?.payload, { receipt });
  const replica = await f.boot();
  const history = await replica(endpoint, { headers: { cookie: f.owner.cookie } });
  assert.deepEqual(await history.json(), { receipts: [receipt] });
});

test('person choice leaves coworkers, other memberships and company credentials untouched', async t => {
  const f = await fixture(t);
  const p = await f.preview({ programmeId: 'east', userId: f.dual.id });
  assert.equal(p.signIns.length, 1);
  assert.equal(p.tokens.length, 0);
  assert.equal((await f.commit(f.body(p))).status, 200);
  assert.deepEqual(await f.access(f.dual.cookie), ['west']);
  assert.deepEqual(await f.access(f.sole.cookie), ['east']);
  assert.equal((await f.base('/api/auth/session', { headers })).status, 200);
});

test('permission loss, changed impact, forged scope, expired review and competing admins fail closed', async t => {
  const f = await fixture(t);
  const delegate = f.delegate.cookie;
  const read = await f.preview(scope, delegate);
  assert.equal(read.mayHold, false);
  assert.equal((await f.commit(f.body(read), delegate)).status, 403);
  await f.store.putGrant(f.permission);
  const delegated = await f.preview(scope, delegate);
  assert.ok(delegated.mayHold);
  await f.store.deleteGrant(f.permission);
  assert.equal((await f.commit(f.body(delegated), delegate)).status, 403);
  const p = await f.preview();
  assert.equal((await f.commit({ ...f.body(p), scope: { programmeId: 'west' } })).status, 409);
  assert.equal((await f.commit({ ...f.body(p), expires: 0 })).status, 409);
  await f.store.putLink({ ...f.share, id: 'later' });
  assert.equal((await f.commit(f.body(p))).status, 409);
  assert.deepEqual(await f.store.activeHolds(), []);
  const fresh = await f.preview();
  const result = await Promise.all(['admin-one','admin-two'].map(k => f.commit(f.body(fresh, 'hold', k))));
  assert.deepEqual(result.map(r => r.status).sort(), [200,409]);
});

test('verification, retry and fresh lift retain unresolved gaps and never restore expired rights, consent or tokens', async t => {
  const f = await fixture(t);
  const p = await f.preview();
  await f.commit(f.body(p));
  await f.store.putLink({ ...f.share, id: 'late' });
  const verify = await (await f.commit(f.body(await f.preview(), 'verify'))).json() as IncidentReceipt;
  assert.match(verify.failed.join(' '), /late/);
  const retry = await (await f.commit(f.body(await f.preview(), 'retry'))).json() as IncidentReceipt;
  assert.ok(retry.pending.length);
  assert.deepEqual(retry.revokedLinks, ['late']);
  assert.ok((await f.store.getLink('late'))?.revokedAt);
  const lift = await f.preview();
  await f.store.setTelemetryConsent(f.dual.id, false);
  await f.store.putMembership({ ...scope, userId: f.dual.id, email: 'dual@summit.test', endsAt: at, addedAt: at, addedBy: f.owner.id });
  assert.equal((await f.commit(f.body(lift, 'lift'))).status, 409);
  const receipt = await f.commit(f.body(await f.preview(), 'lift'));
  assert.equal(receipt.status, 200);
  assert.deepEqual(await f.store.activeHolds(), []);
  assert.deepEqual(await f.access(f.dual.cookie), ['west']);
  assert.equal((await f.store.getUser(f.dual.id))?.telemetryConsent, false);
  assert.equal((await f.base('/api/auth/session', { headers })).status, 401);
  assert.equal((await f.get('/api/auth/session', f.sole.cookie)).status, 401);
  assert.equal((await f.get('/api/auth/dev?email=sole@summit.test')).status, 302);
  const events = (await f.store.listAudit()).filter(e => e.action.startsWith('programme.containment.'));
  assert.deepEqual(events.map(e => e.payload?.receipt), await f.store.containmentHistory());
});

test('Exit row bound cannot silently exempt a partner from a temporary hold', async t => {
  const f = await fixture(t);
  for (let i = 0; i < EXIT_ROW_BOUND; i++) await f.store.putLink({ ...f.share, id: 'link-' + i });
  const review = await f.preview({ programmeId: 'east' });
  assert.deepEqual(review.overBound, [f.sole.id]);
  assert.equal((await f.commit(f.body(review))).status, 200);
  assert.equal((await f.get('/api/auth/session', f.sole.cookie)).status, 401);
  assert.ok((await f.store.getLink('link-' + (EXIT_ROW_BOUND - 1)))?.revokedAt);
});

test('overlapping holds survive rollback and only a fresh authorised review can lift each one', async t => {
  const f = await fixture(t);
  const person = { programmeId: 'east', userId: f.dual.id };
  assert.equal((await f.commit(f.body(await f.preview(person), 'hold', 'one-person'))).status, 200);
  assert.equal((await f.commit(f.body(await f.preview()))).status, 200);
  const old = process.env.LW_PARTNER_HOLDS;
  let rollback;
  try {
    process.env.LW_PARTNER_HOLDS = 'off';
    rollback = await f.boot();
  } finally {
    if (old === undefined) delete process.env.LW_PARTNER_HOLDS;
    else process.env.LW_PARTNER_HOLDS = old;
  }
  const read = async (s: HoldScope) => await (await rollback(endpoint + '/preview?' + new URLSearchParams({ ...s }),
    { headers: { cookie: f.owner.cookie } })).json() as Preview;
  assert.equal((await read({ programmeId: 'west' })).mayHold, false);
  assert.equal((await rollback('/api/auth/session', { headers: { cookie: f.sole.cookie } })).status, 401);
  const review = await read(scope);
  assert.ok(review.mayLift);
  assert.equal((await rollback(endpoint + '/commit', { method: 'POST', headers: { cookie: f.owner.cookie, 'content-type': 'application/json' },
    body: JSON.stringify(f.body(review, 'lift')) })).status, 200);
  assert.deepEqual(await f.store.activeHolds(), [person]);
  assert.deepEqual(await f.access(f.dual.cookie), ['west']);
  assert.equal((await f.commit(f.body(await read(person), 'lift', 'lift-again'))).status, 200);
  assert.deepEqual(await f.access(f.dual.cookie), ['east', 'west']);
});

test('console keeps the two choices separate and retries a lost response with the same confirmation', async t => {
  const f = await fixture(t);
  const { JSDOM } = createRequire(import.meta.url)('jsdom');
  const dom = new JSDOM('<main></main>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const host = doc.querySelector('main');
  const el = (tag: string, attrs: Record<string, unknown>, ...children: unknown[]) => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, String(value));
    }
    node.append(...children.flat().filter(v => v != null));
    return node;
  };
  const posts: unknown[] = [];
  let exits = 0;
  const api = async (path: string, options?: { body: unknown }) => {
    if (!options) return (await f.get(path, f.owner.cookie)).json();
    assert.equal(path, endpoint + '/commit');
    posts.push(options.body);
    const res = await f.commit(options.body);
    if (posts.length === 1) throw new Error('Lost response');
    return res.json();
  };
  const exitCard = () => { exits++; return el('p', {}, 'Review Exit'); };
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent.startsWith(label));
  const untilText = (text: string) => new Promise<void>((resolve, reject) => {
    const watch = new dom.window.MutationObserver(() => {
      if (!host.textContent.includes(text)) return;
      watch.disconnect();
      clearTimeout(timer);
      resolve();
    });
    const timer = setTimeout(() => { watch.disconnect(); reject(new Error(host.textContent)); }, 3000);
    watch.observe(host, { subtree: true, childList: true });
  });
  await mountPartnerContainment(host, scope, { el, api, exitCard });
  assert.match(host.textContent, /Staff also use summit.test/);
  assert.equal(exits, 0);
  button('End the partnership').click();
  assert.equal(exits, 1);
  assert.equal(posts.length, 0);
  button('Stop access temporarily').click();
  assert.doesNotMatch(host.textContent, /Review Exit/);
  host.querySelector('input').value = 'Verify a report';
  const lost = untilText('Result unknown');
  host.querySelector('[type=submit]').click();
  await lost;
  const retry = untilText('Verify now');
  host.querySelector('[type=submit]').click();
  await retry;
  assert.equal(exits, 1);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal((await f.store.containmentHistory()).length, 1);
  assert.match(host.textContent, /Coverage is incomplete/);
  assert.ok(button('Retry incomplete'));
  assert.ok(button('Review restriction'));
});

test('programme hold revokes a live child-company guest link but preserves a mixed audience', async t => {
  const f = await fixture(t);
  await f.store.putLink({ ...f.share, id: 'mixed', createdBy: f.owner.id, target: { toolId: 'card',
    audience: { mode: 'restricted', users: [], groups: ['company-summit', 'programme-west'] } } });
  assert.equal((await f.get('/api/auth/session', f.guest)).status, 200);
  const p = await f.preview({ programmeId: 'east' });
  assert.ok(p.sharedLinks.some(l => l.id === 'guest' && l.revoke));
  assert.equal((await f.commit(f.body(p))).status, 200);
  assert.ok((await f.store.getLink('guest'))?.revokedAt);
  assert.ok(!(await f.store.getLink('mixed'))?.revokedAt);
  assert.equal((await f.get('/api/auth/session', f.guest)).status, 401);
});

test('east-only delegation permits review and commit without west disclosures', async t => {
  const f = await fixture(t);
  const cookie = f.delegate.cookie;
  await f.store.deleteGrant({ ...f.permission, action: 'programme.manage' });
  for (const action of ['programme.manage', 'programme.contain']) {
    await f.store.putGrant({ ...f.permission, action, resource: 'programme:east' });
  }
  const p = await f.preview(scope, cookie);
  assert.deepEqual(p.duplicateCompanies, []);
  assert.deepEqual(p.signIns.flatMap(s => s.otherProgrammes), []);
  assert.doesNotMatch(JSON.stringify(p), /programme-west|company-summit-west/);
  assert.equal((await f.get(endpoint + '/preview?programmeId=west', cookie)).status, 403);
  assert.equal((await f.commit(f.body(await f.preview({ programmeId: 'west' })), cookie)).status, 403);
  assert.equal((await f.commit(f.body(p), cookie)).status, 200);
  // A wider reviewer records retained west access on the same incident.
  assert.equal((await f.commit(f.body(await f.preview(), 'verify'))).status, 200);
  assert.match(JSON.stringify(await f.preview()), /retains programme-west/);
  assert.doesNotMatch(JSON.stringify(await f.preview(scope, cookie)), /programme-west/);
  const history = await f.get(endpoint, cookie);
  assert.equal(history.status, 200);
  const { receipts } = await history.json() as { receipts: unknown[] };
  assert.equal(receipts.length, 1);
  assert.doesNotMatch(JSON.stringify(receipts), /programme-west/);
});

test('open admission refuses new held domain and invitation accounts before writing either', async t => {
  const f = await fixture(t);
  await f.store.createInvitation({ id: 'external', email: 'invited@other.test', groups, createdAt: at, invitedBy: 'user:' + f.owner.id });
  assert.equal((await f.commit(f.body(await f.preview()))).status, 200);
  for (const email of ['fresh@summit.test', 'invited@other.test']) {
    const res = await f.proxy(email);
    assert.equal(res.status, 403);
    assert.match(await res.text(), /PARTNER_HELD/);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.deepEqual(await f.store.findUsersByEmail(email), []);
  }
  assert.equal((await f.proxy('free@other.test')).status, 302);
});

test('held invitation cannot offer password setup and a held inviter cannot grant project access', async t => {
  const f = await fixture(t);
  await f.store.createInvitation({ id: 'setup', email: 'setup@other.test', groups, passwordSetup: true,
    createdAt: at, invitedBy: 'user:' + f.owner.id });
  const page = '/l/invite/' + mintInviteToken({ invitationId: 'setup', projectId: null, version: 1, shownTo: f.owner.id }, 'link');
  assert.match(await (await f.get(page)).text(), /Set a password/);
  await f.store.putGrant({ ...f.permission, principal: 'user:' + f.sole.id, action: 'user.invite' });
  await f.store.putProject({ id: 'private', name: 'Private', ownerId: f.sole.id, createdAt: at, visibility: 'private' });
  await f.store.createInvitation({ id: 'after', email: 'after@other.test', groups: [], createdAt: at,
    invitedBy: 'user:' + f.sole.id, projects: [{ projectId: 'private', role: 'viewer' }] });
  assert.equal((await f.commit(f.body(await f.preview()))).status, 200);
  assert.doesNotMatch(await (await f.get(page)).text(), /Set a password/);
  assert.equal((await f.proxy('after@other.test')).status, 302);
  // Partner RBAC also denies invitations. Check that the standing check
  // independently rejected this inviter before falling through to RBAC.
  const skip = (await f.store.listAudit()).find(e => e.action === 'invite.project.skip');
  assert.deepEqual(skip?.payload?.skipped, [{ projectId: 'private', reason: 'inviter-unavailable' }]);
  assert.equal(await f.store.getProjectMember('private', (await f.store.getUserBySub('proxy:after'))!.id), null);
});

test('device exchange signs only groups still effective after approval', async t => {
  const f = await fixture(t);
  const path = '/api/v1/auth/device';
  const d = await (await f.post(path, '', {})).json() as { userCode: string; deviceCode: string };
  await f.base('/activate', { method: 'POST', headers: { cookie: f.dual.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: d.userCode, decision: 'approve' }).toString() });
  assert.equal((await f.commit(f.body(await f.preview()))).status, 200);
  const result = await (await f.post(path + '/token', '', { deviceCode: d.deviceCode })).json() as { cookie: string };
  const signed = readMemberSession(result.cookie, 'session');
  assert.deepEqual(signed?.user.groups.slice().sort(), ['company-summit-west', 'partner', 'programme-west']);
});

test('Postgres serializes only containment, retries the entire review and bounds serialization failures', async t => {
  const { default: pg } = await import('pg');
  const sql: string[] = [];
  const conflict = Object.assign(new Error('serialization'), { code: '40001' });
  let failures = 1;
  const client = {
    release() {},
    async query(statement: string) {
      sql.push(statement);
      if (statement === 'commit' && failures-- > 0) throw conflict;
      return { rows: [], rowCount: 0 };
    },
  };
  t.mock.method(pg.Pool.prototype, 'connect', async () => client);
  const store = await createPostgresStore('postgres://localhost/test');
  t.after(() => store.close());
  let reviews = 0;
  const prepare = async () => {
    reviews++;
    await store.activeHolds();
    return { key: 'k', requestHash: 'h', receipt: { action: 'hold', incident: 'i', scope, at, actor: 'a',
      endSessions: [], revokedTokens: [], revokedLinks: [] } as unknown as IncidentReceipt };
  };
  await store.commitContainment('k', prepare);
  assert.equal(reviews, 2);
  assert.equal(sql.filter(s => s === 'begin isolation level serializable').length, 2);
  assert.deepEqual(sql.filter(s => /^lock table/i.test(s)), Array(2).fill('lock table partner_containment in share row exclusive mode'));
  assert.equal(sql.filter(s => s === 'rollback').length, 1);
  failures = 4;
  await assert.rejects(store.commitContainment('k', prepare), conflict);
  assert.equal(reviews, 5);
  assert.equal(sql.at(-1), 'rollback');
});
