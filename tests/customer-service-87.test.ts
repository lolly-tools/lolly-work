// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 87 ("Help one person finish their task") deterministic test suite.
 *
 * Covers:
 *   - Support role boundaries (no new broad support role; denied ordinary roles)
 *   - Wrong account / identity mismatch, multi-programme partner, disabled account
 *   - Unavailable project, archived project, hidden project protection
 *   - Conflicting RBAC policy, pending approval, missing proof, expired invite
 *   - Expired download, delivery pending, delivery awaiting approval, remote failure,
 *     and honest local-only / interrupted download explanation
 *   - Strict redaction of signed URLs, tokens, secrets and hidden identities in
 *     responses and copyable safe replies (including RTL language preview)
 *   - Support-only user unable to grant access, read hidden work or discover
 *     unrelated tenants
 *   - Authorised repair with explicit confirmation, audience review, audit trail
 *     and live recheck; recheck after external admin intervention
 *   - Stale / shared diagnostic case links respecting current permissions
 *   - Console Support desk UI (console/support-desk.js) in JSDOM
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mintInviteToken } from '../server/src/access/invite-token.ts';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { ROLES, type Grant } from '../server/src/rbac/evaluate.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { redactText, sanitizeSafeReply } from '../server/src/support/redact.ts';
import { mintCaseReference, readCaseReference } from '../server/src/support/reference.ts';
import { resolveSupportCapabilities } from '../server/src/support/roles.ts';
import type { SupportExplanation } from '../server/src/support/explain.ts';
import { renderSupportDeskView } from '../console/support-desk.js';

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

let packDir = '';
let server: Server | null = null;
let baseUrl = '';
const store = createMemoryStore();
const SESSION_SECRET = 'plan-87-session-secret';

async function login(email: string): Promise<{ cookie: string; userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
  assert.equal(res.status, 302, `dev login failed for ${email}`);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
  const sessRes = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie } });
  assert.equal(sessRes.status, 200);
  const sess = (await sessRes.json()) as { user: { id?: string; sub?: string } };
  const users = await store.findUsersByEmail(email);
  return { cookie, userId: users[0]?.id ?? sess.user.id ?? '' };
}

async function apiJson<T = unknown>(
  cookie: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      cookie,
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const data = (await res.json().catch(() => null)) as T;
  return { status: res.status, data };
}

