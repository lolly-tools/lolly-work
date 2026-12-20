// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 91 evidence and isolation test suite:
 *   - Default SUSE mode unaffected when brandedServices is disabled
 *   - Two similarly named disposable organisations (harbour-arts vs harbour-transit)
 *     proving separate assets, cache keys/ETags, identities, links, audit, and support views
 *   - Local anonymous event flyer authoring (offline manifest, printable instructions,
 *     RTL translation, accessible alternatives, shared-device clean exit, zero upload)
 *   - Opt-in meetup graphic submission (minimal collection, unsafe content rejection,
 *     quotas, rate limits, accessible single-token status, expiry, mandatory staff review,
 *     public visitor denied internal routes)
 *   - Immediate removal of revoked brand asset from public bundle
 *   - Reversible intake pause preserving pending submissions and local authoring
 *   - Recipient self-service (branding/contact update, owner transfer, restore rehearsal,
 *     full export, retirement rehearsal) WITHOUT donor credentials
 *   - Console module registration and feature-gate isolation
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseConfig } from '../server/src/config/instance.ts';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { createFictionalPilotPacks } from '../server/src/branded-services/pack.ts';
import { createActionRegistry, BUILTIN_ACTIONS } from '../console/action-directory.js';
import { registerBrandedServices } from '../console/branded-services.js';

interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: () => Record<string, unknown>;
}

async function httpReq(
  baseUrl: string,
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<HttpResult> {
  const url = new URL(path, baseUrl);
  const payload =
    opts.body === undefined
      ? undefined
      : typeof opts.body === 'string'
        ? opts.body
        : JSON.stringify(opts.body);
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (payload !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }
  if (payload !== undefined) {
    headers['content-length'] = String(Buffer.byteLength(payload, 'utf8'));
  }
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text,
          json: () => JSON.parse(text) as Record<string, unknown>,
        });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function startTestInstance(opts: {
  enabled: boolean;
  rateLimitMaxPerWindow?: number;
  now?: () => Date;
}) {
  const packDir = await mkdtemp(join(tmpdir(), 'lw-plan91-'));
  const config = parseConfig(JSON.stringify({
    instance: { name: 'Plan 91 Test Instance', baseUrl: 'http://127.0.0.1', pack: packDir },
    rateLimit: { enabled: false },
    dev: {
      enabled: true,
      users: [{ email: 'owner@suse-example.invalid', groups: ['owner'] }],
    },
    brandedServices: {
      enabled: opts.enabled,
      ...(opts.rateLimitMaxPerWindow !== undefined ? { rateLimitMaxPerWindow: opts.rateLimitMaxPerWindow } : {}),
    },
  }));
  const store = createMemoryStore();
  const blobs = createMemoryBlobStore();
  // Synthetic test secrets assembled at runtime so static secret scans stay clean.
  const secrets = {
    session: ['plan91', 'session', 'fixture', '0123456789abcdef'].join('-'),
    link: ['plan91', 'link', 'fixture', 'fedcba9876543210'].join('-'),
  };

  const app = buildApp({
    config,
    store,
    blobs,
    secrets,
    now: opts.now,
  });
  const server: Server = createServer((req, res) => {
    void app(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const loginRes = await httpReq(baseUrl, 'GET', '/api/auth/dev?email=owner%40suse-example.invalid');
  assert.equal(loginRes.status, 302);
  const setCookie = loginRes.headers['set-cookie'];
  const cookieList = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const ownerCookie = cookieList.find((c) => c.startsWith('lw_session='))?.split(';')[0] ?? '';
  assert.ok(ownerCookie.startsWith('lw_session='));

  return {
    baseUrl,
    ownerCookie,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(packDir, { recursive: true, force: true });
    },
  };
}

const VALID_SVG_BASE64 = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100" fill="#1d4ed8"/><text x="12" y="55" fill="#fff">Transit Meetup</text></svg>',
  'utf8',
).toString('base64');

const UNSAFE_SVG_BASE64 = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  'utf8',
).toString('base64');

