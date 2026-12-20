// SPDX-License-Identifier: MPL-2.0
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { webcrypto } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { sha256Hex } from '../server/src/lib/crypto.ts';
import { buildSigner } from '../server/src/render/c2pa-signer.ts';
import { ProviderEgressError } from '../server/src/catalog/providers/egress.ts';
import { expandFileQuery } from '../server/src/render/read-ticket.ts';
import type { RenderEvidence } from '../server/src/render/evidence.ts';
import { newRender } from '../server/src/renders/request.ts';
import { durability, publicationKey, workFact } from '../server/src/renders/work-handoff.ts';
import { handoff, latestStatus } from '../console/work-rendering.js';
import type { RenderRecord } from '../server/src/renders/types.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';

const engineSpec: string = '@lolly/engine';
let signedExport: Uint8Array;
let plainPng: Uint8Array;
let pack: string;
let base: string;
let server: Server;
let putCount = 0;
let timeout = false;
let rejectPut = false;
let refuseAddress = false;
let rejectHead = false;
let schedulerNow: Date | undefined;
let restart: () => Promise<void>;
const originalToggle = process.env.LW_WORK_DELEGATION;
const store = createMemoryStore({ grants: [{ principal: 'group:delivery-reviewers', action: 'approval.act', resource: '*', effect: 'allow' }] });
const blobs = createMemoryBlobStore();
const objects = new Map<string, Uint8Array>();