before(async () => {
  packDir = await mkdtemp(join(tmpdir(), 'lw-plan-87-'));
  for (const dir of ['assets', 'tools']) await mkdir(join(packDir, 'catalog', dir), { recursive: true });
  await writeFile(join(packDir, 'catalog', 'tools', 'index.json'), JSON.stringify({
    version: 1,
    tools: [{ id: 'poster', name: 'Poster', version: '1.0.0' }],
  }));
  await writeFile(join(packDir, 'catalog', 'assets', 'index.json'), JSON.stringify({ assets: [] }));

  const config = parseConfig(JSON.stringify({
    instance: { name: 'Harbour Studio', baseUrl: 'http://localhost', pack: packDir },
    policy: { invites: { projectRoles: ['viewer', 'commenter', 'editor'] } },
    rateLimit: { enabled: false },
    dev: {
      enabled: true,
      users: [
        { email: 'owner@harbour.test', name: 'Ada Owner', groups: ['owner'] },
        { email: 'admin-del@harbour.test', name: 'Dana Delegated', groups: ['ops-invite'] },
        { email: 'support@harbour.test', name: 'Sam Support', groups: ['helpdesk'] },
        { email: 'prog-mgr@harbour.test', name: 'Pat Manager', groups: ['partner-ops'] },
        { email: 'member@harbour.test', name: 'Mina Member', groups: ['staff'] },
        { email: 'viewer@harbour.test', name: 'Vic Viewer', groups: ['viewers'] },
        { email: 'reviewer@harbour.test', name: 'Robin Reviewer', groups: ['approver', 'brand-review'] },
        { email: 'disabled@harbour.test', name: 'Dan Disabled', groups: ['staff'] },
        { email: 'alex@northwind.example', name: 'Alex Partner', groups: ['programme-resellers-emea', 'company-northwind-emea', 'programme-global-si', 'company-northwind-si', 'partner'] },
        { email: 'secret@globex.example', name: 'Gail Globex', groups: ['programme-globex-secret', 'company-globex-co', 'partner'] },
        { email: 'clara@harbour.test', name: 'Clara Confidential', groups: ['executive'] },
      ],
    },
  }));

  const app = buildApp({
    config,
    store,
    blobs: createMemoryBlobStore(),
    secrets: { session: SESSION_SECRET, link: 'plan-87-link-secret' },
  });
  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Bootstrap all users into store via dev login.
  for (const email of [
    'owner@harbour.test',
    'admin-del@harbour.test',
    'support@harbour.test',
    'prog-mgr@harbour.test',
    'member@harbour.test',
    'viewer@harbour.test',
    'reviewer@harbour.test',
    'disabled@harbour.test',
    'alex@northwind.example',
    'secret@globex.example',
    'clara@harbour.test',
  ]) {
    await login(email);
  }

  const [supportUser] = await store.findUsersByEmail('support@harbour.test');
  const [adminDelUser] = await store.findUsersByEmail('admin-del@harbour.test');
  const [progMgrUser] = await store.findUsersByEmail('prog-mgr@harbour.test');
  const [disabledUser] = await store.findUsersByEmail('disabled@harbour.test');
  const [alexUser] = await store.findUsersByEmail('alex@northwind.example');
  const [globexUser] = await store.findUsersByEmail('secret@globex.example');
  const [claraUser] = await store.findUsersByEmail('clara@harbour.test');
  const [memberUser] = await store.findUsersByEmail('member@harbour.test');
  const [ownerUser] = await store.findUsersByEmail('owner@harbour.test');
  assert.ok(supportUser && adminDelUser && progMgrUser && disabledUser && alexUser && globexUser && claraUser && memberUser && ownerUser);

  // Support-only user gets ONLY message.send (matches Plan 84 support-only tier).
  await store.putGrant({ principal: `user:${supportUser.id}`, action: 'message.send', resource: '*', effect: 'allow' });
  // Non-owner delegated inviter (has user.invite + grant.edit, NOT owner role).
  await store.putGrant({ principal: `user:${adminDelUser.id}`, action: 'user.invite', resource: '*', effect: 'allow' });
  await store.putGrant({ principal: `user:${adminDelUser.id}`, action: 'grant.edit', resource: '*', effect: 'allow' });
  await store.putLocalGroup({ name: 'design-team', createdAt: '2026-12-19T12:00:00Z' });
  // Delegated programme manager manages ONLY resellers-emea (NOT global-si or globex-secret).
  await store.putGrant({ principal: `user:${progMgrUser.id}`, action: 'programme.manage', resource: 'programme:resellers-emea', effect: 'allow' });
  // Conflicting policy test: explicit deny of session.edit on member for poster tool.
  await store.putGrant({ principal: `user:${memberUser.id}`, action: 'export.download', resource: 'tool:poster', effect: 'deny' });
  await store.putGrant({ principal: `user:${memberUser.id}`, action: 'session.edit', resource: '*', effect: 'deny' });

  // Disable disabledUser.
  await store.setUserDisabled(disabledUser.id, '2026-12-18T09:00:00Z');

  // Seed partner programmes, companies and memberships.
  const now = '2026-12-19T12:00:00Z';
  await store.putProgramme({ id: 'resellers-emea', name: 'Resellers EMEA', createdBy: `user:${ownerUser.id}`, createdAt: now, updatedAt: now, version: 1 });
  await store.putProgramme({ id: 'global-si', name: 'Global SI Partners', createdBy: `user:${ownerUser.id}`, createdAt: now, updatedAt: now, version: 1, endedAt: '2026-12-10T00:00:00Z' });
  await store.putProgramme({ id: 'globex-secret', name: 'Globex Unrelated Tenant', createdBy: `user:${ownerUser.id}`, createdAt: now, updatedAt: now, version: 1 });

  await store.putCompany({ id: 'northwind-emea', programmeId: 'resellers-emea', name: 'Northwind EMEA', createdBy: `user:${ownerUser.id}`, createdAt: now, updatedAt: now });
  await store.putCompany({ id: 'northwind-si', programmeId: 'global-si', name: 'Northwind Global', createdBy: `user:${ownerUser.id}`, createdAt: now, updatedAt: now, endedAt: '2026-12-10T00:00:00Z' });
  await store.putCompany({ id: 'globex-co', programmeId: 'globex-secret', name: 'Globex Holdings', createdBy: `user:${ownerUser.id}`, createdAt: now, updatedAt: now });

  await store.putMembership({ programmeId: 'resellers-emea', email: 'alex@northwind.example', userId: alexUser.id, companyId: 'northwind-emea', addedBy: `user:${ownerUser.id}`, addedAt: now });
  await store.putMembership({ programmeId: 'global-si', email: 'alex@northwind.example', userId: alexUser.id, companyId: 'northwind-si', addedBy: `user:${ownerUser.id}`, addedAt: now, endedAt: '2026-12-10T00:00:00Z' });
  await store.putMembership({ programmeId: 'globex-secret', email: 'secret@globex.example', userId: globexUser.id, companyId: 'globex-co', addedBy: `user:${ownerUser.id}`, addedAt: now });

  // Seed projects:
  // 1. Hidden private project owned by Clara (support-only MUST NOT read its title/content/owner).
  await store.putProject({
    id: 'proj-falcon-hidden',
    name: 'Project Falcon Secret Roadmap',
    visibility: 'private',
    ownerId: claraUser.id,
    createdAt: now,
  });
  // 2. Instance-audience project (visible to internal staff, excludes partner accounts!).
  await store.putProject({
    id: 'proj-summit-open',
    name: 'Summit 2026 Campaign',
    visibility: { groups: ['helpdesk'] },
    sharing: { general: { audience: 'instance', role: 'viewer' } },
    ownerId: ownerUser.id,
    createdAt: now,
  });
  // 3. Archived project.
  await store.putProject({
    id: 'proj-archived',
    name: 'Autumn 2025 Archive',
    visibility: { groups: ['helpdesk'] },
    ownerId: ownerUser.id,
    createdAt: now,
    archivedAt: '2026-12-01T00:00:00Z',
  });
  // 4. Recheck project (visible to support-only as viewer, member initially not added).
  await store.putProject({
    id: 'proj-recheck',
    name: 'Spring Launch Assets',
    visibility: { groups: ['helpdesk'] },
    ownerId: ownerUser.id,
    createdAt: now,
  });

  // Seed invitations:
  // 1. Pending invitation for wrong-account test.
  await store.createInvitation({
    id: 'inv_wrong_acct',
    email: 'invited.partner@harbour.test',
    groups: [],
    projects: [{ projectId: 'proj-summit-open', role: 'editor' }],
    invitedBy: `user:${ownerUser.id}`,
    createdAt: now,
    expiresAt: '2027-01-15T00:00:00Z',
    createdVia: 'console',
  });
  // 2. Expired invitation for reissue repair test.
  await store.createInvitation({
    id: 'inv_expired_1',
    email: 'expired.guest@harbour.test',
    groups: [],
    projects: [{ projectId: 'proj-summit-open', role: 'viewer' }],
    invitedBy: `user:${ownerUser.id}`,
    createdAt: '2026-11-01T00:00:00Z',
    expiresAt: '2026-11-15T00:00:00Z',
    createdVia: 'console',
  });

  // Seed renders and deliveries for memberUser:
  const principal = `user:${memberUser.id}`;
  // 1. Expired server download.
  await store.insertRender({
    id: 'rnd_expired_1',
    principal,
    request: { toolId: 'poster', format: 'png', inputs: { headline: 'Private Draft Headline' }, priority: 5, maxAttempts: 1 },
    requestHash: 'hash-exp-1',
    state: 'succeeded',
    attempt: 1,
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:01:00Z',
    availableAt: '2026-12-01T10:00:00Z',
    finishedAt: '2026-12-01T10:01:00Z',
    output: {
      name: 'default',
      ref: 'blobs/secret-ref-key-99',
      mime: 'image/png',
      size: 1234,
      sha256: 'abc123',
      cacheKey: 'ck-1',
      expiredAt: '2026-12-15T00:00:00Z',
    },
  });
  // 2. Pending scheduled delivery.
  await store.putDelivery({
    id: 'dlv_pending_1',
    principal,
    destinationId: 'cdn-prod',
    destinationVersion: 'v1',
    name: 'summit-poster.png',
    format: 'png',
    contentType: 'image/png',
    size: 2048,
    sha256: 'def456',
    requestHash: 'del-hash-1',
    sourceRef: 'blobs/del-src-1',
    state: 'queued',
    attempt: 0,
    createdAt: now,
    updatedAt: now,
    deliverNotBefore: '2026-12-21T08:00:00Z',
  });
  // 3. Failed remote delivery carrying a signed URL and bearer token in error message.
  await store.putDelivery({
    id: 'dlv_failed_secret',
    principal,
    destinationId: 's3-archive',
    destinationVersion: 'v1',
    name: 'campaign-hero.pdf',
    format: 'pdf',
    contentType: 'application/pdf',
    size: 4096,
    sha256: 'ghi789',
    requestHash: 'del-hash-2',
    sourceRef: 'blobs/del-src-2',
    state: 'failed',
    attempt: 2,
    error: `Upload rejected at https://s3.example/bucket/out.pdf?X-Amz-Signature=deadbeef123456&token=supersecret with Bearer ${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjMifQ', 'sig123456789'].join('.')} and ${'lw_' + 'secretkey1234567890'}`,
    createdAt: now,
    updatedAt: now,
  });
  // 4. Delivery awaiting approval + rejected missing-proof approval.
  await store.putApproval({
    id: 'apr_delivery_wait',
    subjectType: 'delivery',
    subjectRef: 'dlv_wait_approval',
    title: 'Summit Hero Delivery',
    chainId: 'brand-signoff',
    chain: {
      id: 'brand-signoff',
      name: 'Brand sign-off',
      steps: [{ name: 'Brand review', approvers: { groups: ['brand-review'] }, rule: 'any' }],
      onReject: 'return-to-submitter',
    },
    state: 'in_review',
    stepIndex: 0,
    nominees: [],
    actions: [],
    createdBy: memberUser.id,
    createdAt: now,
  });
  await store.putDelivery({
    id: 'dlv_wait_approval',
    principal,
    destinationId: 'press-room',
    destinationVersion: 'v1',
    name: 'press-hero.png',
    format: 'png',
    contentType: 'image/png',
    size: 3000,
    sha256: 'jkl012',
    requestHash: 'del-hash-3',
    sourceRef: 'blobs/del-src-3',
    state: 'awaiting-approval',
    approvalId: 'apr_delivery_wait',
    attempt: 0,
    createdAt: now,
    updatedAt: now,
  });
  await store.putApproval({
    id: 'apr_missing_proof',
    subjectType: 'export-review',
    subjectRef: 'poster-v1',
    title: 'Event Flyer',
    chainId: 'brand-signoff',
    chain: {
      id: 'brand-signoff',
      name: 'Brand sign-off',
      steps: [{ name: 'Brand review', approvers: { groups: ['brand-review'] }, rule: 'any' }],
      onReject: 'return-to-submitter',
    },
    state: 'rejected',
    stepIndex: 0,
    nominees: [],
    actions: [{ actor: 'rev-1', step: 0, action: 'reject', comment: 'Missing proof attachment for legal check', at: now }],
    createdBy: memberUser.id,
    createdAt: now,
  });
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (packDir) await rm(packDir, { recursive: true, force: true });
});