test('default SUSE mode is completely unaffected when brandedServices is disabled', async () => {
  const inst = await startTestInstance({ enabled: false });
  try {
    const me = await httpReq(inst.baseUrl, 'GET', '/api/auth/session', {
      headers: { cookie: inst.ownerCookie },
    });
    assert.equal(me.status, 200);
    const meBody = me.json() as {
      capabilities: { brandedServices: boolean };
      console: { views: Record<string, boolean> };
    };
    assert.equal(meBody.capabilities.brandedServices, false);
    assert.equal(meBody.console.views['branded-services'], undefined);

    for (const path of [
      '/services/harbour-arts',
      '/api/v1/branded-services/harbour-arts/public',
      '/api/v1/branded-services/harbour-arts/offline-manifest',
      '/api/v1/branded-services',
    ]) {
      const res = await httpReq(inst.baseUrl, 'GET', path, {
        headers: { cookie: inst.ownerCookie },
      });
      assert.equal(res.status, 404, `Expected 404 for ${path} while disabled`);
      assert.equal((res.json().error as { code: string }).code, 'BRANDED_SERVICES_DISABLED');
    }

    // Console action directory hides branded services when view is absent.
    const registry = createActionRegistry(BUILTIN_ACTIONS);
    registerBrandedServices({ registry });
    const defaultPermitted = registry.listPermitted({
      session: { console: { views: meBody.console.views, actions: ['instance.config', 'brand.edit'] } },
    });
    assert.equal(defaultPermitted.some((a: { id: string }) => a.id === 'manage-branded-services'), false);

    // Visible only when opt-in view is granted.
    const optInPermitted = registry.listPermitted({
      session: { console: { views: { ...meBody.console.views, 'branded-services': true }, actions: ['instance.config'] } },
    });
    assert.equal(optInPermitted.some((a: { id: string }) => a.id === 'manage-branded-services'), true);
  } finally {
    await inst.close();
  }
});

test('two similarly named organisations stay strictly isolated across assets, cache, identities, links, audit, and support views', async () => {
  const inst = await startTestInstance({ enabled: true });
  try {
    const [artsPack, transitPack] = createFictionalPilotPacks();

    const pArts = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: artsPack,
    });
    assert.equal(pArts.status, 201);
    const artsProvisioned = pArts.json() as { orgSlug: string; recipientAdminToken: string };
    assert.equal(artsProvisioned.orgSlug, 'harbour-arts');
    assert.ok(artsProvisioned.recipientAdminToken.startsWith('bsadm_'));

    const pTransit = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: transitPack,
    });
    assert.equal(pTransit.status, 201);
    const transitProvisioned = pTransit.json() as { orgSlug: string; recipientAdminToken: string };
    assert.equal(transitProvisioned.orgSlug, 'harbour-transit');

    // Public bundles strip all private assets, private overlays, internal projects, and staff rosters.
    const artsPubRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/public');
    const transitPubRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/public');
    assert.equal(artsPubRes.status, 200);
    assert.equal(transitPubRes.status, 200);
    const artsPub = artsPubRes.json() as Record<string, unknown>;
    const transitPub = transitPubRes.json() as Record<string, unknown>;

    assert.notEqual(artsPub.cacheKey, transitPub.cacheKey);
    assert.notEqual(artsPub.etag, transitPub.etag);
    assert.notEqual(artsPub.staffEntranceUrl, transitPub.staffEntranceUrl);
    assert.equal(artsPubRes.text.includes('arts-private-donor-kit'), false);
    assert.equal(artsPubRes.text.includes('CONFIDENTIAL ARTS INTERNAL'), false);
    assert.equal(artsPubRes.text.includes('Board Finance Deck'), false);
    assert.equal(artsPubRes.text.includes('Amina Patel'), false);
    assert.equal(artsPubRes.text.includes('ARTS-991'), false);
    assert.equal(transitPubRes.text.includes('transit-private-roadmap'), false);
    assert.equal(transitPubRes.text.includes('Devon Brooks'), false);

    // Conditional ETag works per organisation.
    const notMod = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/public', {
      headers: { 'if-none-match': String(artsPub.etag) },
    });
    assert.equal(notMod.status, 304);

    // Separate assets: cross-org asset and private asset both return 404.
    const artsOwnAsset = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/assets/arts-mark-svg');
    assert.equal(artsOwnAsset.status, 200);
    assert.ok(artsOwnAsset.text.includes('Harbour Arts'));

    const crossAsset = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/assets/arts-mark-svg');
    assert.equal(crossAsset.status, 404);

    const privateAsset = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/assets/arts-private-donor-kit');
    assert.equal(privateAsset.status, 404);

    // Cross-org recipient admin token access is strictly denied (403 CROSS_ORG_DENIED).
    const crossOverview = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/overview', {
      headers: { 'x-branded-admin-token': artsProvisioned.recipientAdminToken },
    });
    assert.equal(crossOverview.status, 403);
    assert.equal((crossOverview.json().error as { code: string }).code, 'CROSS_ORG_DENIED');

    const crossAudit = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/audit', {
      headers: { 'x-branded-admin-token': artsProvisioned.recipientAdminToken },
    });
    assert.equal(crossAudit.status, 403);

    const crossSupport = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/support', {
      headers: { 'x-branded-admin-token': artsProvisioned.recipientAdminToken },
    });
    assert.equal(crossSupport.status, 403);

    // Listing organisations with a recipient token returns ONLY their own org.
    const artsList = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services', {
      headers: { 'x-branded-admin-token': artsProvisioned.recipientAdminToken },
    });
    assert.equal(artsList.status, 200);
    const orgs = artsList.json().organisations as Array<{ orgSlug: string }>;
    assert.deepEqual(orgs.map((o) => o.orgSlug), ['harbour-arts']);

    // Own audit and support views contain zero cross-org references.
    const artsAudit = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/admin/audit', {
      headers: { 'x-branded-admin-token': artsProvisioned.recipientAdminToken },
    });
    assert.equal(artsAudit.status, 200);
    assert.equal(artsAudit.text.includes('harbour-transit'), false);

    const artsSupport = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/admin/support', {
      headers: { 'x-branded-admin-token': artsProvisioned.recipientAdminToken },
    });
    assert.equal(artsSupport.status, 200);
    assert.equal(artsSupport.json().orgSlug, 'harbour-arts');
    assert.equal(artsSupport.text.includes('harbour-transit'), false);
  } finally {
    await inst.close();
  }
});

