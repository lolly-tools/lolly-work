// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 90 ("Safe setup, useful health and recovery") integration and UI tests.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { redactDiagnostics, type OperatorConfidenceOptions } from '../server/src/setup/operator-confidence.ts';
import {
  registerOperatorConfidence,
  renderHealthChecksView,
  renderPolicyImpactPanel,
  renderReadinessSetupPanel,
  renderRecoveryView,
} from '../console/operator-confidence.js';
import { BUILTIN_ACTIONS, createActionRegistry } from '../console/action-directory.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

const servers: Server[] = [];
let pack = '';

const SAMPLE_TOOL = {
  id: 'poster',
  name: 'Poster',
  version: '1.0.0',
  engineVersion: '^1.0.0',
  status: 'official',
  render: { width: 120, height: 80, formats: ['svg'] },
  inputs: [{ id: 'bg', type: 'color', label: 'Background', default: '#0c322c' }],
};

// Inert synthetic test secrets assembled at runtime so static secret scans stay clean.
const TEST_SECRETS = {
  session: ['session', 'fixture', 'value', '0123456789abcdef0123456789abcdef'].join('-'),
  link: ['link', 'fixture', 'value', 'fedcba9876543210fedcba9876543210'].join('-'),
  idpClientSecret: ['idp', 'client', 'fixture', '99887766554433221100'].join('-'),
  renderWorker: ['worker', 'fixture', 'value', 'aabbccddeeff00112233'].join('-'),
};

before(async () => {
  pack = await mkdtemp(join(tmpdir(), 'lw-plan90-pack-'));
  await mkdir(join(pack, 'tools', 'poster'), { recursive: true });
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await mkdir(join(pack, 'catalog', 'assets'), { recursive: true });
  await writeFile(join(pack, 'tools', 'poster', 'tool.json'), JSON.stringify(SAMPLE_TOOL));
  await writeFile(
    join(pack, 'tools', 'poster', 'template.html'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="{{bg}}"/></svg>',
  );
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [SAMPLE_TOOL] }));
  await writeFile(join(pack, 'catalog', 'assets', 'index.json'), JSON.stringify({ version: 1, assets: [] }));
});

after(async () => {
  for (const s of servers) s.close();
  await rm(pack, { recursive: true, force: true });
});