test('support role audit adds no new broad role and denies unpermitted roles', async () => {
  // Verify ROLES has not been widened with an ad-hoc support role.
  assert.ok(!(ROLES as readonly string[]).includes('support'), 'must not invent a new support role in ROLES');

  const member = await login('member@harbour.test');
  const viewer = await login('viewer@harbour.test');
  const reviewer = await login('reviewer@harbour.test');
  const partner = await login('alex@northwind.example');

  for (const denied of [member, viewer, reviewer, partner]) {
    const cap = await apiJson(denied.cookie, '/api/v1/support/capabilities');
    assert.equal(cap.status, 403);
    const lookup = await apiJson(denied.cookie, '/api/v1/support/lookup?q=summit');
    assert.equal(lookup.status, 403);
    const exp = await apiJson(denied.cookie, '/api/v1/support/explain', {
      method: 'POST',
      body: { question: 'access', email: 'member@harbour.test' },
    });
    assert.equal(exp.status, 403);
  }

  // Unauthenticated caller gets 401.
  const anonRes = await fetch(`${baseUrl}/api/v1/support/capabilities`);
  assert.equal(anonRes.status, 401);

  // Even if a partner somehow received message.send, partnerActionClosed blocks them.
  const [alexUser] = await store.findUsersByEmail('alex@northwind.example');
  const partnerCaps = resolveSupportCapabilities(
    alexUser!,
    [{ principal: `user:${alexUser!.id}`, action: 'message.send', resource: '*', effect: 'allow' }],
    { policy: parseConfig(JSON.stringify({ instance: { name: 'T', baseUrl: 'http://localhost', pack: packDir }, dev: { enabled: true } })).policy },
    [],
  );
  assert.equal(partnerCaps.tier, 'none');
  assert.equal(partnerCaps.canUseSupportDesk, false);
});

test('wrong identity explanation masks emails, compares views, supports RTL reply and strips secrets', async () => {
  const support = await login('support@harbour.test');

  const { status, data } = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: {
      question: 'access',
      invitationId: 'inv_wrong_acct',
      signedInEmail: 'personal.alex@gmail.com',
      language: 'en',
    },
  });
  assert.equal(status, 200);
  assert.equal(data.primaryCause.code, 'wrong_account');
  assert.match(data.primaryCause.detail, /The invitation was for a different account\. Ask the recipient to switch accounts\./);
  assert.equal(data.identityCheck.status, 'mismatch');
  assert.equal(data.identityCheck.maskedTarget, 'in•••@harbour.test');
  assert.match(data.identityCheck.maskedTargetSpoken ?? '', /starts with in/);
  assert.equal(data.identityCheck.maskedSignedIn, 'pe•••@gmail.com');
  assert.equal(data.sampleContext.mode, 'read-only-sample');
  assert.equal(data.sampleContext.impersonation, false);
  assert.equal(data.safeReply.autoSendSupported, false);
  assert.equal(data.safeReply.direction, 'ltr');
  assert.equal(data.diagnosticReference.grantsAuthority, false);
  assert.equal(data.diagnosticReference.rechecksPermissions, true);
  assert.ok(data.diagnosticReference.code.startsWith('sup1_'));

  // Applicant view and copied safe reply must NEVER leak full emails or the diagnostic code.
  assert.doesNotMatch(data.safeReply.text, /invited\.partner@harbour\.test/);
  assert.doesNotMatch(data.safeReply.text, /personal\.alex@gmail\.com/);
  assert.doesNotMatch(data.safeReply.text, /sup1_/);
  assert.equal(data.applicantView.summary, data.safeReply.text);
  assert.ok(data.applicantView.nextSteps.length >= 1);

  // Arabic RTL reply preview works cleanly and stays masked.
  const rtl = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: {
      question: 'access',
      invitationId: 'inv_wrong_acct',
      signedInEmail: 'personal.alex@gmail.com',
      language: 'ar',
    },
  });
  assert.equal(rtl.status, 200);
  assert.equal(rtl.data.safeReply.language, 'ar');
  assert.equal(rtl.data.safeReply.direction, 'rtl');
  assert.doesNotMatch(rtl.data.safeReply.text, /invited\.partner@harbour\.test/);
});

test('multi-programme partner disambiguation and strict unrelated tenant isolation', async () => {
  const owner = await login('owner@harbour.test');
  const progMgr = await login('prog-mgr@harbour.test');
  const support = await login('support@harbour.test');

  // 1. Operator sees BOTH programmes for Alex (active Resellers EMEA + ended Global SI) and
  // explains why instance-wide project sharing excludes partner accounts.
  const opExp = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: {
      question: 'access',
      email: 'alex@northwind.example',
      projectId: 'proj-summit-open',
    },
  });
  assert.equal(opExp.status, 200);
  assert.equal(opExp.data.identityCheck.programmes.length, 2);
  assert.ok(opExp.data.identityCheck.programmes.some((p) => p.id === 'resellers-emea' && p.status === 'active'));
  assert.ok(opExp.data.identityCheck.programmes.some((p) => p.id === 'global-si' && p.status === 'ended'));
  assert.equal(opExp.data.primaryCause.code, 'partner_excluded_from_instance_audience');
  assert.ok(opExp.data.reasonTree.some((r) => r.code === 'multi_programme_scope'));

  // 2. Delegated manager of ONLY resellers-emea sees resellers-emea ONLY, never global-si or globex-secret!
  const mgrExp = await apiJson<SupportExplanation>(progMgr.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: {
      question: 'denied',
      email: 'alex@northwind.example',
      action: 'delivery.create',
    },
  });
  assert.equal(mgrExp.status, 200);
  assert.equal(mgrExp.data.primaryCause.code, 'partner_scope_restriction');
  assert.deepEqual(mgrExp.data.identityCheck.programmes.map((p) => p.id), ['resellers-emea']);
  assert.doesNotMatch(JSON.stringify(mgrExp.data), /Global SI|global-si|Globex|globex-secret/);

  // Delegated manager probing unrelated tenant globex-secret gets restricted with zero leakage.
  const mgrUnrelated = await apiJson<SupportExplanation>(progMgr.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', email: 'secret@globex.example' },
  });
  assert.equal(mgrUnrelated.status, 200);
  assert.equal(mgrUnrelated.data.outcome, 'restricted');
  assert.equal(mgrUnrelated.data.primaryCause.code, 'scope_restricted');
  assert.doesNotMatch(JSON.stringify(mgrUnrelated.data), /Globex|globex-secret|globex\.example/);

  // 3. Support-only user cannot discover unrelated partner tenants via explain OR lookup.
  const supTenant = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', email: 'secret@globex.example', programmeId: 'globex-secret' },
  });
  assert.equal(supTenant.status, 200);
  assert.equal(supTenant.data.outcome, 'restricted');
  assert.equal(supTenant.data.primaryCause.code, 'scope_restricted');
  assert.equal(supTenant.data.identityCheck.maskedTarget, null);
  assert.deepEqual(supTenant.data.identityCheck.programmes, []);
  assert.doesNotMatch(JSON.stringify(supTenant.data), /Globex|globex-secret|globex\.example|Gail/);

  const supLookup = await apiJson<{ restricted: boolean; items: unknown[] }>(support.cookie, '/api/v1/support/lookup?q=globex');
  assert.equal(supLookup.status, 200);
  assert.equal(supLookup.data.restricted, true);
  assert.equal(supLookup.data.items.length, 0);
});

test('disabled account, unavailable project, archived project and hidden project protection', async () => {
  const owner = await login('owner@harbour.test');
  const support = await login('support@harbour.test');
  const [disabledUser] = await store.findUsersByEmail('disabled@harbour.test');
  assert.ok(disabledUser);

  // 1. Disabled account: support-only gets no repair fix and cannot re-enable.
  const supDisabled = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', email: 'disabled@harbour.test' },
  });
  assert.equal(supDisabled.status, 200);
  assert.equal(supDisabled.data.primaryCause.code, 'account_disabled');
  assert.equal(supDisabled.data.identityCheck.accountStatus, 'disabled');
  assert.equal(supDisabled.data.permittedFix, null, 'support-only must never get a repair action');

  const supRepairAttempt = await apiJson(support.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 're_enable_account', targetId: disabledUser.id, confirm: true, reason: 'Trying to enable' },
  });
  assert.equal(supRepairAttempt.status, 403, 'support-only user cannot re-enable accounts');

  // 2. Unavailable project and archived project.
  const missingProj = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', email: 'member@harbour.test', projectId: 'proj-does-not-exist' },
  });
  assert.equal(missingProj.status, 200);
  assert.equal(missingProj.data.primaryCause.code, 'project_unavailable');

  const archivedProj = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', email: 'member@harbour.test', projectId: 'proj-archived' },
  });
  assert.equal(archivedProj.status, 200);
  assert.equal(archivedProj.data.primaryCause.code, 'project_archived');

  // 3. Support-only user cannot read hidden project title, owner, or membership.
  const hiddenProj = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', email: 'member@harbour.test', projectId: 'proj-falcon-hidden' },
  });
  assert.equal(hiddenProj.status, 200);
  assert.equal(hiddenProj.data.outcome, 'restricted');
  assert.equal(hiddenProj.data.primaryCause.code, 'project_restricted_from_support');
  assert.equal(hiddenProj.data.sampleContext.projectLabel, 'Restricted project');
  assert.equal(hiddenProj.data.sampleContext.effectiveProjectRole, null);
  const rawHidden = JSON.stringify(hiddenProj.data);
  assert.doesNotMatch(rawHidden, /Falcon|Secret Roadmap|Clara Confidential|clara@harbour\.test/);

  // Support-only lookup also never surfaces hidden projects.
  const hiddenLookup = await apiJson<{ items: unknown[] }>(support.cookie, '/api/v1/support/lookup?q=Falcon');
  assert.equal(hiddenLookup.status, 200);
  assert.equal(hiddenLookup.data.items.length, 0);
});