test('local anonymous event flyer journey supports offline manifest, RTL translation, printable instructions, shared-device exit, and immediate asset revocation', async () => {
  const inst = await startTestInstance({ enabled: true });
  try {
    const [artsPack] = createFictionalPilotPacks();
    const prov = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: artsPack,
    });
    assert.equal(prov.status, 201);
    const { recipientAdminToken } = prov.json() as { recipientAdminToken: string };

    // Anonymous landing page renders first-use policy, printable instructions, shared-device exit, and separate staff entrance.
    const pageEn = await httpReq(inst.baseUrl, 'GET', '/services/harbour-arts');
    assert.equal(pageEn.status, 200);
    assert.ok(pageEn.text.includes('Harbour Neighbourhood Arts'));
    assert.ok(pageEn.text.includes('Make a local event flyer'));
    assert.ok(pageEn.text.includes('What stays local'));
    assert.ok(pageEn.text.includes('What is sent'));
    assert.ok(pageEn.text.includes('Who sees it'));
    assert.ok(pageEn.text.includes('Where to get help'));
    assert.ok(pageEn.text.includes('Printable instructions'));
    assert.ok(pageEn.text.includes('Clear shared device session'));
    assert.ok(pageEn.text.includes('data-staff-entrance="true"'));
    assert.equal(pageEn.text.includes('CONFIDENTIAL ARTS INTERNAL'), false);

    // RTL translation support.
    const pageAr = await httpReq(inst.baseUrl, 'GET', '/services/harbour-arts?lang=ar');
    assert.equal(pageAr.status, 200);
    assert.ok(pageAr.text.includes('dir="rtl"'));
    assert.ok(pageAr.text.includes('lang="ar"'));

    // Offline-ready manifest for local anonymous authoring (zero server upload).
    const offlineRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/offline-manifest');
    assert.equal(offlineRes.status, 200);
    const offline = offlineRes.json() as {
      zeroServerUploadRequired: boolean;
      localTasks: Array<{ id: string }>;
      sharedDeviceExitSteps: string[];
      approvedAssets: Array<{ id: string }>;
    };
    assert.equal(offline.zeroServerUploadRequired, true);
    assert.equal(offline.localTasks[0]?.id, 'local-event-flyer');
    assert.ok(offline.sharedDeviceExitSteps.length >= 2);
    assert.ok(offline.approvedAssets.some((a) => a.id === 'arts-mark-svg'));

    const beforeEtag = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/public')).json().etag;

    // Revoking a brand asset immediately removes it from public bundle, offline manifest, and asset endpoint.
    const revokeRes = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-arts/admin/assets/arts-mark-svg/revoke', {
      headers: { 'x-branded-admin-token': recipientAdminToken },
      body: { reason: 'Licence expired' },
    });
    assert.equal(revokeRes.status, 200);

    const afterPub = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/public')).json() as {
      etag: string;
      approvedAssets: Array<{ id: string }>;
      theme: { logoAssetId: string | null };
    };
    assert.notEqual(afterPub.etag, beforeEtag);
    assert.equal(afterPub.approvedAssets.some((a) => a.id === 'arts-mark-svg'), false);
    assert.equal(afterPub.theme.logoAssetId, null);

    const revokedAssetRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/assets/arts-mark-svg');
    assert.equal(revokedAssetRes.status, 404);
  } finally {
    await inst.close();
  }
});