before(async () => {
  delete process.env.LW_WORK_DELEGATION;
  const eng = await import(engineSpec) as {
    generateCaRoot: (o: object) => Promise<{ certDer: Uint8Array; pkcs8Der: Uint8Array }>;
    issueLeafCert: (o: object) => Promise<Uint8Array>;
    derToPem: (der: Uint8Array, label: string) => string;
    embedC2pa: (b: Uint8Array, f: string, o: object) => Promise<Uint8Array>;
  };
  const root = await eng.generateCaRoot({ commonName: 'Delivery Root', organization: 'Delivery Test', days: 3650 });
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as {
    publicKey: Parameters<typeof webcrypto.subtle.exportKey>[1]; privateKey: Parameters<typeof webcrypto.subtle.exportKey>[1];
  };
  const spkiDer = new Uint8Array(await webcrypto.subtle.exportKey('spki', pair.publicKey));
  const keyDer = new Uint8Array(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey));
  const leaf = await eng.issueLeafCert({ caCertDer: root.certDer, caPrivateKey: root.pkcs8Der, spkiDer, email: 'delivery@test.invalid', organization: 'Delivery Test', days: 365 });
  const signer = await buildSigner(eng.derToPem(leaf, 'CERTIFICATE') + eng.derToPem(root.certDer, 'CERTIFICATE'), eng.derToPem(keyDer, 'PRIVATE KEY'), 'Lolly Delivery Test');
  const { Resvg } = await import('@resvg/resvg-js');
  plainPng = new Uint8Array(new Resvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#30ba78"/></svg>').render().asPng());
  signedExport = await eng.embedC2pa(plainPng, 'png', { signer, title: 'delivery-test', claimGenerator: 'Lolly Delivery Test' });

  pack = await mkdtemp(join(tmpdir(), 'lw-render-delivery-'));
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await mkdir(join(pack, 'catalog', 'assets'), { recursive: true });
  await mkdir(join(pack, 'tools', 'card'), { recursive: true });
  await writeFile(join(pack, 'catalog', 'assets', 'index.json'), JSON.stringify({ version: 1, assets: [] }));
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [{ id: 'card' }] }));
  await writeFile(join(pack, 'tools', 'card', 'tool.json'), JSON.stringify({
    id: 'card', name: 'Card', version: '1.0.0', engineVersion: '^1.0.0', status: 'official',
    render: { width: 16, height: 16, formats: ['svg', 'png'] }, inputs: [],
  }));
  await writeFile(join(pack, 'tools', 'card', 'template.html'), '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>');
  const config = parseConfig(JSON.stringify({
    instance: { name: 'Render delivery', baseUrl: 'http://localhost', pack },
    policy: { defaultAccessMode: 'open' }, rateLimit: { enabled: false },
    dev: { enabled: true, users: [
      { email: 'maker@test', groups: ['admin', 'marketing'] },
      { email: 'other@test', groups: ['admin', 'marketing'] },
      { email: 'reviewer@test', groups: ['delivery-reviewers'] },
    ] },
    delivery: { maxBytes: 2 * 1024 * 1024, destinations: [
      { id: 'archive', kind: 's3', label: 'Campaign archive', credentialRef: 'PRIVATE_ARCHIVE_KEY', enabled: true, groups: ['marketing'], formats: ['png'],
        options: { bucket: 'private-bucket', endpoint: 'https://objects.invalid', region: 'test-1', prefix: 'archive' } },
      { id: 'reviewed', kind: 's3', label: 'Reviewed release', credentialRef: 'PRIVATE_REVIEWED_KEY', enabled: true, groups: ['marketing'], formats: ['png'], approvalChain: 'delivery-review',
        options: { bucket: 'private-bucket', endpoint: 'https://objects.invalid', region: 'test-1', prefix: 'reviewed' } },
      { id: 'verified', kind: 'webdav', label: 'Read back', credentialRef: 'PRIVATE_ARCHIVE_KEY', enabled: true, groups: ['marketing'], formats: ['png'],
        options: { url: 'https://dav.invalid/out' } },
    ] },
  }));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'PUT') {
      if (refuseAddress) throw new ProviderEgressError('address');
      putCount++;
      if (rejectPut) return new Response(null, { status: 403 });
      objects.set(url, new Uint8Array(await new Response(init?.body).arrayBuffer()));
      if (timeout) throw new Error('Timeout after acceptance');
      return new Response(null, { status: 200 });
    }
    if (method === 'GET' && objects.has(url)) return new Response(Buffer.from(objects.get(url)!));
    if (method === 'HEAD') {
      if (rejectHead) return new Response(null, { status: 403 });
      const object = objects.get(url);
      return object ? new Response(null, { status: 200, headers: { 'content-length': String(object.byteLength) } }) : new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  await store.putChain({ id: 'delivery-review', name: 'Delivery review', onReject: 'return-to-submitter',
    steps: [{ name: 'Review', approvers: { groups: ['delivery-reviewers'] }, rule: 'any' }] });
  restart = async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    const app = buildApp({ config, store, blobs, fetchImpl, now: () => schedulerNow ?? new Date(),
      secrets: { session: 'test-session', link: 'test-link' },
      destinationSecrets: new Map([['archive', 'access:secret'], ['reviewed', 'access:secret'], ['verified', 'access:secret']]),
      backgroundPollMs: 0, onRenderRunner: (runner) => { runner.kick = () => {}; } });
    server = createServer((req, res) => void app(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address === 'object');
    base = `http://127.0.0.1:${address.port}`;
  };
  await restart();
});
after(async () => {
  if (originalToggle === undefined) delete process.env.LW_WORK_DELEGATION;
  else process.env.LW_WORK_DELEGATION = originalToggle;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(pack, { recursive: true, force: true });
});

const login = async (email: string): Promise<string> =>
  (await fetch(`${base}/api/auth/dev?email=${email}`, { redirect: 'manual' })).headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
const userId = async (email: string): Promise<string> => (await store.listUsers()).find((u) => u.email === email)!.id;