test('export diagnostics distinguish expired download, pending delivery, awaiting approval, cancelled delivery, remote failure with redacted secrets and local-only work', async () => {
  const owner = await login('owner@harbour.test');
  const support = await login('support@harbour.test');

  // 1. Operator inspects expired download (no draft inputs or blob ref leaked).
  const expired = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'member@harbour.test', renderId: 'rnd_expired_1' },
  });
  assert.equal(expired.status, 200);
  assert.equal(expired.data.primaryCause.code, 'download_expired');
  assert.doesNotMatch(JSON.stringify(expired.data), /Private Draft Headline|secret-ref-key-99/);

  // 2. Operator inspects scheduled pending delivery.
  const pending = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'member@harbour.test', deliveryId: 'dlv_pending_1' },
  });
  assert.equal(pending.status, 200);
  assert.equal(pending.data.primaryCause.code, 'delivery_pending');
  assert.match(pending.data.safeReply.text, /2026-12-21T08:00:00Z/);

  // 3. Operator inspects delivery awaiting approval: agent sees step name, safe reply NEVER leaks internal step name.
  const waiting = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'member@harbour.test', deliveryId: 'dlv_wait_approval' },
  });
  assert.equal(waiting.status, 200);
  assert.equal(waiting.data.primaryCause.code, 'delivery_awaiting_approval');
  assert.match(waiting.data.primaryCause.detail, /Brand review/);
  assert.doesNotMatch(waiting.data.safeReply.text, /Brand review/, 'copyable reply must never leak internal reviewer step names');

  // 4. Remote delivery failure with secrets/signed URLs stripped from BOTH agent view and safe reply.
  const failed = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'member@harbour.test', deliveryId: 'dlv_failed_secret' },
  });
  assert.equal(failed.status, 200);
  assert.equal(failed.data.primaryCause.code, 'remote_delivery_failed');
  const serialized = JSON.stringify(failed.data);
  assert.doesNotMatch(serialized, /deadbeef123456|supersecret|eyJhbGci|sig123456789|lw_secretkey/);
  assert.match(failed.data.primaryCause.detail, /\[redacted link\]/);

  // 5. Local-only / interrupted export with honest knowledge limits (support-only does not read another user's private records).
  const localOnly = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'viewer@harbour.test', localDeviceHint: true },
  });
  assert.equal(localOnly.status, 200);
  assert.equal(localOnly.data.outcome, 'unknown-local');
  assert.equal(localOnly.data.primaryCause.code, 'local_only_or_interrupted');
  assert.ok(localOnly.data.knowledgeLimits.some((l) => /never upload|local/i.test(l)));
  assert.match(localOnly.data.safeReply.text, /Downloads folder/i);

  // 6. Support-only CANNOT inspect another user's private render, delivery, or approval metadata!
  const supRender = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'member@harbour.test', renderId: 'rnd_expired_1' },
  });
  assert.equal(supRender.status, 200);
  assert.equal(supRender.data.outcome, 'restricted');
  assert.equal(supRender.data.primaryCause.code, 'scope_restricted');
  assert.doesNotMatch(JSON.stringify(supRender.data), /rnd_expired_1|poster/);

  const supAutoExport = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'member@harbour.test' },
  });
  assert.equal(supAutoExport.status, 200);
  assert.equal(supAutoExport.data.primaryCause.code, 'local_only_or_interrupted');
  assert.doesNotMatch(JSON.stringify(supAutoExport.data), /rnd_expired_1|dlv_pending_1|cdn-prod|press-room|Brand review/);

  const supApproval = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'denied', email: 'member@harbour.test', approvalId: 'apr_delivery_wait' },
  });
  assert.equal(supApproval.status, 200);
  assert.equal(supApproval.data.outcome, 'restricted');
  assert.equal(supApproval.data.primaryCause.code, 'scope_restricted');
  assert.doesNotMatch(JSON.stringify(supApproval.data), /apr_delivery_wait|Brand review/);
});

test('conflicting policy, export approval requirement and missing proof diagnosis', async () => {
  const owner = await login('owner@harbour.test');

  const conflict = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'denied', email: 'member@harbour.test', action: 'session.edit' },
  });
  assert.equal(conflict.status, 200);
  assert.equal(conflict.data.primaryCause.code, 'conflicting_policy');
  assert.match(conflict.data.primaryCause.detail, /explicit deny/i);

  const exportApproval = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'denied', email: 'member@harbour.test', action: 'export.download', toolId: 'poster' },
  });
  assert.equal(exportApproval.status, 200);
  assert.equal(exportApproval.data.primaryCause.code, 'export_requires_approval');

  const missingProof = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'denied', email: 'member@harbour.test', approvalId: 'apr_missing_proof' },
  });
  assert.equal(missingProof.status, 200);
  assert.equal(missingProof.data.primaryCause.code, 'missing_proof');
});

test('authorised repair requires confirmation, audience review and audit reason; support-only cannot grant access', async () => {
  const owner = await login('owner@harbour.test');
  const support = await login('support@harbour.test');

  // Expired invitation: support-only gets NO permittedFix and 403 on repair.
  const supExp = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', invitationId: 'inv_expired_1' },
  });
  assert.equal(supExp.status, 200);
  assert.equal(supExp.data.primaryCause.code, 'invite_expired');
  assert.equal(supExp.data.permittedFix, null);

  const supReissue = await apiJson(support.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 'reissue_invitation', targetId: 'inv_expired_1', confirm: true, reviewedAudience: true, reason: 'Attempt by support' },
  });
  assert.equal(supReissue.status, 403);

  // Operator sees permittedFix with full audience details (project name + role) and must provide confirm + reviewedAudience + reason.
  const opExp = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', invitationId: 'inv_expired_1' },
  });
  assert.equal(opExp.status, 200);
  assert.equal(opExp.data.permittedFix?.action, 'reissue_invitation');
  assert.equal(opExp.data.permittedFix?.requiresAudienceReview, true);
  assert.ok(
    opExp.data.permittedFix?.audienceSummary.some((line) => line.includes('Summit 2026 Campaign (viewer)')),
    'reissue audience review must list concrete project name and role',
  );

  const noConfirm = await apiJson(owner.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 'reissue_invitation', targetId: 'inv_expired_1', confirm: false, reviewedAudience: true, reason: 'Ticket 42' },
  });
  assert.equal(noConfirm.status, 400);

  const noAudience = await apiJson(owner.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 'reissue_invitation', targetId: 'inv_expired_1', confirm: true, reviewedAudience: false, reason: 'Ticket 42' },
  });
  assert.equal(noAudience.status, 400);

  const noReason = await apiJson(owner.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 'reissue_invitation', targetId: 'inv_expired_1', confirm: true, reviewedAudience: true, reason: '   ' },
  });
  assert.equal(noReason.status, 400);

  // Authorised reissue succeeds, writes audit row with actor/reason/result, and returns recheck.
  const reissued = await apiJson<{ ok: boolean; repair: { invitationId: string; status: string }; recheck: SupportExplanation }>(owner.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: {
      action: 'reissue_invitation',
      targetId: 'inv_expired_1',
      confirm: true,
      reviewedAudience: true,
      reason: 'Ticket #87: recipient asked for fresh invite',
      recheck: { question: 'access', email: 'expired.guest@harbour.test' },
    },
  });
  assert.equal(reissued.status, 200);
  assert.equal(reissued.data.ok, true);
  assert.equal(reissued.data.recheck.primaryCause.code, 'invite_pending');

  const auditEvents = await store.listAudit();
  const repairAudit = auditEvents.find((e) => e.action === 'support.repair' && e.subject === `invitation:${reissued.data.repair.invitationId}`);
  assert.ok(repairAudit, 'repair must be recorded under existing audit log');
  assert.equal(repairAudit.actor, `user:${owner.userId}`);
  assert.match(String(repairAudit.payload?.reason ?? ''), /Ticket #87/);
  assert.equal(repairAudit.payload?.result, 'created');
});