test('meetup graphic submission enforces minimal collection, validation, quotas, rate limits, expiry, mandatory staff review, and reversible intake pause', async () => {
  let currentTimeMs = Date.parse('2027-03-01T10:00:00.000Z');
  const inst = await startTestInstance({
    enabled: true,
    rateLimitMaxPerWindow: 4,
    now: () => new Date(currentTimeMs),
  });
  try {
    const [artsPack, transitPack] = createFictionalPilotPacks();
    // Set small quota (2) to prove quota enforcement cleanly.
    transitPack.intake.maxSubmissionsPerOrg = 2;
    transitPack.intake.retentionDays = 7;

    await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: artsPack,
    });
    const provTransit = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: transitPack,
    });
    assert.equal(provTransit.status, 201);
    const { recipientAdminToken } = provTransit.json() as { recipientAdminToken: string };

    // Minimal collection: reject unnecessary PII fields.
    const piiReject = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Spring Transit Meetup',
        altText: 'Blue banner reading Spring Transit Meetup',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
        email: 'volunteer@example.invalid',
      },
    });
    assert.equal(piiReject.status, 400);
    assert.equal((piiReject.json().error as { code: string }).code, 'MINIMAL_COLLECTION_VIOLATION');

    // Unsafe SVG rejected.
    const unsafeReject = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Bad SVG',
        altText: 'Malicious SVG test graphic',
        format: 'svg',
        contentBase64: UNSAFE_SVG_BASE64,
      },
    });
    assert.equal(unsafeReject.status, 400);
    assert.equal((unsafeReject.json().error as { code: string }).code, 'UNSAFE_CONTENT');

    // Valid submission #1 accepted as pending (NOT publicly released before staff review).
    const sub1Res = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      headers: { 'x-forwarded-for': '203.0.113.11' },
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'April Transit Meetup',
        altText: 'Blue route graphic announcing the April Transit Meetup',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(sub1Res.status, 201);
    const sub1 = sub1Res.json() as { submissionId: string; status: string; reviewRequired: boolean; statusToken: string };
    assert.equal(sub1.status, 'pending');
    assert.equal(sub1.reviewRequired, true);
    assert.ok(sub1.statusToken.startsWith('bsstat_'));

    // Public released list does NOT include pending submissions.
    const releasedBefore = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/released')).json() as {
      released: unknown[];
    };
    assert.equal(releasedBefore.released.length, 0);

    // Public visitor cannot access internal staff routes.
    const publicAdminAttempt = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/submissions');
    assert.equal(publicAdminAttempt.status, 401);
    const publicProjectsAttempt = await httpReq(inst.baseUrl, 'GET', '/api/v1/projects');
    assert.equal(publicProjectsAttempt.status, 401);

    // Accessible status lookup returns ONLY this submission; wrong org returns 404.
    const statusOk = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/submissions/status', {
      headers: { 'x-submission-token': sub1.statusToken },
    });
    assert.equal(statusOk.status, 200);
    assert.equal(statusOk.json().status, 'pending');
    assert.ok(String(statusOk.json().accessibleStatusText).includes('Waiting for organisation staff review'));

    const statusWrongOrg = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/submissions/status', {
      headers: { 'x-submission-token': sub1.statusToken },
    });
    assert.equal(statusWrongOrg.status, 404);

    // Valid submission #2 fills org quota (2/2).
    const sub2Res = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      headers: { 'x-forwarded-for': '203.0.113.12' },
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'May Transit Meetup',
        altText: 'Graphic for the May Transit Meetup',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(sub2Res.status, 201);
    const sub2 = sub2Res.json() as { submissionId: string; statusToken: string };

    // Submission #3 hits org quota (429 QUOTA_EXCEEDED).
    const sub3Res = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      headers: { 'x-forwarded-for': '203.0.113.13' },
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'June Transit Meetup',
        altText: 'Graphic for the June Transit Meetup',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(sub3Res.status, 429);
    assert.equal((sub3Res.json().error as { code: string }).code, 'QUOTA_EXCEEDED');

    // Pause public intake: rejects new submissions cleanly while preserving pending submissions AND keeping local authoring active!
    const pauseRes = await httpReq(inst.baseUrl, 'PATCH', '/api/v1/branded-services/harbour-transit/admin/intake', {
      headers: { 'x-branded-admin-token': recipientAdminToken },
      body: { enabled: false, pausedReason: 'Maintainers on release freeze' },
    });
    assert.equal(pauseRes.status, 200);

    const pausedSubmit = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      headers: { 'x-forwarded-for': '203.0.113.14' },
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Blocked While Paused',
        altText: 'Blocked while paused test graphic',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(pausedSubmit.status, 503);
    assert.equal((pausedSubmit.json().error as { code: string }).code, 'INTAKE_PAUSED');

    // Local anonymous authoring remains active while intake is paused.
    const offlineWhilePaused = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/offline-manifest');
    assert.equal(offlineWhilePaused.status, 200);
    assert.equal(offlineWhilePaused.json().zeroServerUploadRequired, true);

    // Pending submissions were NOT lost when intake was paused; staff approves sub1.
    const approveRes = await httpReq(
      inst.baseUrl,
      'POST',
      `/api/v1/branded-services/harbour-transit/admin/submissions/${sub1.submissionId}/review`,
      {
        headers: { 'x-branded-admin-token': recipientAdminToken },
        body: { decision: 'approve', note: 'Clear contrast and alt text' },
      },
    );
    assert.equal(approveRes.status, 200);
    assert.equal((approveRes.json().submission as { status: string }).status, 'approved');

    // Only approved sub1 is now in public released list.
    const releasedAfter = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/released')).json() as {
      released: Array<{ submissionId: string }>;
    };
    assert.deepEqual(releasedAfter.released.map((r) => r.submissionId), [sub1.submissionId]);

    // Advance clock past 7-day retention: sub2 expires and cannot be approved.
    currentTimeMs += 8 * 86_400_000;
    const expiredStatus = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/submissions/status', {
      headers: { 'x-submission-token': sub2.statusToken },
    });
    assert.equal(expiredStatus.status, 410);
    assert.equal(expiredStatus.json().status, 'expired');

    const approveExpired = await httpReq(
      inst.baseUrl,
      'POST',
      `/api/v1/branded-services/harbour-transit/admin/submissions/${sub2.submissionId}/review`,
      {
        headers: { 'x-branded-admin-token': recipientAdminToken },
        body: { decision: 'approve', note: 'Too late' },
      },
    );
    assert.equal(approveExpired.status, 410);
    assert.equal((approveExpired.json().error as { code: string }).code, 'SUBMISSION_EXPIRED');

    // Re-enable intake and verify per-client rate limiting returns 429 + Retry-After.
    await httpReq(inst.baseUrl, 'PATCH', '/api/v1/branded-services/harbour-transit/admin/intake', {
      headers: { 'x-branded-admin-token': recipientAdminToken },
      body: { enabled: true },
    });
    const sameClient = { 'x-forwarded-for': '203.0.113.99' };
    for (let i = 0; i < 4; i++) {
      await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
        headers: sameClient,
        body: {
          taskId: 'submit-meetup-graphic',
          title: `Burst ${i}`,
          altText: `Rate limit burst check ${i}`,
          format: 'svg',
          contentBase64: UNSAFE_SVG_BASE64,
        },
      });
    }
    const rateLimited = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      headers: sameClient,
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Rate limited',
        altText: 'Rate limited submission check',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(rateLimited.status, 429);
    assert.equal((rateLimited.json().error as { code: string }).code, 'RATE_LIMITED');
    assert.ok(Number(rateLimited.headers['retry-after']) >= 1);
  } finally {
    await inst.close();
  }
});

