// SPDX-License-Identifier: MPL-2.0
/**
 * The event feed and its subscriptions (server/src/events): what leaves and what never
 * does, order and replay, a receiver that fails, and one sender per subscription.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AuditEvent } from '../server/src/audit/chain.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { buildApp } from '../server/src/api/app.ts';
import { classifyAccountRoute } from '../server/src/agents/account.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { feedEvent, readFeed, topicOf } from '../server/src/events/feed.ts';
import { createEventSender, EVENT_MAX_FAILURES, type EventSender } from '../server/src/events/sender.ts';
import type { EventSubscriptionRecord, EventSubscriptionStore } from '../server/src/events/store.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { withFreshPostgres } from './pg-test-schema.ts';

const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); });
const row = (seq: number, action: string, extra: Partial<AuditEvent> = {}): AuditEvent => ({ seq, at: '2026-06-01T00:00:00.000Z', actor: 'user:u1', action, subject: `delivery:d${seq}`, prevHash: '', hash: '', ...extra });

test('an event names a record and closed facts, and nothing a person wrote', () => {
  const event = feedEvent(row(7, 'delivery.failed', { payload: { name: 'Secret launch.png', format: 'png', attempt: 2, destinationId: 'dam', email: 'a@b.c', state: 'a sentence of words' } }), ['deliveries'])!;
  assert.deepEqual(event, { id: 'evt_7', seq: 7, at: '2026-06-01T00:00:00.000Z', type: 'delivery.failed', topic: 'deliveries', subject: 'delivery:d7', by: 'person', facts: { format: 'png', attempt: 2, destinationId: 'dam' } });
  assert.equal(feedEvent(row(8, 'delivery.failed'), ['brand']), null);
  assert.equal(feedEvent(row(8, 'delivery.failed', { subject: 'tag:Ann Example' }), ['deliveries']), null);
  assert.equal(feedEvent(row(8, 'delivery.failed', { actor: 'user:svc_1' }), ['deliveries'])!.by, 'service');
  for (const action of ['auth.login', 'token.create', 'user.disable', 'grant.create', 'invite.create', 'scim.user.create', 'policy.overlay.edit', 'approval.comment', 'comment.create', 'project.member.add', 'programme.member.add', 'event-subscription.create']) {
    assert.equal(topicOf(action), null, `${action} is in no topic`);
  }
});

test('a page goes on from its cursor and never skips an event it could not fit', async () => {
  const log = [row(1, 'auth.login'), row(2, 'delivery.created'), row(3, 'auth.login'), row(4, 'delivery.failed'), row(5, 'auth.login')];
  const list = async (from: number, limit: number) => log.filter((e) => e.seq > from).slice(0, limit);
  const one = await readFeed(list, 0, ['deliveries'], 1);
  assert.deepEqual([one.events.map((e) => e.seq), one.cursor, one.more], [[2], 3, true]);
  const two = await readFeed(list, one.cursor, ['deliveries'], 1);
  assert.deepEqual([two.events.map((e) => e.seq), two.cursor, two.more], [[4], 5, false]);
});

async function leases(a: EventSubscriptionStore, b: EventSubscriptionStore): Promise<void> {
  const at = '2020-01-01T00:00:00.000Z', id = `evs_${process.pid}_${Date.now()}`;
  const record: EventSubscriptionRecord = { id, label: 'L', url: 'https://x.test/', topics: ['deliveries'], state: 'active', cursor: 3, failures: 0, nextAttemptAt: at, createdBy: 'u', createdAt: at, updatedAt: at };
  await a.putEventSubscription(record);
  assert.deepEqual(await b.getEventSubscription(id), record);
  const won = (await Promise.all([a.claimEventSubscription('one', at, 1000), b.claimEventSubscription('two', at, 1000)])).filter(Boolean);
  assert.equal(won.length, 1, 'one server holds it');
  const owner = (await a.settleEventSubscription(id, 'nobody', { cursor: 9, failures: 0, state: 'active', nextAttemptAt: at })) ? 'nobody' : 'held';
  assert.equal(owner, 'held');
  // A lapsed lease is taken over, and the old holder's result no longer counts.
  assert.ok(await b.claimEventSubscription('three', '2020-01-01T00:00:02.000Z', 1000));
  for (const old of ['one', 'two']) assert.equal(await a.settleEventSubscription(id, old, { cursor: 9, failures: 0, state: 'active', nextAttemptAt: at }), false);
  // So does a replay while a send is in flight.
  assert.equal((await a.updateEventSubscription(id, { cursor: 0 }, at))!.cursor, 0);
  assert.equal(await b.settleEventSubscription(id, 'three', { cursor: 9, failures: 0, state: 'active', nextAttemptAt: at }), false);
  assert.ok(await a.claimEventSubscription('four', at, 1000));
  assert.equal(await a.settleEventSubscription(id, 'four', { cursor: 5, failures: 1, state: 'active', nextAttemptAt: at, lastError: 'no' }), true);
  assert.deepEqual(await b.getEventSubscription(id), { ...record, cursor: 5, failures: 1, lastError: 'no' });
  await a.updateEventSubscription(id, { state: 'paused', topics: ['brand'] }, at);
  assert.equal(await a.claimEventSubscription('five', '2030-01-01T00:00:00.000Z', 1000), null);
  assert.deepEqual((await b.listEventSubscriptions()).find((r) => r.id === id)!.topics, ['brand']);
  assert.equal(await b.deleteEventSubscription(id), true);
  assert.equal(await b.deleteEventSubscription(id), false);
}
test('memory: one server sends at a time', async () => { const store = createMemoryStore(); await leases(store, store); });
test('Postgres: one server sends at a time', { skip: !process.env.LW_TEST_DATABASE_URL && 'set LW_TEST_DATABASE_URL' }, async () => {
  const { createPostgresStore } = await import('../server/src/store/postgres.ts');
  await withFreshPostgres(process.env.LW_TEST_DATABASE_URL!, async (a) => {
    const b = await createPostgresStore(process.env.LW_TEST_DATABASE_URL!);
    try { await leases(a, b); } finally { await b.close(); }
  });
});

const webhook = 'hook';
async function boot() {
  const store = createMemoryStore();
  let clock = Date.now(), sender: EventSender | undefined, status = 200;
  const got: Array<{ body: any; id: string }> = [];
  const config = parseConfig(JSON.stringify({ instance: { name: 'Events', baseUrl: 'http://localhost', pack: '/nonexistent' }, rateLimit: { enabled: false },
    automation: { callbacks: { allowedOrigins: ['https://hooks.test'] } }, dev: { enabled: true, users: [{ email: 'owner@test', groups: ['owner'] }, { email: 'maker@test', groups: ['member'] }] } }));
  const app = buildApp({ config, store, blobs: createMemoryBlobStore(), secrets: { session: 'sT', link: 'lT', webhook }, now: () => new Date(clock),
    onEventSender: (value) => { sender = value; },
    fetchImpl: (async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://hooks.test/lolly');
      const headers = new Headers(init.headers), body = String(init.body);
      assert.equal(headers.get('x-lolly-signature'), `sha256=${createHmac('sha256', webhook).update(`${headers.get('x-lolly-timestamp')}.${body}`).digest('hex')}`);
      got.push({ body: JSON.parse(body), id: headers.get('x-lolly-delivery-id')! });
      return new Response(null, { status });
    }) as typeof fetch });
  const server = createServer((req, res) => void app(req, res)); servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const as = async (email: string) => {
    const cookie = (await fetch(`${base}/api/auth/dev?email=${email}`, { redirect: 'manual' })).headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
    return (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, { method, headers: { cookie, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };
  const happen = (action: string) => store.appendAudit({ at: new Date(clock).toISOString(), actor: 'system', action, subject: 'delivery:d1', payload: { state: 'done', name: 'Private name' } });
  return { store, as, got, happen, tick: () => sender!.tick(), later: (ms: number) => { clock += ms; }, answer: (n: number) => { status = n; } };
}
const PATH = '/api/v1/event-subscriptions';

test('a receiver gets new events in order, and again from any point it asks for', async () => {
  const t = await boot(); const owner = await t.as('owner@test'), maker = await t.as('maker@test');
  await t.happen('delivery.created');
  const input = { label: 'Site', url: 'https://hooks.test/lolly', topics: ['deliveries'] };
  for (const [method, path] of [['GET', PATH], ['POST', PATH], ['GET', '/api/v1/events']] as const) assert.equal((await maker(method, path, method === 'POST' ? input : undefined)).status, 403);
  assert.equal((await owner('POST', PATH, { ...input, url: 'https://elsewhere.test/' })).status, 422);
  for (const bad of [{ ...input, topics: ['auth'] }, { ...input, topics: [] }, { ...input, extra: 1 }, { url: input.url, topics: input.topics }, { ...input, from: 9999 }]) assert.equal((await owner('POST', PATH, bad)).status, 400, JSON.stringify(bad));
  const made = await owner('POST', PATH, input);
  assert.equal(made.status, 201, await made.clone().text());
  const { subscription } = await made.json() as { subscription: { id: string } };

  assert.equal(await t.tick(), 0, 'what happened before it was added is not sent');
  await t.happen('delivery.failed'); await t.happen('auth.login'); await t.happen('delivery.delivered');
  t.later(6000);
  assert.equal(await t.tick(), 2);
  assert.deepEqual(t.got[0]!.body.events.map((e: any) => e.type), ['delivery.failed', 'delivery.delivered']);
  assert.equal(JSON.stringify(t.got).includes('Private name'), false);
  t.later(6000); assert.equal(await t.tick(), 0); assert.equal(t.got.length, 1, 'nothing new, nothing sent');

  const feed = await (await owner('GET', '/api/v1/events?topics=deliveries')).json() as { events: Array<{ seq: number; type: string }> };
  assert.equal(feed.events[0]!.type, 'delivery.created');
  assert.equal((await owner('GET', '/api/v1/events?topics=auth')).status, 400);
  assert.equal((await owner('POST', `${PATH}/${subscription.id}/replay`, { from: feed.events[0]!.seq })).status, 200);
  assert.equal(await t.tick(), 3);
  assert.deepEqual(t.got[1]!.body.events.map((e: any) => e.id), feed.events.map((e) => `evt_${e.seq}`), 'a repeat carries the same ids');

  assert.equal((await owner('PATCH', `${PATH}/${subscription.id}`, { state: 'paused' })).status, 200);
  await t.happen('delivery.failed'); t.later(6000); assert.equal(await t.tick(), 0);
  await owner('PATCH', `${PATH}/${subscription.id}`, { state: 'active' }); assert.equal(await t.tick(), 1, 'it goes on from where it paused');
  assert.equal((await owner('DELETE', `${PATH}/${subscription.id}`)).status, 204);
  assert.equal((await owner('DELETE', `${PATH}/${subscription.id}`)).status, 404);
});

test('a failing receiver is tried again, then stopped and its owner told, and loses nothing', async () => {
  const t = await boot(); const owner = await t.as('owner@test');
  const { subscription: { id } } = await (await owner('POST', PATH, { label: 'Site', url: 'https://hooks.test/lolly', topics: ['deliveries'] })).json() as { subscription: { id: string } };
  await t.happen('delivery.failed'); t.answer(500);
  let waited = 0;
  for (let i = 0; i < 500 && (await t.store.getEventSubscription(id))!.state === 'active'; i++) { await t.tick(); t.later(600_000); waited += 600_000; }
  assert.equal(t.got.length, EVENT_MAX_FAILURES);
  assert.ok(waited > 20 * 3600_000 && waited < 30 * 3600_000, `about a day, not ${waited / 3600_000} h`);
  assert.equal(new Set(t.got.map((g) => g.id)).size, 1, 'every attempt has the same delivery id');
  assert.equal((await t.store.getEventSubscription(id))!.state, 'stopped');
  t.answer(200);
  assert.equal((await owner('PATCH', `${PATH}/${id}`, { state: 'active' })).status, 200);
  assert.equal(await t.tick(), 1);
  assert.equal(t.got.at(-1)!.body.events[0].type, 'delivery.failed');

  // Rows retention removed are reported, never passed over in silence.
  const last = await t.happen('auth.login');
  await t.store.setAuditAnchor({ seq: last.seq, hash: last.hash }); await t.store.trimAudit(last.seq);
  await t.happen('delivery.delivered'); t.later(6000); await t.tick();
  assert.equal(t.got.at(-1)!.body.removedThroughSeq, last.seq);
});

test('an agent never decides where events go', () => {
  for (const [method, path] of [['POST', PATH], ['PATCH', `${PATH}/:id`], ['POST', `${PATH}/:id/replay`], ['DELETE', `${PATH}/:id`]] as const) assert.equal(classifyAccountRoute(method, path), 'never');
});

test('a sender alone never sends to an address the instance stopped approving', async () => {
  const store = createMemoryStore(); await store.appendAudit({ at: new Date().toISOString(), actor: 'system', action: 'delivery.failed', subject: 'delivery:1' });
  const at = new Date().toISOString();
  await store.putEventSubscription({ id: 'evs_1', label: 'L', url: 'https://gone.test/', topics: ['deliveries'], state: 'active', cursor: 0, failures: 0, nextAttemptAt: at, createdBy: 'u', createdAt: at, updatedAt: at });
  await createEventSender({ store, secret: 's', instance: 'I', allowed: () => false, now: () => new Date(), fetchImpl: (async () => { throw new Error('sent'); }) as unknown as typeof fetch }).tick();
  assert.match((await store.getEventSubscription('evs_1'))!.lastError!, /does not approve/);
});