test('recheck after admin intervention and stale case links respecting current permissions', async () => {
  const owner = await login('owner@harbour.test');
  const support = await login('support@harbour.test');
  const [memberUser] = await store.findUsersByEmail('member@harbour.test');
  const [supportUser] = await store.findUsersByEmail('support@harbour.test');
  assert.ok(memberUser && supportUser);

  // 1. Support checks why member cannot open proj-recheck -> not_a_project_member.
  const beforeFix = await apiJson<SupportExplanation>(support.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', email: 'member@harbour.test', projectId: 'proj-recheck' },
  });
  assert.equal(beforeFix.status, 200);
  assert.equal(beforeFix.data.primaryCause.code, 'not_a_project_member');
  const caseRef = beforeFix.data.diagnosticReference.code;

  // 2. Admin intervenes and adds member to proj-recheck.
  await store.putProjectMember({
    projectId: 'proj-recheck',
    userId: memberUser.id,
    role: 'viewer',
    addedBy: `user:${owner.userId}`,
    addedAt: '2026-12-20T01:00:00Z',
  });

  // 3. Support rechecks the SAME case link -> now resolved!
  const afterFix = await apiJson<SupportExplanation>(support.cookie, `/api/v1/support/cases/${encodeURIComponent(caseRef)}`);
  assert.equal(afterFix.status, 200);
  assert.equal(afterFix.data.outcome, 'resolved');
  assert.equal(afterFix.data.primaryCause.code, 'access_allowed');

  // 4. Operator creates a case link for the HIDDEN project (operator sees its real title).
  const opHidden = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', email: 'member@harbour.test', projectId: 'proj-falcon-hidden' },
  });
  assert.equal(opHidden.status, 200);
  assert.equal(opHidden.data.sampleContext.projectLabel, 'Project Falcon Secret Roadmap');
  const opHiddenRef = opHidden.data.diagnosticReference.code;

  // Opening that EXACT operator link as support-only MUST NOT leak the hidden project!
  const supReopenHidden = await apiJson<SupportExplanation>(support.cookie, `/api/v1/support/cases/${encodeURIComponent(opHiddenRef)}`);
  assert.equal(supReopenHidden.status, 200);
  assert.equal(supReopenHidden.data.primaryCause.code, 'project_restricted_from_support');
  assert.equal(supReopenHidden.data.sampleContext.projectLabel, 'Restricted project');
  assert.doesNotMatch(JSON.stringify(supReopenHidden.data), /Falcon|Secret Roadmap|Clara/);

  // 5. Revoke support user's message.send grant -> old case link is now refused 403!
  await store.deleteGrant({ principal: `user:${supportUser.id}`, action: 'message.send', resource: '*', effect: 'allow' });
  try {
    const revokedCheck = await apiJson(support.cookie, `/api/v1/support/cases/${encodeURIComponent(caseRef)}`);
    assert.equal(revokedCheck.status, 403, 'stale case link must respect revoked permissions');
  } finally {
    // Restore grant for subsequent tests.
    await store.putGrant({ principal: `user:${supportUser.id}`, action: 'message.send', resource: '*', effect: 'allow' });
  }

  // 6. Tampered reference returns 400 INVALID_REFERENCE.
  const tampered = await apiJson(support.cookie, `/api/v1/support/cases/${encodeURIComponent(`${caseRef}x`)}`);
  assert.equal(tampered.status, 400);
});

test('redaction and sealed reference helpers strip every secret form and reject wrong keys', () => {
  const sampleJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJ1IjoiMSJ9', 'abcdef1234567890'].join('.');
  const sampleAws = `${'AKIA'}IOSFODNN7EXAMPLE`;
  const sampleLollyKey = `${'lw_'}abcdef123456789012`;
  const dirty = [
    'Open https://work.test/l/invite/tok_secret_1234567890 to join.',
    'Download https://s3.example/b/f.png?X-Amz-Signature=abc987&Expires=9999.',
    'Reset at /api/auth/password/set?token=reset99999999.',
    `Header Bearer ${sampleJwt}`,
    `Key ${sampleLollyKey} and ${sampleAws} and password=hunter2`,
    'Hidden work Project Falcon Secret Roadmap owned by clara@harbour.test',
  ].join('\n');

  const scrubbed = sanitizeSafeReply(dirty, { forbiddenValues: ['Project Falcon Secret Roadmap'] });
  assert.doesNotMatch(scrubbed, /tok_secret|abc987|reset99999999|eyJhbGci|lw_abcdef|IOSFODNN7EXAMPLE|hunter2|Falcon|clara@harbour\.test/);
  assert.match(scrubbed, /\[redacted link\]/);
  assert.match(scrubbed, /cl•••@harbour\.test/);
  assert.equal(redactText('https://example.org/docs/help'), 'https://example.org/docs/help', 'non-secret public URLs are preserved');

  // Reference sealing is opaque and rejects wrong secret.
  const code = mintCaseReference({ question: 'access', email: 'secret@harbour.test', createdAt: '2026-12-20T00:00:00Z' }, 'secret-a');
  assert.doesNotMatch(code, /secret@harbour\.test/);
  assert.equal(readCaseReference(code, 'secret-b'), null);
  assert.equal(readCaseReference(code, ['secret-b', 'secret-a'])?.email, 'secret@harbour.test');
});

test('console Support desk view renders masked identity, separate reply vs reference, read-only support and confirmed operator repair', async () => {
  const support = await login('support@harbour.test');
  const owner = await login('owner@harbour.test');

  const runUi = async (cookie: string, query: string) => {
    const dom = new JSDOM('<!doctype html><html><body><main id="main"></main></body></html>', {
      url: `https://work.test/admin#/support${query}`,
    });
    const win = dom.window;
    const main = win.document.getElementById('main')!;
    const copied: string[] = [];
    Object.defineProperty(win.navigator, 'clipboard', {
      value: { writeText: async (text: string) => { copied.push(text); } },
      configurable: true,
    });
    const api = async (path: string, opts?: { method?: string; body?: unknown }) => {
      const { status, data } = await apiJson(cookie, path, opts);
      if (status >= 400) {
        const errObj = (data as { error?: { message?: string; code?: string } } | null)?.error;
        throw Object.assign(new Error(errObj?.message || 'Error'), { status, code: errObj?.code });
      }
      return data;
    };
    await renderSupportDeskView(main, new URLSearchParams(query.replace(/^\?/, '')), {
      el: makeEl(win.document),
      api,
      instanceName: 'Harbour Studio',
    });
    return { dom, win, main, copied };
  };

  // 1. Support-only view: sees read-only tier, masked identity with sr-only spoken span, copyable safe reply separate from private ref, and NO fix button.
  const supUi = await runUi(support.cookie, '?question=access&email=disabled@harbour.test');
  try {
    assert.match(String(supUi.main.textContent), /Support-only \(read-only\)/);
    supUi.main.querySelector('.support-form')!.dispatchEvent(new supUi.win.Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(supUi.main.querySelector('[data-primary-cause]')?.getAttribute('data-primary-cause'), 'account_disabled');
    assert.equal(supUi.main.querySelector('[data-support-fix]')?.getAttribute('data-support-fix'), 'none');
    assert.match(String(supUi.main.querySelector('.support-masked .sr-only')?.textContent), /starts with di/);

    // Copy reply copies safe reply text ONLY (not private sup1_ reference).
    supUi.main.querySelector('.support-copy-reply')!.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(supUi.copied.length, 1);
    assert.doesNotMatch(supUi.copied[0]!, /sup1_|disabled@harbour\.test/);

    // Copy reference copies private diagnostic code separately.
    supUi.main.querySelector('.support-copy-ref')!.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(supUi.copied.length, 2);
    assert.ok(supUi.copied[1]!.startsWith('sup1_'));

    // Record handoff writes audit event and displays copyable summary without auto-sending.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handoffBtn = [...supUi.main.querySelectorAll('button')].find((b: any) => b.textContent === 'Record handoff');
    handoffBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.match(String(supUi.main.querySelector('.support-handoff-summary')?.textContent), /Support handoff to:/);
  } finally {
    supUi.dom.window.close();
  }

  // 2. Operator view on disabled account: sees re_enable_account fix, requires confirmation + reason, then rechecks to resolved!
  const opUi = await runUi(owner.cookie, '?question=access&email=disabled@harbour.test');
  try {
    opUi.main.querySelector('.support-form')!.dispatchEvent(new opUi.win.Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 40));

    const fixCard = opUi.main.querySelector('[data-support-fix="re_enable_account"]');
    assert.ok(fixCard, 'operator should see permitted re_enable_account fix');
    const reasonInput = fixCard.querySelector('input[type="text"]');
    const confirmBox = fixCard.querySelector('input[type="checkbox"]');
    const applyBtn = fixCard.querySelector('button.primary');

    reasonInput.value = 'Ticket #99: verified identity with team lead';
    reasonInput.dispatchEvent(new opUi.win.Event('input'));
    confirmBox.checked = true;
    confirmBox.dispatchEvent(new opUi.win.Event('change'));
    applyBtn.click();
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(opUi.main.querySelector('[data-primary-cause]')?.getAttribute('data-primary-cause'), 'access_allowed');
    assert.equal(opUi.main.querySelector('[data-outcome]')?.getAttribute('data-outcome'), 'resolved');
  } finally {
    opUi.dom.window.close();
  }

  // 3. Denied role gets honest denial alert in UI.
  const member = await login('member@harbour.test');
  const memUi = await runUi(member.cookie, '');
  try {
    assert.equal(memUi.main.querySelector('[data-support-state]')?.getAttribute('data-support-state'), 'denied');
    assert.ok(memUi.main.querySelector('a[href="#/home"]'));
  } finally {
    memUi.dom.window.close();
  }
});