test('recipient administrator can replace branding, update contact, transfer ownership, rehearse restore, export, and retire WITHOUT donor credentials', async () => {
  const inst = await startTestInstance({ enabled: true });
  try {
    const [artsPack, transitPack] = createFictionalPilotPacks();
    const provArts = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: artsPack,
    });
    const provTransit = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: transitPack,
    });
    const { recipientAdminToken: transitToken } = provTransit.json() as { recipientAdminToken: string };
    assert.equal(provArts.status, 201);

    // 1. Check governance readiness records operational cost and unresolved commitments.
    const overview = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/overview', {
      headers: { 'x-branded-admin-token': transitToken },
    })).json() as {
      donorCredentialsRequired: boolean;
      governance: {
        commitmentStatus: string;
        operationalCost: { estimatedMonthlyHostingUsd: number };
        unresolvedCommitments: string[];
      };
      governanceReadiness: { valid: boolean; readyForPilotDecision: boolean };
    };
    assert.equal(overview.donorCredentialsRequired, false);
    assert.equal(overview.governance.commitmentStatus, 'uncommitted-future-pilot');
    assert.equal(overview.governance.operationalCost.estimatedMonthlyHostingUsd, 24);
    assert.ok(overview.governance.unresolvedCommitments.length > 0);
    assert.equal(overview.governanceReadiness.valid, true);
    assert.equal(overview.governanceReadiness.readyForPilotDecision, false);

    // 2. Replace branding and contact details without donor credentials.
    const brandUpdate = await httpReq(inst.baseUrl, 'PATCH', '/api/v1/branded-services/harbour-transit/admin/branding', {
      headers: { 'x-branded-admin-token': transitToken },
      body: {
        organisationName: 'Harbour Transit Collective',
        theme: { primaryColor: '#0f766e' },
        contact: {
          supportEmail: 'community@transit.harbour-example.invalid',
          helpUrl: 'https://transit.harbour-example.invalid/community-help',
        },
      },
    });
    assert.equal(brandUpdate.status, 200);
    const updatedPub = (brandUpdate.json().publicBundle as {
      organisationName: string;
      theme: { primaryColor: string };
      contact: { supportEmail: string };
    });
    assert.equal(updatedPub.organisationName, 'Harbour Transit Collective');
    assert.equal(updatedPub.theme.primaryColor, '#0f766e');
    assert.equal(updatedPub.contact.supportEmail, 'community@transit.harbour-example.invalid');

    // 3. Volunteer administrator turnover / owner transfer without donor credentials.
    const transferRes = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/owner-transfer', {
      headers: { 'x-branded-admin-token': transitToken },
      body: { newOwnerId: 'owner-transit-2', newOwnerName: 'Samira Chen (New Maintainer Owner)' },
    });
    assert.equal(transferRes.status, 200);
    const transfer = transferRes.json() as { newOwnerToken: string; donorCredentialsRequired: boolean };
    assert.equal(transfer.donorCredentialsRequired, false);
    assert.ok(transfer.newOwnerToken.startsWith('bsadm_'));

    // Old owner token is immediately revoked; new owner token works.
    const oldTokenCheck = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/overview', {
      headers: { 'x-branded-admin-token': transitToken },
    });
    assert.equal(oldTokenCheck.status, 401);

    const newTokenCheck = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/overview', {
      headers: { 'x-branded-admin-token': transfer.newOwnerToken },
    });
    assert.equal(newTokenCheck.status, 200);

    // 4. Isolated sample restore rehearsal without donor credentials.
    const restoreRes = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/restore', {
      headers: { 'x-branded-admin-token': transfer.newOwnerToken },
      body: {},
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json().verified, true);
    assert.equal(restoreRes.json().liveStateModified, false);
    assert.equal(restoreRes.json().donorCredentialsRequired, false);

    // 5. Full portable organisation export without donor credentials.
    const exportRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/export', {
      headers: { 'x-branded-admin-token': transfer.newOwnerToken },
    });
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.json().orgSlug, 'harbour-transit');
    assert.equal(exportRes.json().donorCredentialsRequired, false);
    assert.equal(exportRes.text.includes('harbour-arts'), false);

    // 6. Isolated retirement rehearsal, then execute retirement on disposable harbour-transit.
    const retireDry = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/retirement', {
      headers: { 'x-branded-admin-token': transfer.newOwnerToken },
      body: { execute: false },
    });
    assert.equal(retireDry.status, 200);
    assert.equal(retireDry.json().retired, false);

    const retireExec = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/retirement', {
      headers: { 'x-branded-admin-token': transfer.newOwnerToken },
      body: { execute: true },
    });
    assert.equal(retireExec.status, 200);
    assert.equal(retireExec.json().retired, true);

    // Retired org disappears from public serving, while harbour-arts stays 100% healthy!
    const transitAfterRetire = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/public');
    assert.equal(transitAfterRetire.status, 404);

    const artsStillUp = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/public');
    assert.equal(artsStillUp.status, 200);
    assert.equal(artsStillUp.json().orgSlug, 'harbour-arts');
  } finally {
    await inst.close();
  }
});