const path = '/api/v1/work-renders';
const request = { toolId: 'card', format: 'png', inputs: {}, maxAttempts: 1 };
type Job = ReturnType<typeof workFact>;
type Page = { jobs: Job[]; job: Job; durability: string; delegation: boolean };
async function call(cookie: string, url: string, body?: unknown, method = body ? 'POST' : 'GET') {
  return fetch(base + url, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
}
async function page(response: Promise<Response>): Promise<Page> {
  const res = await response;
  assert.ok(res.ok, await res.clone().text());
  return await res.json() as Page;
}
const submit = (cookie: string, correlationId: string) => page(call(cookie, path, { correlationId, request }));
const status = async (cookie: string, id: string, view = 'maker') => (await page(call(cookie, path + '?view=' + view + '&id=' + id))).jobs[0]!;
const postTo = (cookie: string, id: string, destinationId: string) =>
  call(cookie, '/api/v1/renders/' + id + '/deliveries', { destinationId, name: 'Release' });
async function finish(cookie: string, key: string) {
  const { job } = await submit(cookie, key);
  await settle(job.id);
  return status(cookie, job.id);
}
async function settle(id: string, evidence?: RenderEvidence) {
  const claim = (await store.claimRender(60_000))!;
  assert.equal(claim.id, id);
  const ref = 'renders/' + claim.id;
  await blobs.put(ref, signedExport, 'image/png');
  assert.ok(await store.settleRender(claim.id, claim.leaseToken!, { state: 'succeeded', output: {
    name: 'default', ref, evidence, mime: 'image/png', size: signedExport.length, sha256: sha256Hex(signedExport), cacheKey: 'key',
  } }));
}

test('local stays local, disconnect before and after acknowledgement, replay and restart', async () => {
  const cookie = await login('maker@test');
  const body = { correlationId: 'offline', request };
  let sent = 0;
  const transport = async (url: string, opts?: { body: unknown }) => {
    if (opts) {
      sent++;
      if (sent > 1) await page(call(cookie, url, opts.body));
      throw new Error('offline');
    }
    return page(call(cookie, url));
  };
  assert.equal(await handoff(transport, 'local', body), null);
  assert.equal(sent, 0);
  await assert.rejects(handoff(transport, 'work', body), /offline/);
  const accepted = (await handoff(transport, 'work', body))!;
  assert.equal(accepted.durability, 'ephemeral');
  assert.equal(durability('postgres'), 'durable');
  assert.equal(durability('memory'), 'ephemeral');
  await restart();
  const replay = await submit(cookie, 'offline');
  assert.equal(replay.job.id, accepted.job.id);
  assert.equal((await page(call(cookie, path))).jobs.length, 1);
  assert.equal((await call(cookie, path, { ...body, request: { ...request, format: 'svg' } })).status, 409);
  const claim = (await store.claimRender(60_000))!;
  const running = await status(cookie, claim.id);
  assert.ok(running.sequence > replay.job.sequence);
  assert.equal(latestStatus(running, replay.job), running);
  await call(cookie, '/api/v1/renders/' + claim.id, undefined, 'DELETE');
  assert.equal(await store.settleRender(claim.id, claim.leaseToken!, { state: 'failed', error: { code: 'late', message: 'late' } }), false);
  assert.equal((await status(cookie, claim.id)).rendering, 'cancelled');
  assert.equal((await call(cookie, path + '?action=retry&view=operator&id=' + claim.id, {})).status, 409);
});

test('concurrent duplicates, worker failure, paused delegation and failed-only recovery', async () => {
  const cookie = await login('maker@test');
  const [a,b] = await Promise.all([submit(cookie,'failure'), submit(cookie,'failure')]);
  assert.equal(a.job.id, b.job.id);
  const claim = (await store.claimRender(60_000))!;
  const retry = path + '?view=operator&action=retry&id=' + claim.id;
  assert.equal((await call(cookie, retry, {})).status, 409);
  await store.settleRender(claim.id, claim.leaseToken!, { state: 'failed', error: { code: 'WORKER', message: '/private/path' } });
  process.env.LW_WORK_DELEGATION = 'off';
  try {
    assert.equal((await call(cookie, path, { request, correlationId: 'new' })).status, 503);
    assert.equal((await submit(cookie, 'failure')).job.rendering, 'failed');
    const failed = await status(cookie, claim.id, 'operator');
    assert.equal(failed.group, 'blocked');
    assert.ok(failed.capabilities?.retry);
    assert.doesNotMatch(JSON.stringify(failed), /private|path|"inputs":/);
    const next = (await page(call(cookie, retry, {}))).job;
    assert.equal((await page(call(cookie, retry, {}))).job.id, next.id);
    assert.equal((await status(cookie, next.id)).inputRevision, a.job.inputRevision);
    await store.cancelRender(next.id, claim.principal);
  } finally { delete process.env.LW_WORK_DELEGATION; }
});

test('maker, operator and support agree without sharing private fields, revoked download stays gone', async () => {
  const cookie = await login('maker@test');
  const job = await finish(cookie, 'secret-key');
  assert.equal(job.distribution, 'not-sent');
  assert.equal((await call(cookie, job.result!.href)).status, 200);
  const other = await login('other@test');
  assert.equal((await call(other, job.result!.href)).status, 404);
  for (const view of ['support','operator']) {
    const projection = await status(other, job.id, view);
    assert.equal(projection.sequence, job.sequence);
    assert.equal(projection.rendering, job.rendering);
    assert.equal(projection.reason, job.reason);
    assert.doesNotMatch(JSON.stringify(projection), /secret-key|card|sha256|href|inputs|principal|Revision/);
    if (view === 'support') assert.equal(projection.capabilities, undefined);
  }
  assert.equal((await call(await login('reviewer@test'), path + '?view=operator')).status, 403);
  assert.equal((await call(cookie, path + '?view=operator&action=retry&id=' + job.id, {})).status, 409);
  const revoke = () => call(cookie, path + '?action=revoke&id=' + job.id, {});
  const audits = async () => (await store.listAudit()).filter(e => e.action === 'render.output.revoke').length;
  const before = await audits();
  for (const reply of await Promise.all([revoke(), revoke()])) assert.equal(reply.status, 200);
  assert.equal((await revoke()).status, 200);
  assert.equal(await audits(), before + 1);
  assert.equal((await call(cookie, job.result!.href)).status, 410);
  const revoked = await status(cookie, job.id);
  assert.equal(revoked.result, null);
  assert.equal(revoked.group, 'finished');
  assert.equal(revoked.reason, 'Output access ended.');
  assert.ok(revoked.sequence > job.sequence);
});

test('changed approval blocks dispatch and a scheduled job cannot send stale proof', async () => {
  const cookie = await login('maker@test');
  const job = await finish(cookie, 'approval');
  const staged = await postTo(cookie, job.id, 'reviewed');
  assert.equal(staged.status, 202);
  const principal = 'user:' + await userId('maker@test');
  const { id, approvalId } = await staged.json() as { id: string; approvalId: string };
  const record = (await store.getDelivery(id, principal))!;
  const approval = (await store.getApproval(approvalId))!;
  await store.putApproval({ ...approval, state: 'approved' });
  await store.putDelivery({ ...record, state: 'queued' });
  await store.putApproval({ ...approval, state: 'withdrawn' });
  const before = putCount;
  assert.equal((await call(cookie, '/api/v1/deliveries/dispatch-due', {})).status, 200);
  assert.equal(putCount, before);
  const blocked = await status(cookie, job.id);
  assert.equal(blocked.review, 'withdrawn');
  assert.equal(blocked.distribution, 'failed');
  assert.ok(blocked.capabilities?.download);
});

test('lost provider response is unresolved across restart, retry and duplicate publication', async () => {
  const cookie = await login('maker@test');
  const job = await finish(cookie, 'timeout');
  const before = putCount;
  timeout = true;
  try { await assertUnresolved(await postTo(cookie, job.id, 'archive')); } finally { timeout = false; }
  await restart();
  const ambiguous = await status(cookie, job.id);
  assert.equal(ambiguous.distribution, 'unresolved');
  assert.equal(ambiguous.receipt, 'unconfirmed');
  assert.equal((await call(cookie, '/api/v1/deliveries/' + ambiguous.deliveryId + '/retry', {})).status, 409);
  await assertUnresolved(await postTo(cookie, job.id, 'archive'));
  assert.equal(putCount, before + 1);
  assert.equal((await status(cookie, job.id)).distribution, 'unresolved');
});

test('retry delay and worker reclaim advance even in one clock tick', () => {
  const r: RenderRecord = { id: 'rnd_one', principal: 'user:1', requestHash: 'hash',
    request: { ...request, priority: 0, maxAttempts: 2, work: { correlationId: 'one' } },
    state: 'running', attempt: 1, createdAt: new Date(0).toISOString(), availableAt: new Date(100).toISOString(), updatedAt: new Date(0).toISOString() };
  const first = workFact(r, 'operator', 0, true);
  const delayed = workFact({ ...r, state: 'queued' }, 'operator', 0, true);
  const reclaimed = workFact({ ...r, attempt: 2 }, 'operator', 0, true);
  assert.equal(delayed.group, 'delayed');
  assert.ok(first.sequence < delayed.sequence && delayed.sequence < reclaimed.sequence);
});

test('expired worker lease is reclaimed across app restart and stale worker is fenced', async () => {
  const cookie = await login('maker@test');
  const { job } = await page(call(cookie, path, { correlationId: 'worker-restart', request: { ...request, maxAttempts: 2 } }));
  const first = (await store.claimRender(0))!;
  await restart();
  const next = (await store.claimRender(60_000))!;
  assert.equal(next.id, job.id);
  assert.equal(next.attempt, 2);
  assert.notEqual(next.leaseToken, first.leaseToken);
  assert.equal(await store.settleRender(job.id, first.leaseToken!, { state: 'failed', error: { code: 'late', message: 'late' } }), false);
  assert.equal((await status(cookie, job.id)).rendering, 'running');
  await store.cancelRender(job.id, next.principal);
});

test('access is rechecked on download, and concurrent sends publish one signed result', async () => {
  const cookie = await login('maker@test');
  const job = await finish(cookie, 'publish');
  const deny = { principal: 'user:' + await userId('maker@test'), action: 'tool.use', resource: 'tool:card', effect: 'deny' } as const;
  await store.putGrant(deny);
  try {
    assert.equal((await call(cookie, job.result!.href)).status, 403);
    assert.equal((await call(cookie, path + '?id=' + job.id)).status, 403);
  } finally { await store.deleteGrant(deny); }
  assert.equal((await call(cookie, '/api/v1/renders/' + job.id, undefined, 'DELETE')).status, 409);
  const before = putCount;
  const replies = await Promise.all([postTo(cookie, job.id, 'archive'), postTo(cookie, job.id, 'archive')]);
  assert.ok(replies.every(res => res.ok));
  assert.equal(putCount, before + 1);
  const sent = await status(cookie, job.id);
  assert.equal(sent.distribution, 'delivered');
  assert.equal(sent.review, 'not-required');
  assert.equal(sent.receipt, 'unconfirmed', 'S3 checks size, not an independent digest');
  const verified = await finish(cookie, 'read-back');
  const delivered = await postTo(cookie, verified.id, 'verified');
  assert.equal(delivered.status, 201, await delivered.clone().text());
  assert.equal((await status(cookie, verified.id)).receipt, 'confirmed');
  assert.ok(sent.sequence > job.sequence);
  assert.equal((await call(cookie, job.result!.href)).status, 200);
});

async function assertUnresolved(res: Response) {
  assert.equal(res.status, 502);
  const { error } = await res.json() as { error: { code: string; delivery: { state: string } } };
  assert.equal(error.code, 'DELIVERY_UNRESOLVED');
  assert.equal(error.delivery.state, 'unresolved');
}

test('a rejected write can retry, and a lost retry response is explicit', async () => {
  const cookie = await login('maker@test');
  const job = await finish(cookie, 'reject-put');
  rejectPut = true;
  try {
    const response = await postTo(cookie, job.id, 'archive');
    assert.equal(response.status, 502);
    assert.equal((await response.json() as { error: { code: string } }).error.code, 'DELIVERY_FAILED');
  } finally { rejectPut = false; }
  const failed = await status(cookie, job.id);
  assert.equal(failed.distribution, 'failed');
  timeout = true;
  try { await assertUnresolved(await call(cookie, '/api/v1/deliveries/' + failed.deliveryId + '/retry', {})); }
  finally { timeout = false; }
});

test('scheduler counts only Work publication timeouts as unresolved', async () => {
  const cookie = await login('maker@test');
  const job = await finish(cookie, 'scheduled-timeout');
  const principal = 'user:' + await userId('maker@test');
  const staged = await call(cookie, '/api/v1/renders/' + job.id + '/deliveries', {
    destinationId: 'archive', name: 'Scheduled', deliverNotBefore: '2099-01-01T00:00:00Z',
  });
  assert.equal(staged.status, 202);
  const delivery = (await store.findDeliveryByIdempotency(principal, publicationKey(job.id)))!;
  await store.putDelivery({ ...delivery, id: 'del_legacy', idempotencyKey: 'legacy' });
  timeout = true;
  schedulerNow = new Date('2099-01-02T00:00:00Z');
  try {
    const response = await call(cookie, '/api/v1/deliveries/dispatch-due', {});
    const result = await response.json() as { failed: number; unresolved: number };
    assert.equal(result.unresolved, 1);
    assert.equal(result.failed, 1);
    assert.equal((await store.getDelivery('del_legacy', principal))?.state, 'failed');
    assert.equal((await status(cookie, job.id)).distribution, 'unresolved');
  } finally { timeout = false; schedulerNow = undefined; }
});

for (const source of ['catalog', 'provider'] as const) {
  test('staff cannot download or stage a missing ' + source + ' asset', async () => {
    const cookie = await login('maker@test');
    const principal = 'user:' + await userId('maker@test');
    const { job } = await submit(cookie, 'held-' + source);
    await settle(job.id, { assets: [{ source, id: 'removed', format: 'png', size: 1, sha256: 'a'.repeat(64) }] } as RenderEvidence);
    const target = '/api/v1/renders/' + job.id;
    for (const response of [
      await call(cookie, target + '/output/default'),
      await call(cookie, path + '?id=' + job.id),
      await postTo(cookie, job.id, 'reviewed'),
      await call(cookie, target + '/deliveries', { destinationId: 'archive', name: 'Held', deliverNotBefore: '2099-01-01T00:00:00Z' }),
    ]) {
      assert.equal(response.status, 403);
      assert.equal((await response.json() as { error: { code: string } }).error.code, 'ASSET_HELD');
    }
    assert.equal(await store.findDeliveryByIdempotency(principal, publicationKey(job.id)), null);
  });
}

test('malformed packed queries cannot crash access checks', async () => {
  assert.equal(await expandFileQuery('z=broken', async () => { throw new Error('bad token'); }), undefined);
  const cookie = await login('maker@test');
  const principal = 'user:' + await userId('maker@test');
  const record = newRender(principal, { ...request, inputs: { z: '!!!' }, priority: 0, work: { correlationId: 'broken' } });
  await store.insertRender(record);
  await settle(record.id);
  const target = '/api/v1/renders/' + record.id;
  assert.equal((await call(cookie, path + '?id=' + record.id)).status, 200);
  assert.equal((await call(cookie, target + '/output/default')).status, 200);
  assert.equal((await postTo(cookie, record.id, 'archive')).status, 201);
});

test('ending output access preserves delivery outcomes', async () => {
  const cookie = await login('maker@test');
  const job = await finish(cookie, 'expired-result');
  assert.equal((await postTo(cookie, job.id, 'archive')).status, 201);
  const principal = 'user:' + await userId('maker@test');
  const render = (await store.getRender(job.id, principal))!;
  const delivery = (await store.findDeliveryByIdempotency(principal, publicationKey(job.id)))!;
  for (const field of ['expiredAt', 'revokedAt']) {
    const ended = { ...render, output: { ...render.output!, [field]: render.finishedAt } };
    const done = workFact(ended, 'maker', 0, true, { delivery });
    assert.equal(done.group, 'finished');
    assert.equal(done.reason, 'Provider accepted the file.');
    assert.equal(done.result, null);
    const failed = workFact(ended, 'maker', 0, true, { delivery: { ...delivery, state: 'failed' } });
    assert.equal(failed.group, 'blocked');
    assert.match(failed.reason, /Delivery stopped/);
  }
});

test('egress refusal precedes dispatch but a read-back refusal follows acceptance', async () => {
  const cookie = await login('maker@test');
  const job = await finish(cookie, 'egress-refused');
  const before = putCount;
  refuseAddress = true;
  try {
    assert.equal((await postTo(cookie, job.id, 'archive')).status, 502);
    assert.equal(putCount, before);
  } finally { refuseAddress = false; }
  const failed = await status(cookie, job.id);
  assert.equal(failed.distribution, 'failed');
  rejectHead = true;
  try { await assertUnresolved(await call(cookie, '/api/v1/deliveries/' + failed.deliveryId + '/retry', {})); }
  finally { rejectHead = false; }
  assert.equal(putCount, before + 1);
});