test('regression 1 & 2: switch-request approval enforces live invite, group privilege filter, expiry and old-invite revocation; project approval enforces role policy and blocks support-only managers', async () => {
  const owner = await login('owner@harbour.test');
  const adminDel = await login('admin-del@harbour.test');
  const support = await login('support@harbour.test');
  const [ownerUser] = await store.findUsersByEmail('owner@harbour.test');
  const [supportUser] = await store.findUsersByEmail('support@harbour.test');
  const [viewerUser] = await store.findUsersByEmail('viewer@harbour.test');
  assert.ok(ownerUser && supportUser && viewerUser);

  const nowIso = '2026-12-20T00:00:00Z';
  const origExpiry = '2027-02-01T12:00:00.000Z';

  // 1a. Switch request targeting an EXPIRED invitation must be refused 409 INVITATION_ENDED.
  await store.createInvitation({
    id: 'inv_switch_dead',
    email: 'dead.orig@harbour.test',
    groups: ['design-team'],
    projects: [],
    invitedBy: `user:${ownerUser.id}`,
    createdAt: '2026-11-01T00:00:00Z',
    expiresAt: '2026-11-10T00:00:00Z',
    createdVia: 'console',
  });
  await store.createAccessRequest({
    id: 'req_switch_dead',
    kind: 'switch',
    status: 'open',
    email: 'alt.dead@harbour.test',
    invitationId: 'inv_switch_dead',
    createdAt: nowIso,
    expiresAt: '2027-01-10T00:00:00Z',
  }, nowIso);
  const deadSwitch = await apiJson(owner.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 'approve_access_request', targetId: 'req_switch_dead', confirm: true, reviewedAudience: true, reason: 'Check dead switch' },
  });
  assert.equal(deadSwitch.status, 409);
  assert.equal(await store.findActiveInvitation('alt.dead@harbour.test'), null, 'must never issue invite for ended original invitation');

  // 1b. Switch request on a LIVE invitation carrying both "design-team" and "owner":
  // non-owner delegated inviter must strip "owner", preserve origExpiry, and revoke the old invite!
  await store.createInvitation({
    id: 'inv_switch_priv',
    email: 'priv.orig@harbour.test',
    groups: ['design-team', 'owner'],
    projects: [{ projectId: 'proj-summit-open', role: 'editor' }],
    invitedBy: `user:${ownerUser.id}`,
    createdAt: nowIso,
    expiresAt: origExpiry,
    createdVia: 'console',
  });
  await store.createAccessRequest({
    id: 'req_switch_priv',
    kind: 'switch',
    status: 'open',
    email: 'priv.switched@harbour.test',
    invitationId: 'inv_switch_priv',
    createdAt: nowIso,
    expiresAt: '2027-01-10T00:00:00Z',
  }, nowIso);

  const moved = await apiJson<{ ok: boolean; repair: { status: string; invitationId: string; oldInvitationRevoked: boolean; groupsGiven: string[]; groupsSkipped: string[] } }>(
    adminDel.cookie,
    '/api/v1/support/repair',
    {
      method: 'POST',
      body: { action: 'approve_access_request', targetId: 'req_switch_priv', confirm: true, reviewedAudience: true, reason: 'Verified switch request' },
    },
  );
  assert.equal(moved.status, 200);
  assert.equal(moved.data.repair.status, 'moved');
  assert.equal(moved.data.repair.oldInvitationRevoked, true);
  assert.deepEqual(moved.data.repair.groupsGiven, ['design-team']);
  assert.deepEqual(moved.data.repair.groupsSkipped, ['owner']);

  const oldAfter = await store.getInvitation('inv_switch_priv');
  assert.ok(oldAfter?.revokedAt, 'original invitation must be revoked on switch move');
  const newAfter = await store.getInvitation(moved.data.repair.invitationId);
  assert.ok(newAfter);
  assert.deepEqual(newAfter.groups, ['design-team'], 'owner group must not be escalated by non-owner');
  assert.equal(newAfter.expiresAt, origExpiry, 'original invitation expiry must be preserved');

  // 2. Project request: support-only user who IS a project manager is STILL blocked (403);
  // operator passing a role outside policy.invites.projectRoles ('manager') is refused 400 ROLE_NOT_ALLOWED.
  await store.putProjectMember({
    projectId: 'proj-summit-open',
    userId: supportUser.id,
    role: 'manager',
    addedBy: `user:${ownerUser.id}`,
    addedAt: nowIso,
  });
  await store.createAccessRequest({
    id: 'req_proj_policy',
    kind: 'project',
    status: 'open',
    email: viewerUser.email,
    userId: viewerUser.id,
    projectId: 'proj-summit-open',
    role: 'editor',
    createdAt: nowIso,
    expiresAt: '2027-01-10T00:00:00Z',
  }, nowIso);

  const supProjApprove = await apiJson(support.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 'approve_access_request', targetId: 'req_proj_policy', role: 'viewer', confirm: true, reviewedAudience: true, reason: 'Support manager attempt' },
  });
  assert.equal(supProjApprove.status, 403, 'support-only user cannot approve access requests even when project manager');

  const disallowedRole = await apiJson(owner.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 'approve_access_request', targetId: 'req_proj_policy', role: 'manager', confirm: true, reviewedAudience: true, reason: 'Trying disallowed role' },
  });
  assert.equal(disallowedRole.status, 400, 'projectRoles policy must reject manager role');
});