async function bootInstance(opts: {
  name?: string;
  configPatch?: Record<string, unknown>;
  operatorConfidence?: OperatorConfidenceOptions;
  now?: () => Date;
  withRenderRunner?: boolean;
  withDeliveryScheduler?: boolean;
  fetchImpl?: typeof fetch;
} = {}) {
  const store = createMemoryStore();
  const blobs = createMemoryBlobStore();
  const rawConfig = {
    instance: { name: opts.name ?? 'Harbour Press', baseUrl: 'http://127.0.0.1', pack },
    rateLimit: { enabled: false },
    dev: {
      enabled: true,
      users: [
        { email: 'owner@harbour.test', groups: ['owner'] },
        { email: 'auditor@harbour.test', groups: ['audit-team'] },
        { email: 'support@harbour.test', groups: ['helpdesk'] },
        { email: 'member@harbour.test', groups: ['staff'] },
      ],
    },
    ...(opts.configPatch ?? {}),
  };
  const config = parseConfig(JSON.stringify(rawConfig));

  const app = buildApp({
    config,
    store,
    blobs,
    secrets: { ...TEST_SECRETS },
    now: opts.now ?? (() => new Date('2026-12-20T12:00:00.000Z')),
    fetchImpl: opts.fetchImpl ?? (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    ...(opts.withRenderRunner ? { onRenderRunner: (runner) => { runner.kick = () => {}; } } : {}),
    ...(opts.withDeliveryScheduler ? { onDeliveryScheduler: () => {} } : {}),
    ...(opts.operatorConfidence ? { operatorConfidence: opts.operatorConfidence } : {}),
  });

  const server = createServer((req, res) => void app(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  const login = async (email: string) => {
    const res = await fetch(`${base}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
    assert.equal(res.status, 302, `login failed for ${email}`);
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
    return cookie;
  };

  const ownerCookie = await login('owner@harbour.test');
  const auditorCookie = await login('auditor@harbour.test');
  const supportCookie = await login('support@harbour.test');
  const memberCookie = await login('member@harbour.test');

  // Grant delegated audit-only scope to auditor and support-only scope to support.
  await store.putGrant({ principal: 'group:audit-team', action: 'audit.export', resource: '*', effect: 'allow' });
  await store.putGrant({ principal: 'group:audit-team', action: 'programme.manage', resource: '*', effect: 'allow' });
  await store.putGrant({ principal: 'group:helpdesk', action: 'message.send', resource: '*', effect: 'allow' });

  const req = async (cookie: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        cookie,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, headers: res.headers, json, text };
  };

  return { base, store, blobs, ownerCookie, auditorCookie, supportCookie, memberCookie, req };
}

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

test('healthy empty instance answers all four health questions cleanly with zero alerts and no leaked secrets', async () => {
  const inst = await bootInstance({ withRenderRunner: true, withDeliveryScheduler: true });
  const res = await inst.req(inst.ownerCookie, '/api/v1/system/health-checks');
  assert.equal(res.status, 200);
  const body = res.json as {
    overallStatus: string;
    questions: Array<{ id: string; question: string; status: string; source: string; checkedAt: string; freshness: string; scope: string; impact: string; nextAction: string }>;
    alerts: unknown[];
    secretsExposed: boolean;
  };
  assert.equal(body.overallStatus, 'healthy');
  assert.equal(body.secretsExposed, false);
  assert.deepEqual(body.alerts, []);
  assert.deepEqual(body.questions.map((q) => q.id), ['sign-in', 'find-work', 'render', 'receive-results']);
  for (const q of body.questions) {
    assert.equal(q.status, 'healthy', `${q.id} should be healthy`);
    assert.ok(q.question.endsWith('?'));
    assert.ok(q.source && q.checkedAt && q.scope && q.impact && q.nextAction);
    assert.equal(q.freshness, 'fresh');
  }
  for (const secretVal of Object.values(TEST_SECRETS)) {
    assert.equal(res.text.includes(secretVal), false, 'health checks must never expose secrets');
  }
});

test('ready instance skips setup; unready instance splits app vs host-admin steps and gates synthetic test output on explicit write intent', async () => {
  // Unready evaluation instance (no real identity and no test output yet).
  const inst = await bootInstance({ name: 'Lolly' });
  const initial = await inst.req(inst.ownerCookie, '/api/v1/system/readiness');
  assert.equal(initial.status, 200);
  const unready = initial.json as {
    skipSetup: boolean;
    setupRequired: boolean;
    reason: string;
    appSteps: Array<{ id: string; owner: string }>;
    hostAdminSteps: Array<{ id: string; owner: string }>;
    optionalProviders: Array<{ id: string; optional: boolean }>;
  };
  assert.equal(unready.skipSetup, false);
  assert.equal(unready.setupRequired, true);
  assert.equal(unready.reason, 'setup-needed');
  assert.ok(unready.appSteps.every((s) => s.owner === 'app-admin'));
  assert.ok(unready.hostAdminSteps.every((s) => s.owner === 'host-admin'));
  assert.ok(unready.optionalProviders.every((p) => p.optional === true));

  // Synthetic test output without explicit write intent is refused.
  const noIntent = await inst.req(inst.ownerCookie, '/api/v1/system/readiness/test-output', {
    method: 'POST',
    body: { toolId: 'poster' },
  });
  assert.equal(noIntent.status, 400);
  assert.equal((noIntent.json as { error: { code: string } }).error.code, 'WRITE_INTENT_REQUIRED');

  // With explicit write intent, runs disposable render with zero external publication.
  const withIntent = await inst.req(inst.ownerCookie, '/api/v1/system/readiness/test-output', {
    method: 'POST',
    body: { confirmWrite: true, intent: 'synthetic-test-output', toolId: 'poster', format: 'svg' },
  });
  assert.equal(withIntent.status, 200, withIntent.text);
  const receipt = withIntent.json as { ok: boolean; disposableFixture: boolean; externalPublication: boolean; bytes: number; toolId: string };
  assert.equal(receipt.ok, true);
  assert.equal(receipt.disposableFixture, true);
  assert.equal(receipt.externalPublication, false);
  assert.ok(receipt.bytes > 20);

  // Now the instance has verified sample output -> ready -> setup skipped!
  const afterTest = await inst.req(inst.ownerCookie, '/api/v1/system/readiness');
  assert.equal(afterTest.status, 200);
  const ready = afterTest.json as { skipSetup: boolean; setupRequired: boolean; reason: string; lastTestOutput: { toolId: string } | null };
  assert.equal(ready.skipSetup, true);
  assert.equal(ready.setupRequired, false);
  assert.equal(ready.reason, 'instance-ready');
  assert.equal(ready.lastTestOutput?.toolId, 'poster');
});

test('delegated admin with an audit task skips setup and cannot reach forbidden operator endpoints', async () => {
  const inst = await bootInstance();
  const readiness = await inst.req(inst.auditorCookie, '/api/v1/system/readiness');
  assert.equal(readiness.status, 200);
  const body = readiness.json as { skipSetup: boolean; reason: string; canConfigure: boolean; appSteps: unknown[]; hostAdminSteps: unknown[] };
  assert.equal(body.skipSetup, true);
  assert.equal(body.reason, 'delegated-task');
  assert.equal(body.canConfigure, false);
  assert.deepEqual(body.appSteps, []);
  assert.deepEqual(body.hostAdminSteps, []);

  // Delegated audit-only admin is refused health-checks, recovery, test-output, and rehearsal.
  assert.equal((await inst.req(inst.auditorCookie, '/api/v1/system/health-checks')).status, 403);
  assert.equal((await inst.req(inst.auditorCookie, '/api/v1/system/recovery')).status, 403);
  assert.equal((await inst.req(inst.auditorCookie, '/api/v1/system/readiness/test-output', {
    method: 'POST',
    body: { confirmWrite: true, intent: 'synthetic-test-output' },
  })).status, 403);
  assert.equal((await inst.req(inst.auditorCookie, '/api/v1/system/recovery/rehearse', {
    method: 'POST',
    body: { confirmWrite: true, intent: 'restore-rehearsal' },
  })).status, 403);
});

test('partial provider failure degrades find-work with a narrow alert while keeping healthy checks intact', async () => {
  const inst = await bootInstance({ withRenderRunner: true, withDeliveryScheduler: true });
  const now = '2026-12-20T11:55:00.000Z';
  await inst.store.putProvider({
    id: 'dam-healthy',
    kind: 'mock',
    label: 'Primary DAM',
    managedBy: 'db',
    enabled: true,
    options: {},
    mapping: {},
    exposure: {},
    sync: {},
    createdAt: now,
    updatedAt: now,
    state: { lastSyncAt: now, assetCount: 12 },
  });
  await inst.store.putProvider({
    id: 'dam-failing',
    kind: 'mock',
    label: 'Archive DAM',
    managedBy: 'db',
    enabled: true,
    options: {},
    mapping: {},
    exposure: {},
    sync: {},
    createdAt: now,
    updatedAt: now,
    state: { lastSyncAt: now, lastError: 'upstream 503', assetCount: 4 },
  });

  const res = await inst.req(inst.ownerCookie, '/api/v1/system/health-checks');
  assert.equal(res.status, 200);
  const body = res.json as {
    overallStatus: string;
    questions: Array<{ id: string; status: string; affectedWork: string[] }>;
    alerts: Array<{ id: string; status: string; affectedWork: string[] }>;
  };
  assert.equal(body.overallStatus, 'degraded');
  const findWork = body.questions.find((q) => q.id === 'find-work')!;
  assert.equal(findWork.status, 'degraded');
  assert.deepEqual(findWork.affectedWork, ['Remote assets from Archive DAM']);
  assert.equal(body.questions.find((q) => q.id === 'sign-in')!.status, 'healthy');
  assert.equal(body.questions.find((q) => q.id === 'render')!.status, 'healthy');
  assert.equal(body.alerts.length, 1);
  assert.equal(body.alerts[0]!.id, 'find-work');
});

test('disabled queues report disabled status rather than failed service, while an unreachable worker reports degraded', async () => {
  // No render runner and no delivery scheduler registered -> queues are disabled, NOT failed.
  const disabledInst = await bootInstance({ withRenderRunner: false, withDeliveryScheduler: false });
  const disabledRes = await disabledInst.req(disabledInst.ownerCookie, '/api/v1/system/health-checks');
  assert.equal(disabledRes.status, 200);
  const disabledBody = disabledRes.json as {
    overallStatus: string;
    checks: Array<{ id: string; status: string }>;
    alerts: unknown[];
    summary: { disabledCount: number };
  };
  assert.equal(disabledBody.checks.find((c) => c.id === 'render-queue')!.status, 'disabled');
  assert.equal(disabledBody.checks.find((c) => c.id === 'delivery-queue')!.status, 'disabled');
  assert.equal(disabledBody.summary.disabledCount, 2);
  assert.equal(disabledBody.overallStatus, 'healthy');
  assert.deepEqual(disabledBody.alerts, []);

  // Contrast: configured worker whose probe fails reports degraded (not disabled).
  const failedWorkerInst = await bootInstance({
    withRenderRunner: true,
    configPatch: { render: { worker: { url: 'http://127.0.0.1:1' } } },
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  const failedRes = await failedWorkerInst.req(failedWorkerInst.ownerCookie, '/api/v1/system/health-checks');
  assert.equal(failedRes.status, 200);
  const failedBody = failedRes.json as {
    questions: Array<{ id: string; status: string; affectedWork: string[] }>;
    alerts: Array<{ id: string; status: string }>;
  };
  const renderQ = failedBody.questions.find((q) => q.id === 'render')!;
  assert.equal(renderQ.status, 'degraded');
  assert.ok(renderQ.affectedWork.length > 0);
  assert.ok(failedBody.alerts.some((a) => a.id === 'render'));
});

test('offline/unavailable and stale probes are reported explicitly as unknown or stale', async () => {
  const staleInst = await bootInstance({
    now: () => new Date('2026-12-20T12:00:00.000Z'),
    operatorConfidence: {
      probeStaleAfterMs: 60 * 60 * 1000,
      identityProbe: () => ({ status: 'healthy', checkedAt: '2026-12-19T06:00:00.000Z' }),
      deliveryProbe: () => ({ status: 'unknown', checkedAt: null, detail: 'Telemetry collector offline.' }),
    },
  });
  const res = await staleInst.req(staleInst.ownerCookie, '/api/v1/system/health-checks');
  assert.equal(res.status, 200);
  const body = res.json as {
    questions: Array<{ id: string; status: string; freshness: string; telemetryUnavailable?: boolean }>;
    summary: { unknownOrStaleCount: number };
  };
  const signIn = body.questions.find((q) => q.id === 'sign-in')!;
  assert.equal(signIn.status, 'stale');
  assert.equal(signIn.freshness, 'stale');

  const receive = body.questions.find((q) => q.id === 'receive-results')!;
  assert.equal(receive.status, 'unknown');
  assert.equal(receive.freshness, 'unknown');
  assert.equal(receive.telemetryUnavailable, true);
  assert.ok(body.summary.unknownOrStaleCount >= 2);
});

test('recovery distinguishes missing backup vs fresh backup with unverified restore, rehearses isolated restore, and reports storage portability limits', async () => {
  // 1. Missing backup + unsupported storage backend.
  const missingInst = await bootInstance({
    operatorConfidence: {
      backupStatus: () => ({ present: false, lastBackupAt: null, source: 'none' }),
      restoreStatus: () => ({ verified: false, lastVerifiedRestoreAt: null }),
      storageBackend: {
        storeKind: 'custom-ephemeral',
        blobDriver: 'ephemeral-nfs',
        supportedForRecovery: false,
        portable: false,
        extraLimits: ['Manual volume export is required on this host.'],
      },
    },
  });
  const missingRes = await missingInst.req(missingInst.ownerCookie, '/api/v1/system/recovery');
  assert.equal(missingRes.status, 200);
  const missing = missingRes.json as {
    backup: { status: string; present: boolean };
    restore: { status: string; verified: boolean; backupProvesRecoverability: boolean };
    missingDependencies: Array<{ id: string }>;
    storage: { supportedForRecovery: boolean; portable: boolean; limits: string[]; exportPortability: { blobsExportable: boolean } };
  };
  assert.equal(missing.backup.status, 'missing');
  assert.equal(missing.restore.status, 'unverified');
  assert.equal(missing.restore.backupProvesRecoverability, false);
  assert.ok(missing.missingDependencies.some((d) => d.id === 'backup-record'));
  assert.equal(missing.storage.supportedForRecovery, false);
  assert.equal(missing.storage.portable, false);
  assert.equal(missing.storage.exportPortability.blobsExportable, false);
  assert.ok(missing.storage.limits.some((l) => l.includes('Manual volume export')));

  // 2. Fresh backup WITHOUT verified restore must NEVER imply recoverability.
  const unverifiedInst = await bootInstance({
    now: () => new Date('2026-12-20T12:00:00.000Z'),
    operatorConfidence: {
      backupStatus: () => ({ present: true, lastBackupAt: '2026-12-20T10:00:00.000Z', source: 'pgbackrest' }),
    },
  });
  const unverifiedRes = await unverifiedInst.req(unverifiedInst.ownerCookie, '/api/v1/system/recovery');
  assert.equal(unverifiedRes.status, 200);
  const unverified = unverifiedRes.json as {
    backup: { status: string; ageHours: number; note: string };
    restore: { status: string; verified: boolean; backupProvesRecoverability: boolean; message: string };
  };
  assert.equal(unverified.backup.status, 'fresh');
  assert.equal(unverified.backup.ageHours, 2);
  assert.equal(unverified.restore.status, 'unverified');
  assert.equal(unverified.restore.verified, false);
  assert.equal(unverified.restore.backupProvesRecoverability, false);
  assert.match(unverified.restore.message, /does not prove recoverability/i);

  // 3. Isolated restore rehearsal requires explicit intent, opens and renders fixture without mutating live grants.
  const grantsBefore = (await unverifiedInst.store.listGrants()).length;
  const noIntentRehearsal = await unverifiedInst.req(unverifiedInst.ownerCookie, '/api/v1/system/recovery/rehearse', {
    method: 'POST',
    body: {},
  });
  assert.equal(noIntentRehearsal.status, 400);

  const rehearsalRes = await unverifiedInst.req(unverifiedInst.ownerCookie, '/api/v1/system/recovery/rehearse', {
    method: 'POST',
    body: { confirmWrite: true, intent: 'restore-rehearsal' },
  });
  assert.equal(rehearsalRes.status, 200, rehearsalRes.text);
  const rehearsal = rehearsalRes.json as {
    ok: boolean;
    isolated: boolean;
    liveStoreUntouched: boolean;
    externalPublication: boolean;
    fixtureOpened: boolean;
    rendersVerified: boolean;
    bytes: number;
  };
  assert.equal(rehearsal.ok, true);
  assert.equal(rehearsal.isolated, true);
  assert.equal(rehearsal.liveStoreUntouched, true);
  assert.equal(rehearsal.externalPublication, false);
  assert.equal(rehearsal.fixtureOpened, true);
  assert.equal(rehearsal.rendersVerified, true);
  assert.ok(rehearsal.bytes > 20);
  assert.equal((await unverifiedInst.store.listGrants()).length, grantsBefore, 'rehearsal must not touch live store grants');

  // Recovery view now reflects the isolated rehearsal.
  const afterRehearsal = await unverifiedInst.req(unverifiedInst.ownerCookie, '/api/v1/system/recovery');
  assert.equal((afterRehearsal.json as { restore: { status: string } }).restore.status, 'verified');
});

test('policy impact previews gains/losses, refuses self-lockout and concurrent conflicts, and supports verified rollback', async () => {
  const inst = await bootInstance();

  // 1. Self-lockout & last-admin risk is flagged in preview and REFUSED server-side on apply.
  const lockoutProposal = {
    kind: 'grant',
    operation: 'create',
    grant: { principal: '*', action: 'grant.edit', resource: '*', effect: 'deny' },
  };
  const lockoutPreview = await inst.req(inst.ownerCookie, '/api/v1/system/policy-impact/preview', {
    method: 'POST',
    body: lockoutProposal,
  });
  assert.equal(lockoutPreview.status, 200);
  const lp = lockoutPreview.json as {
    baseVersion: string;
    selfLockoutRisk: boolean;
    lastAdminRisk: boolean;
    blocked: boolean;
    lost: Array<{ action: string }>;
  };
  assert.equal(lp.selfLockoutRisk, true);
  assert.equal(lp.lastAdminRisk, true);
  assert.equal(lp.blocked, true);
  assert.ok(lp.lost.length > 0);

  const lockoutApply = await inst.req(inst.ownerCookie, '/api/v1/system/policy-impact/apply', {
    method: 'POST',
    headers: { 'if-match': `"${lp.baseVersion}"` },
    body: { ...lockoutProposal, expectedVersion: lp.baseVersion, confirmWrite: true },
  });
  assert.equal(lockoutApply.status, 409);
  assert.equal((lockoutApply.json as { error: { code: string } }).error.code, 'SELF_LOCKOUT_REFUSED');

  // 2. Valid grant change: preview shows gains, apply succeeds, concurrent stale apply conflicts (409), and rollback restores exact state.
  const validProposal = {
    kind: 'grant',
    operation: 'create',
    grant: { principal: 'group:staff', action: 'catalog.submit', resource: '*', effect: 'allow' },
  };
  const preview1 = await inst.req(inst.ownerCookie, '/api/v1/system/policy-impact/preview', {
    method: 'POST',
    body: validProposal,
  });
  assert.equal(preview1.status, 200);
  const p1 = preview1.json as {
    baseVersion: string;
    gained: Array<{ subject: string; action: string }>;
    blocked: boolean;
    rollback: { restorePayload: Record<string, unknown>; summary: string; doesNotUndo: string };
  };
  assert.equal(p1.blocked, false);
  assert.ok(p1.gained.some((g) => g.action === 'catalog.submit'));
  assert.ok(p1.rollback.summary && p1.rollback.doesNotUndo);

  const applied = await inst.req(inst.ownerCookie, '/api/v1/system/policy-impact/apply', {
    method: 'POST',
    headers: { 'if-match': `"${p1.baseVersion}"` },
    body: { ...validProposal, expectedVersion: p1.baseVersion, confirmWrite: true },
  });
  assert.equal(applied.status, 200, applied.text);
  const appliedBody = applied.json as { ok: boolean; version: string; rollback: { restorePayload: Record<string, unknown> } };
  assert.equal(appliedBody.ok, true);
  assert.notEqual(appliedBody.version, p1.baseVersion);

  // Concurrent edit using stale version p1.baseVersion MUST fail with 409 POLICY_CONFLICT.
  const staleConflict = await inst.req(inst.ownerCookie, '/api/v1/system/policy-impact/apply', {
    method: 'POST',
    headers: { 'if-match': `"${p1.baseVersion}"` },
    body: {
      kind: 'grant',
      operation: 'create',
      grant: { principal: 'group:staff', action: 'approval.act', resource: '*', effect: 'allow' },
      expectedVersion: p1.baseVersion,
      confirmWrite: true,
    },
  });
  assert.equal(staleConflict.status, 409);
  assert.equal((staleConflict.json as { error: { code: string } }).error.code, 'POLICY_CONFLICT');

  // Execute the documented rollback payload and confirm the grant is removed cleanly.
  const rolledBack = await inst.req(inst.ownerCookie, '/api/v1/system/policy-impact/apply', {
    method: 'POST',
    headers: { 'if-match': `"${appliedBody.version}"` },
    body: { ...appliedBody.rollback.restorePayload, expectedVersion: appliedBody.version, confirmWrite: true },
  });
  assert.equal(rolledBack.status, 200, rolledBack.text);
  const rbBody = rolledBack.json as { version: string };
  assert.equal(rbBody.version, p1.baseVersion, 'rollback must return policy to original revision hash');
});

test('redacted diagnostic bundle is accessible to support-only with zero secret/email leakage and zero privilege escalation', async () => {
  const inst = await bootInstance();
  const diagRes = await inst.req(inst.supportCookie, '/api/v1/system/recovery/diagnostics');
  assert.equal(diagRes.status, 200, diagRes.text);
  const bundle = diagRes.json as {
    audience: string;
    redacted: boolean;
    secretsExposed: boolean;
    healthSummary: { questions: unknown[] };
    recoverySummary: { backupProvesRecoverability: boolean };
  };
  assert.equal(bundle.audience, 'support-redacted');
  assert.equal(bundle.redacted, true);
  assert.equal(bundle.secretsExposed, false);
  assert.equal(bundle.healthSummary.questions.length, 4);
  assert.equal(bundle.recoverySummary.backupProvesRecoverability, false);

  // Zero secret values or email addresses in diagnostics.
  for (const secretVal of Object.values(TEST_SECRETS)) {
    assert.equal(diagRes.text.includes(secretVal), false, 'diagnostic bundle leaked a secret');
  }
  assert.equal(diagRes.text.includes('@harbour.test'), false, 'diagnostic bundle leaked an email address');

  // Support-only has ZERO privilege escalation onto write or operator-only endpoints.
  assert.equal((await inst.req(inst.supportCookie, '/api/v1/system/recovery')).status, 403);
  assert.equal((await inst.req(inst.supportCookie, '/api/v1/system/health-checks')).status, 403);
  assert.equal((await inst.req(inst.supportCookie, '/api/v1/system/recovery/rehearse', {
    method: 'POST',
    body: { confirmWrite: true, intent: 'restore-rehearsal' },
  })).status, 403);
  assert.equal((await inst.req(inst.supportCookie, '/api/v1/system/policy-impact/apply', {
    method: 'POST',
    body: { kind: 'grant', operation: 'create', grant: { principal: '*', action: 'grant.edit', resource: '*', effect: 'allow' }, expectedVersion: 'x', confirmWrite: true },
  })).status, 403);

  // Ordinary member without support/operator permission is refused diagnostics too.
  assert.equal((await inst.req(inst.memberCookie, '/api/v1/system/recovery/diagnostics')).status, 403);

  // Unit check for recursive redaction of embedded bearer tokens, connection strings and emails.
  const scrubbed = redactDiagnostics({
    note: `Contact ops@example.com with Bearer ${TEST_SECRETS.session} or postgres://admin:pass@db.internal/work`,
    apiKey: 'should-be-masked',
    nested: { privateKey: 'masked-too', configured: true },
  }, Object.values(TEST_SECRETS));
  const serialized = JSON.stringify(scrubbed);
  assert.equal(serialized.includes('ops@example.com'), false);
  assert.equal(serialized.includes(TEST_SECRETS.session), false);
  assert.equal(serialized.includes('admin:pass'), false);
  assert.equal(serialized.includes('should-be-masked'), false);
  assert.equal(serialized.includes('masked-too'), false);
  assert.equal(scrubbed.nested.configured, true);
});

test('console UI handles narrow-phone setup, ready/delegated skip, collapsed healthy detail, offline status, policy lockout/conflict and support-only diagnostics', async () => {
  const dom = new JSDOM('<!doctype html><html><body><main id="main"></main></body></html>', {
    url: 'https://work.test/admin#/setup',
  });
  const win = dom.window;
  const doc = win.document;
  const el = makeEl(doc);
  Object.defineProperty(win, 'innerWidth', { value: 375, configurable: true });
  Object.defineProperty(win.navigator, 'clipboard', { value: { writeText: async () => {} }, configurable: true });

  try {
    // 1. Delegated admin skips setup completely.
    const delHost = doc.createElement('div');
    const delRes = await renderReadinessSetupPanel(delHost, {
      el,
      api: async () => ({ skipSetup: true, reason: 'delegated-task', message: 'Scoped task. Setup skipped.' }),
    });
    assert.equal(delRes.skipped, true);
    assert.ok(delHost.querySelector('[data-oc-setup-skipped="true"]'));
    assert.equal(delHost.querySelector('[data-oc-setup-path="short"]'), null);

    // 2. Unready setup on narrow phone splits app steps vs host-admin steps and requires checkbox before test output.
    const setupHost = doc.createElement('div');
    const setupCalls: string[] = [];
    await renderReadinessSetupPanel(setupHost, {
      el,
      api: async (path: string, init?: { method?: string }) => {
        setupCalls.push(`${init?.method ?? 'GET'} ${path}`);
        if (path === '/api/v1/system/readiness') {
          return {
            skipSetup: false,
            setupRequired: true,
            reason: 'setup-needed',
            message: 'Complete the short app steps below.',
            appSteps: [
              { id: 'service-name', title: 'Name the service', owner: 'app-admin', status: 'pending', detail: 'Set name' },
              { id: 'test-output', title: 'Complete a synthetic test output', owner: 'app-admin', status: 'pending', detail: 'Disposable check' },
            ],
            hostAdminSteps: [
              { id: 'durable-storage', title: 'Connect durable database storage', owner: 'host-admin', status: 'attention', detail: 'Set DATABASE_URL' },
            ],
            optionalProviders: [
              { id: 'render-worker', title: 'Chromium render worker', optional: true, configured: false, note: 'Optional' },
            ],
          };
        }
        return { ok: true, bytes: 142, message: 'Disposable SVG verified (142 bytes).' };
      },
    });
    assert.ok(setupHost.querySelector('[data-oc-app-steps="true"]'));
    assert.ok(setupHost.querySelector('[data-oc-host-steps="true"]'));
    const confirmBox = setupHost.querySelector('[data-oc-confirm-test-output="true"]') as { checked: boolean; dispatchEvent: (ev: unknown) => void };
    const runBtn = [...setupHost.querySelectorAll('button')].find((b) => b.textContent?.includes('Run disposable test output')) as { disabled: boolean; click: () => void };
    assert.equal(runBtn.disabled, true);
    confirmBox.checked = true;
    confirmBox.dispatchEvent(new win.Event('change'));
    assert.equal(runBtn.disabled, false);
    runBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(setupCalls.includes('POST /api/v1/system/readiness/test-output'));
    assert.ok(setupHost.querySelector('[data-oc-test-output-ok="true"]'));

    // 3. Health view keeps healthy detail collapsed and expands narrow alert for degraded question.
    const healthHost = doc.createElement('div');
    await renderHealthChecksView(healthHost, new URLSearchParams(), {
      el,
      api: async () => ({
        checkedAt: '2026-12-20T12:00:00.000Z',
        summary: { healthyCount: 3, attentionCount: 1, disabledCount: 1, unknownOrStaleCount: 0 },
        questions: [
          { id: 'sign-in', question: 'Can people sign in?', status: 'healthy', source: 'config', checkedAt: '2026-12-20T12:00:00.000Z', freshness: 'fresh', scope: 'All', impact: 'OK', affectedWork: [], nextAction: 'None', permittedRemediation: { allowedForCaller: false, href: null, hostAdminRequired: false } },
          { id: 'find-work', question: 'Can people find work?', status: 'degraded', source: 'provider', checkedAt: '2026-12-20T12:00:00.000Z', freshness: 'fresh', scope: 'Archive DAM', impact: 'Archive DAM failed', affectedWork: ['Remote assets from Archive DAM'], nextAction: 'Inspect provider', permittedRemediation: { allowedForCaller: true, href: '#/providers', hostAdminRequired: false } },
        ],
        checks: [
          { id: 'render-queue', label: 'Background render queue', status: 'disabled', source: 'host', checkedAt: '2026-12-20T12:00:00.000Z', freshness: 'not-applicable', impact: 'Queue disabled' },
        ],
        alerts: [
          { id: 'find-work', label: 'Can people find work?', status: 'degraded', scope: 'Archive DAM', impact: 'Archive DAM failed', affectedWork: ['Remote assets from Archive DAM'], nextAction: 'Inspect provider', permittedRemediation: { allowedForCaller: true, href: '#/providers' } },
        ],
      }),
    });
    assert.ok(healthHost.querySelector('[data-oc-narrow-alert="true"]'));
    const signInDetails = healthHost.querySelector('[data-oc-question="sign-in"]') as { hasAttribute: (name: string) => boolean };
    const findWorkDetails = healthHost.querySelector('[data-oc-question="find-work"]') as { hasAttribute: (name: string) => boolean };
    assert.equal(signInDetails.hasAttribute('open'), false, 'healthy question stays collapsed');
    assert.equal(findWorkDetails.hasAttribute('open'), true, 'degraded question expands');

    // 4. Offline health status never shows a reassuring zero.
    const offlineHost = doc.createElement('div');
    await renderHealthChecksView(offlineHost, new URLSearchParams(), {
      el,
      navigator: { onLine: false },
      api: async () => { throw new TypeError('Failed to fetch'); },
    });
    assert.ok(offlineHost.querySelector('[data-oc-health-error="offline"]'));
    assert.match(offlineHost.textContent || '', /Do not treat unavailable or offline telemetry as a healthy service/i);

    // 5. Policy impact UI blocks save on lockout risk.
    const policyHost = doc.createElement('div');
    const policyPanel = renderPolicyImpactPanel(policyHost, {
      el,
      getProposal: () => ({ kind: 'grant', operation: 'create', grant: { principal: '*', action: 'grant.edit', resource: '*', effect: 'deny' } }),
      api: async () => ({
        baseVersion: 'grant:abc',
        sampleSize: 4,
        gained: [],
        lost: [{ subject: 'Current operator (owner)', action: 'grant.edit', resource: '*' }],
        selfLockoutRisk: true,
        lastAdminRisk: true,
        blocked: true,
        riskReasons: ['Would remove your own administrative access.'],
        rollback: { summary: 'Delete grant', doesNotUndo: 'Does not recall downloads.' },
      }),
    });
    await policyPanel.preview();
    assert.ok(policyHost.querySelector('[data-oc-lockout-risk="true"]'));
    const policyConfirm = policyHost.querySelector('[data-oc-confirm-policy="true"]') as { checked: boolean; dispatchEvent: (ev: unknown) => void };
    policyConfirm.checked = true;
    policyConfirm.dispatchEvent(new win.Event('change'));
    const saveBtn = [...policyHost.querySelectorAll('button')].find((b) => b.textContent === 'Save policy change') as { disabled: boolean };
    assert.equal(saveBtn.disabled, true, 'save stays disabled when lockout risk is flagged');

    // 6. Support-only diagnostics view ONLY calls diagnostics endpoint (never operator recovery endpoint).
    const supHost = doc.createElement('div');
    const supCalls: string[] = [];
    await renderRecoveryView(supHost, new URLSearchParams(), {
      el,
      supportOnly: true,
      api: async (path: string) => {
        supCalls.push(path);
        return { audience: 'support-redacted', redacted: true, redactionPolicy: 'Secrets stripped.', secretsExposed: false };
      },
    });
    assert.deepEqual(supCalls, ['/api/v1/system/recovery/diagnostics']);
    assert.ok(supHost.querySelector('[data-oc-diagnostics="true"]'));

    // 7. Registry extension keeps Plan 84 permission filtering intact.
    const reg = createActionRegistry(BUILTIN_ACTIONS);
    registerOperatorConfidence({ registry: reg, registerView: () => {}, viewDeps: () => ({ el }) });
    const memberCtx = { authenticated: true, role: 'member', canView: (id: string) => id === 'projects', canAction: () => false };
    const opCtx = { authenticated: true, role: 'owner', canView: () => true, canAction: () => true };
    assert.equal(reg.getPermitted('check-recovery', memberCtx), null);
    assert.ok(reg.getPermitted('check-recovery', opCtx));
  } finally {
    dom.window.close();
  }
});