test('regression 3 & 5: allow:members never grants support access, and mixed identities cannot bypass tenant isolation', async () => {
  const progMgr = await login('prog-mgr@harbour.test');
  const owner = await login('owner@harbour.test');
  const [memberUser] = await store.findUsersByEmail('member@harbour.test');
  const [alexUser] = await store.findUsersByEmail('alex@northwind.example');
  assert.ok(memberUser && alexUser);

  // 3. Generic workspace policy.invites.allow = 'members' MUST NOT grant delegated support access.
  const memberAllowCfg = parseConfig(JSON.stringify({
    instance: { name: 'Open Invites', baseUrl: 'http://localhost', pack: packDir },
    policy: { invites: { allow: 'members' } },
    dev: { enabled: true },
  }));
  const caps = resolveSupportCapabilities(memberUser, [], { policy: memberAllowCfg.policy }, []);
  assert.equal(caps.tier, 'none');
  assert.equal(caps.canUseSupportDesk, false);
  assert.equal(caps.canReissueInvite, false);

  // 5a. Mixing permitted partner userId (Alex in resellers-emea) with unrelated tenant email (secret@globex.example)
  // MUST return scope_restricted and NEVER leak Globex details!
  const mixedTenant = await apiJson<SupportExplanation>(progMgr.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', userId: alexUser.id, email: 'secret@globex.example' },
  });
  assert.equal(mixedTenant.status, 200);
  assert.equal(mixedTenant.data.outcome, 'restricted');
  assert.equal(mixedTenant.data.primaryCause.code, 'scope_restricted');
  assert.doesNotMatch(JSON.stringify(mixedTenant.data), /Globex|globex-secret|globex\.example|Gail/);

  // 5b. Reopening a sealed case ref with mixed identities also enforces independent tenant isolation.
  const mixedRef = mintCaseReference({
    question: 'access',
    userId: alexUser.id,
    email: 'secret@globex.example',
    createdAt: '2026-12-20T00:00:00Z',
  }, SESSION_SECRET);
  const mixedReopen = await apiJson<SupportExplanation>(progMgr.cookie, `/api/v1/support/cases/${encodeURIComponent(mixedRef)}`);
  assert.equal(mixedReopen.status, 200);
  assert.equal(mixedReopen.data.outcome, 'restricted');
  assert.equal(mixedReopen.data.primaryCause.code, 'scope_restricted');

  // 5c. Mixing two different internal accounts returns 400 IDENTITY_CONFLICT.
  const mixedInternal = await apiJson(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', userId: memberUser.id, email: 'viewer@harbour.test' },
  });
  assert.equal(mixedInternal.status, 400);
});

test('regression 6, 7 & 8: reissue blocks live invite mutation, handoff scrubs bare invite tokens/emails/URLs, and cancelled delivery returns 200', async () => {
  const owner = await login('owner@harbour.test');
  const [ownerUser] = await store.findUsersByEmail('owner@harbour.test');
  const [memberUser] = await store.findUsersByEmail('member@harbour.test');
  assert.ok(ownerUser && memberUser);

  // 6. Email has an old revoked invitation AND a newer live pending invitation -> reissue must refuse 409 ACTIVE_INVITATION.
  await store.createInvitation({
    id: 'inv_old_revoked',
    email: 'dual.invite@harbour.test',
    groups: ['design-team'],
    projects: [{ projectId: 'proj-summit-open', role: 'editor' }],
    invitedBy: `user:${ownerUser.id}`,
    createdAt: '2026-11-01T00:00:00Z',
    expiresAt: '2026-11-10T00:00:00Z',
    createdVia: 'console',
  });
  await store.revokeInvitation('inv_old_revoked', '2026-11-05T00:00:00Z');
  await store.createInvitation({
    id: 'inv_live_newer',
    email: 'dual.invite@harbour.test',
    groups: [],
    projects: [],
    invitedBy: `user:${ownerUser.id}`,
    createdAt: '2026-12-19T00:00:00Z',
    expiresAt: '2027-01-19T00:00:00Z',
    createdVia: 'console',
  });

  const expDual = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'access', invitationId: 'inv_old_revoked' },
  });
  assert.equal(expDual.status, 200);
  assert.equal(expDual.data.permittedFix, null, 'must not offer reissue while another live invitation exists');

  const repairDual = await apiJson(owner.cookie, '/api/v1/support/repair', {
    method: 'POST',
    body: { action: 'reissue_invitation', targetId: 'inv_old_revoked', confirm: true, reviewedAudience: true, reason: 'Attempt reissue over live invite' },
  });
  assert.equal(repairDual.status, 409);
  const liveAfter = await store.getInvitation('inv_live_newer');
  assert.deepEqual(liveAfter?.projects ?? [], [], 'existing live invitation must remain unmodified');

  // 7. Handoff rejects non-sup1 references and strips bare invite tokens, emails and signed URLs from nextOwner, reason and tried.
  const bareInviteTok = mintInviteToken({ invitationId: 'inv_live_newer', projectId: 'proj-summit-open', version: 1 }, 'plan-87-link-secret');
  const badRef = await apiJson(owner.cookie, '/api/v1/support/handoff', {
    method: 'POST',
    body: { status: 'handoff', reference: `https://work.test/l/invite/${bareInviteTok}`, reason: 'test' },
  });
  assert.equal(badRef.status, 400);

  const handoff = await apiJson<{ ok: boolean; handoffSummary: string }>(owner.cookie, '/api/v1/support/handoff', {
    method: 'POST',
    body: {
      status: 'handoff',
      nextOwner: `clara@harbour.test with ${bareInviteTok}`,
      reason: `Sent token ${bareInviteTok} and https://s3.example/a.png?token=xyz999 for clara@harbour.test`,
      tried: [`Checked ${bareInviteTok} for member@harbour.test`],
    },
  });
  assert.equal(handoff.status, 200);
  assert.doesNotMatch(handoff.data.handoffSummary, new RegExp(bareInviteTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(handoff.data.handoffSummary, /clara@harbour\.test|member@harbour\.test|xyz999/);
  assert.match(handoff.data.handoffSummary, /\[redacted token\]/);

  const auditEvents = await store.listAudit();
  const handoffAudit = [...auditEvents].reverse().find((e) => e.action === 'support.handoff');
  assert.ok(handoffAudit);
  const auditRaw = JSON.stringify(handoffAudit.payload ?? {});
  assert.doesNotMatch(auditRaw, new RegExp(bareInviteTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(auditRaw, /clara@harbour\.test|member@harbour\.test|xyz999/);

  // 8. Cancelled delivery returns 200 with delivery_cancelled (never HTTP 500).
  await store.putDelivery({
    id: 'dlv_cancelled_1',
    principal: `user:${memberUser.id}`,
    destinationId: 'cdn-prod',
    destinationVersion: 'v1',
    name: 'cancelled.png',
    format: 'png',
    contentType: 'image/png',
    size: 512,
    sha256: 'cancel123',
    requestHash: 'cancel-hash',
    sourceRef: 'blobs/cancel-src',
    state: 'cancelled',
    attempt: 0,
    createdAt: '2026-12-19T12:00:00Z',
    updatedAt: '2026-12-19T12:05:00Z',
  });
  const cancelledExp = await apiJson<SupportExplanation>(owner.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'member@harbour.test', deliveryId: 'dlv_cancelled_1' },
  });
  assert.equal(cancelledExp.status, 200);
  assert.equal(cancelledExp.data.primaryCause.code, 'delivery_cancelled');
});

test('regression 9: console lookup submits selected userId cleanly and clears stale case reference', async () => {
  const owner = await login('owner@harbour.test');
  const [memberUser] = await store.findUsersByEmail('member@harbour.test');
  assert.ok(memberUser);

  const dom = new JSDOM('<!doctype html><html><body><main id="main"></main></body></html>', {
    url: 'https://work.test/admin#/support?question=access&email=viewer@harbour.test',
  });
  const win = dom.window;
  const main = win.document.getElementById('main')!;
  const explainBodies: Array<Record<string, unknown>> = [];

  const api = async (path: string, opts?: { method?: string; body?: unknown }) => {
    if (path === '/api/v1/support/explain' && opts?.body && typeof opts.body === 'object') {
      explainBodies.push(opts.body as Record<string, unknown>);
    }
    const { status, data } = await apiJson(owner.cookie, path, opts);
    if (status >= 400) {
      const errObj = (data as { error?: { message?: string; code?: string } } | null)?.error;
      throw Object.assign(new Error(errObj?.message || 'Error'), { status, code: errObj?.code });
    }
    return data;
  };

  try {
    await renderSupportDeskView(main, new URLSearchParams('question=access&email=viewer@harbour.test'), {
      el: makeEl(win.document),
      api,
      instanceName: 'Harbour Studio',
    });

    // 1. Diagnose viewer@harbour.test first (sets activeCaseRef).
    main.querySelector('.support-form')!.dispatchEvent(new win.Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 40));
    assert.match(String(main.querySelector('.support-masked')?.textContent), /vi•••@harbour\.test/);

    // 2. Search "Mina" in lookup input and select Mina Member from dropdown.
    const refInput = main.querySelector('.support-form input[type="text"]');
    refInput.value = 'Mina';
    refInput.dispatchEvent(new win.Event('input'));
    await new Promise((r) => setTimeout(r, 50));

    const userBtn = main.querySelector(`.support-lookup-btn[data-lookup-kind="user"][data-lookup-id="${memberUser.id}"]`);
    assert.ok(userBtn, 'lookup should display Mina Member');
    userBtn.click();
    await new Promise((r) => setTimeout(r, 50));

    // Must submit userId of Mina WITHOUT any stale sup1_ reference from viewer!
    const lastBody = explainBodies.at(-1)!;
    assert.equal(lastBody.userId, memberUser.id);
    assert.equal(lastBody.reference, undefined, 'stale case reference must be cleared when choosing a new person');
    assert.match(String(main.querySelector('.support-masked')?.textContent), /me•••@harbour\.test/);
  } finally {
    dom.window.close();
  }
});

test('round-2 edge cases: switch-move held address creates replacement invite, delivery-linked render respects programme scope, invitation cannot widen user scope, and UI clears tried/handoff on target switch', async () => {
  const owner = await login('owner@harbour.test');
  const progMgr = await login('prog-mgr@harbour.test');
  const [ownerUser] = await store.findUsersByEmail('owner@harbour.test');
  const [alexUser] = await store.findUsersByEmail('alex@northwind.example');
  const [memberUser] = await store.findUsersByEmail('member@harbour.test');
  assert.ok(ownerUser && alexUser && memberUser);

  const nowIso = '2026-12-20T00:00:00Z';

  // 1. Switch-move to an address already held by an existing user (already-member):
  // MUST create a replacement invitation before revoking the old one!
  await store.createInvitation({
    id: 'inv_switch_held',
    email: 'held.orig@harbour.test',
    groups: ['design-team'],
    projects: [{ projectId: 'proj-summit-open', role: 'viewer' }],
    invitedBy: `user:${ownerUser.id}`,
    createdAt: nowIso,
    expiresAt: '2027-02-15T00:00:00.000Z',
    createdVia: 'console',
  });
  await store.createAccessRequest({
    id: 'req_switch_held',
    kind: 'switch',
    status: 'open',
    email: 'viewer@harbour.test',
    invitationId: 'inv_switch_held',
    createdAt: nowIso,
    expiresAt: '2027-01-15T00:00:00Z',
  }, nowIso);
  const heldMove = await apiJson<{ ok: boolean; repair: { status: string; invitationId: string; oldInvitationRevoked: boolean } }>(
    owner.cookie,
    '/api/v1/support/repair',
    {
      method: 'POST',
      body: { action: 'approve_access_request', targetId: 'req_switch_held', confirm: true, reviewedAudience: true, reason: 'Move invite to held address' },
    },
  );
  assert.equal(heldMove.status, 200);
  assert.equal(heldMove.data.repair.status, 'moved');
  assert.ok(heldMove.data.repair.invitationId.startsWith('inv_'), 'must create replacement invitation for held address');
  assert.equal(heldMove.data.repair.oldInvitationRevoked, true);
  const replacement = await store.getInvitation(heldMove.data.repair.invitationId);
  assert.equal(replacement?.email, 'viewer@harbour.test');
  assert.equal(replacement?.expiresAt, '2027-02-15T00:00:00.000Z');

  // 2. Delivery linked to a render tagged for a partner programme outside prog-mgr's scope (global-si):
  // prog-mgr (manages only resellers-emea) must NOT see the linked global-si render or delivery!
  const alexPrincipal = `user:${alexUser.id}`;
  await store.insertRender({
    id: 'rnd_global_si_only',
    principal: alexPrincipal,
    request: { toolId: 'poster', format: 'png', inputs: {}, priority: 5, maxAttempts: 1 },
    requestHash: 'hash-global-si',
    state: 'succeeded',
    attempt: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    availableAt: nowIso,
    finishedAt: nowIso,
    output: {
      name: 'default',
      ref: 'blobs/global-si-out',
      mime: 'image/png',
      size: 1000,
      sha256: 'gs123',
      cacheKey: 'ck-gs',
      partner: { programme: 'global-si', company: 'northwind-si' },
    },
  });
  await store.putDelivery({
    id: 'dlv_linked_global_si',
    principal: alexPrincipal,
    sourceRenderId: 'rnd_global_si_only',
    destinationId: 'global-si-cdn',
    destinationVersion: 'v1',
    name: 'si-poster.png',
    format: 'png',
    contentType: 'image/png',
    size: 1000,
    sha256: 'gs123',
    requestHash: 'del-gs-1',
    sourceRef: 'blobs/global-si-out',
    state: 'queued',
    attempt: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const linkedExport = await apiJson<SupportExplanation>(progMgr.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: { question: 'export', email: 'alex@northwind.example', deliveryId: 'dlv_linked_global_si' },
  });
  assert.equal(linkedExport.status, 200);
  assert.equal(linkedExport.data.outcome, 'restricted');
  assert.equal(linkedExport.data.primaryCause.code, 'scope_restricted');
  assert.doesNotMatch(JSON.stringify(linkedExport.data), /rnd_global_si_only|global-si-cdn/);

  // 3. Passing a resellers-emea invitation alongside an unrelated internal user cannot widen user scope.
  await store.createInvitation({
    id: 'inv_emea_probe',
    email: 'new.emea@northwind.example',
    groups: ['programme-resellers-emea', 'partner'],
    projects: [],
    invitedBy: `user:${ownerUser.id}`,
    createdAt: nowIso,
    expiresAt: '2027-02-01T00:00:00Z',
    createdVia: 'console',
  });
  const widenAttempt = await apiJson(progMgr.cookie, '/api/v1/support/explain', {
    method: 'POST',
    body: {
      question: 'export',
      userId: memberUser.id,
      invitationId: 'inv_emea_probe',
      renderId: 'rnd_expired_1',
    },
  });
  assert.equal(widenAttempt.status, 400, 'mismatched invitation and user must be rejected rather than widening scope');

  // 4. Console UI clears tried history and handoffResult when switching targets.
  const dom = new JSDOM('<!doctype html><html><body><main id="main"></main></body></html>', {
    url: 'https://work.test/admin#/support?question=access&email=viewer@harbour.test',
  });
  const win = dom.window;
  const main = win.document.getElementById('main')!;
  const handoffPayloads: Array<Record<string, unknown>> = [];
  const api = async (path: string, opts?: { method?: string; body?: unknown }) => {
    if (path === '/api/v1/support/handoff' && opts?.body && typeof opts.body === 'object') {
      handoffPayloads.push(opts.body as Record<string, unknown>);
    }
    const { status, data } = await apiJson(owner.cookie, path, opts);
    if (status >= 400) {
      const errObj = (data as { error?: { message?: string; code?: string } } | null)?.error;
      throw Object.assign(new Error(errObj?.message || 'Error'), { status, code: errObj?.code });
    }
    return data;
  };
  try {
    await renderSupportDeskView(main, new URLSearchParams('question=access&email=viewer@harbour.test'), {
      el: makeEl(win.document),
      api,
      instanceName: 'Harbour Studio',
    });
    // Check viewer and record a handoff.
    main.querySelector('.support-form')!.dispatchEvent(new win.Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 40));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handoffBtn1 = [...main.querySelectorAll('button')].find((b: any) => b.textContent === 'Record handoff');
    handoffBtn1.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(main.querySelector('.support-handoff-summary'), 'first case handoff summary rendered');

    // Switch target via lookup to Mina Member -> prior handoff summary and tried history must be cleared!
    const refInput = main.querySelector('.support-form input[type="text"]');
    refInput.value = 'Mina';
    refInput.dispatchEvent(new win.Event('input'));
    await new Promise((r) => setTimeout(r, 50));
    const userBtn = main.querySelector(`.support-lookup-btn[data-lookup-kind="user"][data-lookup-id="${memberUser.id}"]`);
    assert.ok(userBtn);
    userBtn.click();
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(main.querySelector('.support-handoff-summary'), null, 'prior handoff summary must clear on new target');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handoffBtn2 = [...main.querySelectorAll('button')].find((b: any) => b.textContent === 'Record handoff');
    handoffBtn2.click();
    await new Promise((r) => setTimeout(r, 40));
    const secondHandoff = handoffPayloads.at(-1)!;
    assert.equal((secondHandoff.tried as string[]).length, 1, 'tried list must only include checks from the new target');
  } finally {
    dom.window.close();
  }
});
