// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 91 evidence, isolation, and Codex review regression test suite (B1-B10):
 *   - Default SUSE mode has zero diff when brandedServices is disabled (B4)
 *   - Two similarly named disposable organisations (harbour-arts vs harbour-transit)
 *     proving separate assets, cache keys/ETags, identities, links, audit, and support views
 *   - Inert sandbox headers on public assets and staff submission previews (B1)
 *   - Strict allowlist projection rejecting nested private properties (B3)
 *   - Local anonymous event flyer authoring with nonce CSP, interactive studio,
 *     org-namespaced shared-device exit, RTL translation, and immediate asset revocation (B8, B10)
 *   - Opt-in meetup graphic submission with strict schema, trusted clientIp rate limit,
 *     real format validation, cross-org taskId rejection, header-only status token,
 *     retention byte purge + quota release, and mandatory staff review (B5, B6)
 *   - Unconditional previous-owner credential revocation on transfer (B2)
 *   - Restart persistence on disk + real fresh-store restore & retirement rehearsals (B9)
 *   - Standalone recipient-admin entrance (/api/v1/branded-services/:slug/admin-page) + console plain-object API calls (B7)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
import { parseConfig } from '../server/src/config/instance.ts';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { projectPublicBundle, validateStructuredBytes } from '../server/src/branded-services/pack.ts';
import { BrandedServicesStore } from '../server/src/branded-services/store.ts';
import { BRANDED_SERVICES_DEFAULTS } from '../server/src/branded-services/types.ts';
import { createFictionalPilotPacks } from './fixtures/branded-services-pilot-packs.ts';
import { createActionRegistry, BUILTIN_ACTIONS } from '../console/action-directory.js';
import { registerBrandedServices, renderBrandedServicesView } from '../console/branded-services.js';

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
  packDir?: string;
  rateLimitMaxPerWindow?: number;
  trustedProxyHops?: number;
  now?: () => Date;
}) {
  const ownedPackDir = !opts.packDir;
  const packDir = opts.packDir ?? (await mkdtemp(join(tmpdir(), 'lw-plan91-')));
  const config = parseConfig(JSON.stringify({
    instance: { name: 'Plan 91 Test Instance', baseUrl: 'http://127.0.0.1', pack: packDir },
    rateLimit: { enabled: false, trustedProxyHops: opts.trustedProxyHops ?? 0 },
    dev: {
      enabled: true,
      users: [
        { email: 'owner@suse-example.invalid', groups: ['owner'] },
        { email: 'brand-editor@suse-example.invalid', groups: ['brand-editors'] },
      ],
    },
    brandedServices: {
      enabled: opts.enabled,
      ...(opts.rateLimitMaxPerWindow !== undefined ? { rateLimitMaxPerWindow: opts.rateLimitMaxPerWindow } : {}),
    },
  }));
  const store = createMemoryStore();
  await store.putGrant({
    principal: 'group:brand-editors',
    action: 'brand.edit',
    resource: '*',
    effect: 'allow',
  });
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

  const loginAs = async (email: string) => {
    const res = await httpReq(baseUrl, 'GET', `/api/auth/dev?email=${encodeURIComponent(email)}`);
    assert.equal(res.status, 302);
    const setCookie = res.headers['set-cookie'];
    const cookieList = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
    const cookie = cookieList.find((c) => c.startsWith('lw_session='))?.split(';')[0] ?? '';
    assert.ok(cookie.startsWith('lw_session='));
    return cookie;
  };
  const ownerCookie = await loginAs('owner@suse-example.invalid');
  const brandEditorCookie = await loginAs('brand-editor@suse-example.invalid');

  return {
    baseUrl,
    packDir,
    ownerCookie,
    brandEditorCookie,
    close: async (keepDir = false) => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (ownedPackDir && !keepDir) {
        await rm(packDir, { recursive: true, force: true });
      }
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

const TRUNCATED_SVG_BASE64 = Buffer.from('<svg>', 'utf8').toString('base64');

test('B4: default SUSE mode has zero diff when brandedServices is disabled', async () => {
  const inst = await startTestInstance({ enabled: false });
  try {
    const me = await httpReq(inst.baseUrl, 'GET', '/api/auth/session', {
      headers: { cookie: inst.ownerCookie },
    });
    assert.equal(me.status, 200);
    const meBody = me.json() as {
      capabilities: Record<string, unknown>;
      console: { views: Record<string, boolean> };
    };
    // Property must be omitted completely when disabled.
    assert.equal('brandedServices' in meBody.capabilities, false);
    assert.equal(meBody.console.views['branded-services'], undefined);

    // No branded-service routes are registered at all (normal 404, no BRANDED_SERVICES_DISABLED fingerprint).
    for (const path of [
      '/api/v1/branded-services/harbour-arts/page',
      '/api/v1/branded-services/harbour-arts/admin-page',
      '/api/v1/branded-services/harbour-arts/public',
      '/api/v1/branded-services',
    ]) {
      const res = await httpReq(inst.baseUrl, 'GET', path, {
        headers: { cookie: inst.ownerCookie },
      });
      assert.equal(res.status, 404, `Expected 404 for ${path} while disabled`);
      assert.equal(res.text.includes('BRANDED_SERVICES_DISABLED'), false);
    }

    // Default action registry does NOT include manage-branded-services unless explicitly registered.
    const defaultRegistry = createActionRegistry(BUILTIN_ACTIONS);
    assert.equal(
      defaultRegistry.listPermitted({ session: { console: { views: { ...meBody.console.views, 'branded-services': true }, actions: ['instance.config'] } } })
        .some((a: { id: string }) => a.id === 'manage-branded-services'),
      false,
    );

    // Once registered (opt-in enabled), it is visible only when view is granted.
    registerBrandedServices({ registry: defaultRegistry });
    assert.equal(
      defaultRegistry.listPermitted({ session: { console: { views: meBody.console.views, actions: ['instance.config'] } } })
        .some((a: { id: string }) => a.id === 'manage-branded-services'),
      false,
    );
    assert.equal(
      defaultRegistry.listPermitted({ session: { console: { views: { ...meBody.console.views, 'branded-services': true }, actions: ['instance.config'] } } })
        .some((a: { id: string }) => a.id === 'manage-branded-services'),
      true,
    );
  } finally {
    await inst.close();
  }
});

test('B1 & B3: two similarly named orgs stay isolated, assets carry inert sandbox headers, and nested private fields are rejected/stripped', async () => {
  const inst = await startTestInstance({ enabled: true });
  try {
    const [artsPack, transitPack] = createFictionalPilotPacks();

    // B3: Injecting privateOverlays inside an exampleTask is rejected at provision time.
    const poisonedPack = structuredClone(artsPack);
    (poisonedPack.exampleTasks[0] as unknown as Record<string, unknown>).privateOverlays = [{ secret: 'LEAK' }];
    const poisonedRes = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: poisonedPack,
    });
    assert.equal(poisonedRes.status, 400);

    // B3: Even if called directly on an object with nested extras, projectPublicBundle allowlists every field.
    const projectedPoison = projectPublicBundle(poisonedPack, 1);
    assert.equal(JSON.stringify(projectedPoison).includes('privateOverlays'), false);
    assert.equal(JSON.stringify(projectedPoison).includes('LEAK'), false);

    // B1: Unsafe SVG asset rejected at provision time.
    const unsafeAssetPack = structuredClone(artsPack);
    unsafeAssetPack.assets[0]!.content = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const unsafeProvision = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: unsafeAssetPack,
    });
    assert.equal(unsafeProvision.status, 400);

    // Provision both similarly named orgs cleanly.
    const pArts = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: artsPack,
    });
    assert.equal(pArts.status, 201);
    const artsProvisioned = pArts.json() as { orgSlug: string; recipientAdminToken: string };

    const pTransit = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: transitPack,
    });
    assert.equal(pTransit.status, 201);

    const artsPubRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/public');
    const transitPubRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/public');
    assert.equal(artsPubRes.status, 200);
    assert.equal(transitPubRes.status, 200);
    const artsPub = artsPubRes.json() as Record<string, unknown>;
    const transitPub = transitPubRes.json() as Record<string, unknown>;

    assert.notEqual(artsPub.cacheKey, transitPub.cacheKey);
    assert.notEqual(artsPub.etag, transitPub.etag);
    assert.equal(artsPub.staffEntranceUrl, '/admin#/branded-services?service=harbour-arts');
    assert.equal(artsPub.recipientAdminUrl, '/api/v1/branded-services/harbour-arts/admin-page');
    assert.equal(artsPubRes.text.includes('arts-private-donor-kit'), false);
    assert.equal(artsPubRes.text.includes('Amina Patel'), false);
    assert.equal(transitPubRes.text.includes('transit-private-roadmap'), false);

    // B1: Public SVG asset is served with INERT_BYTE_HEADERS (sandbox CSP, nosniff, no-referrer, attachment).
    const artsOwnAsset = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/assets/arts-mark-svg');
    assert.equal(artsOwnAsset.status, 200);
    assert.ok(String(artsOwnAsset.headers['content-security-policy']).includes('sandbox'));
    assert.equal(artsOwnAsset.headers['x-content-type-options'], 'nosniff');
    assert.equal(artsOwnAsset.headers['referrer-policy'], 'no-referrer');
    assert.ok(String(artsOwnAsset.headers['content-disposition']).startsWith('attachment;'));

    // Cross-org asset and private asset return 404.
    assert.equal((await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/assets/arts-mark-svg')).status, 404);
    assert.equal((await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/assets/arts-private-donor-kit')).status, 404);

    // Cross-org recipient token returns 403 CROSS_ORG_DENIED.
    const crossOverview = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/overview', {
      headers: { 'x-branded-admin-token': artsProvisioned.recipientAdminToken },
    });
    assert.equal(crossOverview.status, 403);
    assert.equal((crossOverview.json().error as { code: string }).code, 'CROSS_ORG_DENIED');
  } finally {
    await inst.close();
  }
});

test('B8 & B10: local flyer landing has nonce CSP, interactive studio, org-namespaced shared-device exit, resolved-locale ETag, and immediate revocation', async () => {
  const inst = await startTestInstance({ enabled: true });
  try {
    const [artsPack] = createFictionalPilotPacks();
    const prov = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: artsPack,
    });
    const { recipientAdminToken } = prov.json() as { recipientAdminToken: string };

    const pageEn = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/page');
    assert.equal(pageEn.status, 200);
    const csp = String(pageEn.headers['content-security-policy']);
    assert.equal(csp.includes("'unsafe-inline'"), false, 'CSP must not allow unsafe-inline');
    assert.ok(csp.includes("script-src 'nonce-"));
    assert.ok(csp.includes("form-action 'self'"));

    // Interactive local flyer studio + org-namespaced shared-device exit (no global clear()).
    assert.ok(pageEn.text.includes('id="bs-local-studio"'));
    assert.ok(pageEn.text.includes('id="bs-download-svg"'));
    assert.ok(pageEn.text.includes("lolly-service:' + cfg.orgSlug + ':'"));
    assert.equal(pageEn.text.includes('sessionStorage.clear()'), false);
    assert.equal(pageEn.text.includes('localStorage.clear()'), false);

    // Resolved locale in ETag: unknown ?lang=zz falls back to same ETag as en.
    const pageUnknownLang = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/page?lang=zz-invalid');
    assert.equal(pageUnknownLang.status, 200);
    assert.equal(pageUnknownLang.headers.etag, pageEn.headers.etag);

    // Offline manifest ETag header matches JSON body etag.
    const offlineRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/offline-manifest');
    assert.equal(offlineRes.status, 200);
    assert.equal(offlineRes.headers.etag, offlineRes.json().etag);

    // Immediate revocation removes asset from public bundle and returns 404.
    const revokeRes = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-arts/admin/assets/arts-mark-svg/revoke', {
      headers: { 'x-branded-admin-token': recipientAdminToken },
      body: { reason: 'Licence expired' },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/assets/arts-mark-svg')).status, 404);
  } finally {
    await inst.close();
  }
});

test('B5 & B6: intake enforces strict schema, real format validation, cross-org taskId rejection, trusted clientIp rate limit, header-only status, inert preview, and retention byte purge', async () => {
  let currentTimeMs = Date.parse('2027-03-01T10:00:00.000Z');
  const inst = await startTestInstance({
    enabled: true,
    rateLimitMaxPerWindow: 6,
    trustedProxyHops: 0,
    now: () => new Date(currentTimeMs),
  });
  try {
    const [, transitPack] = createFictionalPilotPacks();
    transitPack.intake.maxSubmissionsPerOrg = 2;
    transitPack.intake.retentionDays = 7;

    const provTransit = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: transitPack,
    });
    const { recipientAdminToken } = provTransit.json() as { recipientAdminToken: string };

    // B5: Strict schema rejects ANY unknown field (including arbitrary PII).
    const unknownKey = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Extra field test',
        altText: 'Testing strict schema rejection',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
        contactHandle: '@alice',
      },
    });
    assert.equal(unknownKey.status, 400);
    assert.equal((unknownKey.json().error as { code: string }).code, 'MINIMAL_COLLECTION_VIOLATION');

    // B5: Cross-org taskId and local-only taskId are both rejected.
    const crossTask = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'local-event-flyer',
        title: 'Wrong org task',
        altText: 'Cross org taskId should be rejected',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(crossTask.status, 400);
    assert.equal((crossTask.json().error as { code: string }).code, 'INVALID_TASK');

    // B5: Truncated 5-byte `<svg>` rejected.
    const truncated = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Truncated SVG',
        altText: 'Five byte SVG should be rejected',
        format: 'svg',
        contentBase64: TRUNCATED_SVG_BASE64,
      },
    });
    assert.equal(truncated.status, 400);
    assert.equal((truncated.json().error as { code: string }).code, 'INVALID_SVG');

    // Valid submission #1 accepted.
    const sub1Res = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'April Transit Meetup',
        altText: 'Blue route graphic announcing the April Transit Meetup',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(sub1Res.status, 201);
    const sub1 = sub1Res.json() as { submissionId: string; statusToken: string };

    // Query-string status token is rejected (header-only policy).
    const queryTokenRes = await httpReq(
      inst.baseUrl,
      'GET',
      `/api/v1/branded-services/harbour-transit/submissions/status?token=${encodeURIComponent(sub1.statusToken)}`,
    );
    assert.equal(queryTokenRes.status, 400);
    assert.equal((queryTokenRes.json().error as { code: string }).code, 'TOKEN_IN_QUERY_FORBIDDEN');

    // Header-only status token succeeds.
    const headerStatus = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/submissions/status', {
      headers: { 'x-submission-status-token': sub1.statusToken },
    });
    assert.equal(headerStatus.status, 200);
    assert.equal(headerStatus.json().status, 'pending');

    // B1: Staff inert preview carries sandbox CSP + attachment disposition.
    const previewRes = await httpReq(
      inst.baseUrl,
      'GET',
      `/api/v1/branded-services/harbour-transit/admin/submissions/${sub1.submissionId}/preview`,
      { headers: { 'x-branded-admin-token': recipientAdminToken } },
    );
    assert.equal(previewRes.status, 200);
    assert.ok(String(previewRes.headers['content-security-policy']).includes('sandbox'));
    assert.ok(String(previewRes.headers['content-disposition']).startsWith('attachment;'));

    // Reject submission #1 and verify audit records `submission.rejected` (not `rejectd`).
    const rejectRes = await httpReq(
      inst.baseUrl,
      'POST',
      `/api/v1/branded-services/harbour-transit/admin/submissions/${sub1.submissionId}/review`,
      {
        headers: { 'x-branded-admin-token': recipientAdminToken },
        body: { decision: 'reject', note: 'Needs higher contrast' },
      },
    );
    assert.equal(rejectRes.status, 200);
    const auditEntries = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/audit', {
      headers: { 'x-branded-admin-token': recipientAdminToken },
    })).json().entries as Array<{ action: string }>;
    assert.ok(auditEntries.some((e) => e.action === 'submission.rejected'));
    assert.equal(auditEntries.some((e) => e.action === 'submission.rejectd'), false);

    // B5: Spoofing X-Forwarded-For with trustedProxyHops=0 does NOT bypass per-client rate limit!
    for (let i = 0; i < 4; i++) {
      await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
        headers: { 'x-forwarded-for': `198.51.100.${i + 1}` },
        body: {
          taskId: 'submit-meetup-graphic',
          title: `Spoof ${i}`,
          altText: 'Testing untrusted XFF spoof',
          format: 'svg',
          contentBase64: UNSAFE_SVG_BASE64,
        },
      });
    }
    const rateLimited = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      headers: { 'x-forwarded-for': '198.51.100.250' },
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Rate limited despite XFF',
        altText: 'Should be 429 regardless of spoofed XFF',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(rateLimited.status, 429);
    assert.equal((rateLimited.json().error as { code: string }).code, 'RATE_LIMITED');

    // Refused submissions are one audit row for each window, however many arrive.
    const refusedRows = async () => ((await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/audit', {
      headers: { 'x-branded-admin-token': recipientAdminToken },
    })).json().entries as Array<{ action: string }>).filter((e) => e.action === 'submission.rate_limited').length;
    const refuse = async () => assert.equal((await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: { taskId: 'submit-meetup-graphic', title: 'Again', altText: 'Again', format: 'svg', contentBase64: VALID_SVG_BASE64 },
    })).status, 429);
    for (let i = 0; i < 20; i++) await refuse();
    assert.equal(await refusedRows(), 1);

    // B6: Advance clock past 7-day retention -> bytes purged, export has null contentBase64, and quota freed!
    currentTimeMs += 8 * 86_400_000;
    const expStatus = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/submissions/status', {
      headers: { 'x-submission-status-token': sub1.statusToken },
    });
    assert.equal(expStatus.status, 410);
    assert.equal(expStatus.json().status, 'expired');

    const expPreview = await httpReq(
      inst.baseUrl,
      'GET',
      `/api/v1/branded-services/harbour-transit/admin/submissions/${sub1.submissionId}/preview`,
      { headers: { 'x-branded-admin-token': recipientAdminToken } },
    );
    assert.equal(expPreview.status, 410);

    const exportAfterExpiry = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/export', {
      headers: { 'x-branded-admin-token': recipientAdminToken },
    })).json() as { submissions: Array<{ id: string; contentBase64: string | null; sizeBytes: number }> };
    const purgedSub = exportAfterExpiry.submissions.find((s) => s.id === sub1.submissionId);
    assert.ok(purgedSub);
    assert.equal(purgedSub.contentBase64, null);
    assert.equal(purgedSub.sizeBytes, 0);
  } finally {
    await inst.close();
  }
});

test('B2, B7 & B9: restart persistence, unconditional owner revocation, real fresh-store restore rehearsal, standalone recipient admin, and console plain-object mutations', async () => {
  const sharedPackDir = await mkdtemp(join(tmpdir(), 'lw-plan91-persist-'));
  let inst1 = await startTestInstance({ enabled: true, packDir: sharedPackDir });
  let transitToken = '';
  try {
    const [artsPack, transitPack] = createFictionalPilotPacks();
    await httpReq(inst1.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst1.ownerCookie },
      body: artsPack,
    });
    const pTransit = await httpReq(inst1.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst1.ownerCookie },
      body: transitPack,
    });
    transitToken = (pTransit.json() as { recipientAdminToken: string }).recipientAdminToken;

    // Submit a graphic before restart.
    const sub = await httpReq(inst1.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Persisted Meetup Graphic',
        altText: 'Graphic submitted before server restart',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(sub.status, 201);
  } finally {
    await inst1.close(true);
  }

  // B9: Boot a brand-new server instance pointing at the same packDir and verify full state survived!
  const inst2 = await startTestInstance({ enabled: true, packDir: sharedPackDir });
  try {
    // B7: Dedicated recipient-admin HTML entrance loads without any Work session cookie.
    const recipientPage = await httpReq(inst2.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin-page');
    assert.equal(recipientPage.status, 200);
    assert.ok(recipientPage.text.includes('data-recipient-admin-page="true"'));

    // Persisted recipient-owner token works after restart, and persisted pending submission is still there.
    const subsAfterRestart = await httpReq(inst2.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin/submissions', {
      headers: { 'x-branded-admin-token': transitToken },
    });
    assert.equal(subsAfterRestart.status, 200);
    assert.equal((subsAfterRestart.json().submissions as unknown[]).length, 1);

    // B2: Attempt to keep previous owner active (`deactivatePreviousOwner: false`) is rejected!
    const badTransfer = await httpReq(inst2.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/owner-transfer', {
      headers: { 'x-branded-admin-token': transitToken },
      body: { newOwnerId: 'owner-2', newOwnerName: 'New Owner', deactivatePreviousOwner: false },
    });
    assert.equal(badTransfer.status, 400);

    // Valid owner transfer unconditionally revokes previous owner across ALL admin endpoints.
    const transfer = await httpReq(inst2.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/owner-transfer', {
      headers: { 'x-branded-admin-token': transitToken },
      body: { newOwnerId: 'owner-transit-2', newOwnerName: 'Samira Chen' },
    });
    assert.equal(transfer.status, 200);
    const newOwnerToken = (transfer.json() as { newOwnerToken: string }).newOwnerToken;

    for (const [method, path] of [
      ['GET', '/api/v1/branded-services/harbour-transit/admin/overview'],
      ['PATCH', '/api/v1/branded-services/harbour-transit/admin/intake'],
      ['GET', '/api/v1/branded-services/harbour-transit/admin/export'],
      ['POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/restore'],
    ] as const) {
      const revoked = await httpReq(inst2.baseUrl, method, path, {
        headers: { 'x-branded-admin-token': transitToken },
        ...(method !== 'GET' ? { body: { enabled: false } } : {}),
      });
      assert.equal(revoked.status, 401, `Expected 401 on ${method} ${path} for revoked owner`);
    }

    // B9: Real fresh-store restore rehearsal + retirement rehearsal warning when pending submissions exist.
    const restoreRes = await httpReq(inst2.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/restore', {
      headers: { 'x-branded-admin-token': newOwnerToken },
      body: {},
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json().verified, true);
    assert.equal(restoreRes.json().allAssetsReadable, true);

    const retireDry = await httpReq(inst2.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/retirement', {
      headers: { 'x-branded-admin-token': newOwnerToken },
      body: { execute: false },
    });
    assert.equal(retireDry.status, 200);
    const checklist = retireDry.json().checklist as Array<{ step: string; status: string }>;
    assert.equal(checklist.find((c) => c.step === 'pending-submissions-accounted')?.status, 'warn');

    // B7: Verify console/branded-services.js passes plain objects (not double-encoded JSON strings) to api().
    const seenBodies: unknown[] = [];
    const fakeEl = (tag: string, attrs: Record<string, unknown> = {}, ...children: unknown[]) => {
      const node: Record<string, unknown> = {
        tag,
        attrs,
        children,
        value: String(attrs.value ?? ''),
        textContent: '',
        append(...items: unknown[]) { (this.children as unknown[]).push(...items); },
        replaceChildren(...items: unknown[]) { this.children = items; },
        addEventListener() {},
        click() { if (typeof attrs.onclick === 'function') return attrs.onclick(); },
      };
      return node;
    };
    const mockApi = async (path: string, opts: { method?: string; body?: unknown } = {}) => {
      if (opts.body !== undefined) seenBodies.push(opts.body);
      if (path === '/api/v1/branded-services') return { organisations: [{ orgSlug: 'harbour-transit', organisationName: 'Harbour Transit' }] };
      if (path.endsWith('/overview')) {
        return (await httpReq(inst2.baseUrl, 'GET', path, { headers: { 'x-branded-admin-token': newOwnerToken } })).json();
      }
      if (path.endsWith('/submissions')) return { submissions: [] };
      if (path.endsWith('/support')) {
        return (await httpReq(inst2.baseUrl, 'GET', path, { headers: { 'x-branded-admin-token': newOwnerToken } })).json();
      }
      return { verified: true, allAssetsReadable: true, liveStateModified: false, restoredRevision: 1 };
    };
    const host = fakeEl('main');
    await renderBrandedServicesView(host, new URLSearchParams('service=harbour-transit'), { el: fakeEl, api: mockApi });
    // Find the "Rehearse restore" button in the rendered tree and click it to confirm plain object body.
    const findButton = (node: unknown, label: string): Record<string, unknown> | null => {
      if (!node || typeof node !== 'object') return null;
      const rec = node as Record<string, unknown>;
      const kids = Array.isArray(rec.children) ? rec.children : [];
      if (rec.tag === 'button' && kids.includes(label)) return rec;
      for (const k of kids) {
        const found = findButton(k, label);
        if (found) return found;
      }
      return null;
    };
    const restoreBtn = findButton(host, 'Rehearse restore');
    assert.ok(restoreBtn);
    await (restoreBtn.click as () => Promise<void>)();
    assert.equal(seenBodies.length, 1);
    assert.equal(typeof seenBodies[0], 'object', 'api() body must be a plain object, never double-stringified');
  } finally {
    await inst2.close(false);
    await rm(sharedPackDir, { recursive: true, force: true });
  }
});

test('Round 2 regressions: strict types/formats, brand.edit-only restriction, idle/retired disk purge, full /admin UI, real restore rev/count, and JSDOM shared-device reset', async () => {
  let nowMs = Date.parse('2027-04-01T10:00:00.000Z');
  const sharedPackDir = await mkdtemp(join(tmpdir(), 'lw-plan91-r2-'));
  const inst = await startTestInstance({
    enabled: true,
    packDir: sharedPackDir,
    rateLimitMaxPerWindow: 20,
    now: () => new Date(nowMs),
  });
  let transitToken = '';
  try {
    const [artsPack, transitPack] = createFictionalPilotPacks();
    transitPack.intake.retentionDays = 5;
    await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: artsPack,
    });
    const pTransit = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: transitPack,
    });
    transitToken = (pTransit.json() as { recipientAdminToken: string }).recipientAdminToken;

    // 1. Strict submission field types & format-aware byte validation (object title, array taskId, malformed SVG/PDF/WebP).
    const objTitle = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: { taskId: 'submit-meetup-graphic', title: { bad: true }, altText: 'Valid alt text', format: 'svg', contentBase64: VALID_SVG_BASE64 },
    });
    assert.equal(objTitle.status, 400);
    assert.equal((objTitle.json().error as { code: string }).code, 'INVALID_INPUT');

    const arrTask = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: { taskId: ['submit-meetup-graphic'], title: 'Valid title', altText: 'Valid alt text', format: 'svg', contentBase64: VALID_SVG_BASE64 },
    });
    assert.equal(arrTask.status, 400);
    assert.equal((arrTask.json().error as { code: string }).code, 'INVALID_INPUT');

    const malformedSvg = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Malformed SVG',
        altText: 'Unclosed rect inside svg',
        format: 'svg',
        contentBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>', 'utf8').toString('base64'),
      },
    });
    assert.equal(malformedSvg.status, 400);
    assert.equal((malformedSvg.json().error as { code: string }).code, 'INVALID_SVG');

    const malformedPdf = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Malformed PDF',
        altText: 'Truncated PDF without obj body',
        format: 'pdf',
        contentBase64: Buffer.from('%PDF-1.7\nnot-a-real-body\n%%EOF', 'latin1').toString('base64'),
      },
    });
    assert.equal(malformedPdf.status, 400);
    assert.equal((malformedPdf.json().error as { code: string }).code, 'INVALID_PDF');

    const bogusWebp = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Bogus WebP',
        altText: 'WebP with invalid FourCC and size',
        format: 'webp',
        contentBase64: Buffer.from('RIFF0000WEBPXXXX00000000', 'ascii').toString('base64'),
      },
    });
    assert.equal(bogusWebp.status, 400);
    assert.equal((bogusWebp.json().error as { code: string }).code, 'INVALID_WEBP');

    // 2. brand.edit-only Work member can update branding, but gets 403 on export, audit, submissions, transfer, and retire.
    const brandPatchOk = await httpReq(inst.baseUrl, 'PATCH', '/api/v1/branded-services/harbour-transit/admin/branding', {
      headers: { cookie: inst.brandEditorCookie },
      body: { tagline: 'Updated tagline by delegated brand editor' },
    });
    assert.equal(brandPatchOk.status, 200);

    for (const [method, path] of [
      ['GET', '/api/v1/branded-services/harbour-transit/admin/export'],
      ['GET', '/api/v1/branded-services/harbour-transit/admin/audit'],
      ['GET', '/api/v1/branded-services/harbour-transit/admin/submissions'],
      ['POST', '/api/v1/branded-services/harbour-transit/admin/owner-transfer'],
      ['POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/retirement'],
    ] as const) {
      const denied = await httpReq(inst.baseUrl, method, path, {
        headers: { cookie: inst.brandEditorCookie },
        ...(method === 'POST' ? { body: {} } : {}),
      });
      assert.equal(denied.status, 403, `brand.edit-only member must get 403 on ${method} ${path}`);
    }

    // 4. Standalone /api/v1/branded-services/:slug/admin-page renders branding, intake, moderation, and ownership transfer controls.
    const adminHtml = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin-page');
    assert.equal(adminHtml.status, 200);
    assert.ok(adminHtml.text.includes('id="ra-branding-form"'));
    assert.ok(adminHtml.text.includes('id="ra-intake-pause"'));
    assert.ok(adminHtml.text.includes('id="ra-submissions-list"'));
    assert.ok(adminHtml.text.includes('id="ra-transfer-form"'));

    // 5. Submit 1 graphic at revision 2 (after branding update above), then verify real scratch-store restore & retirement isolation.
    const subRes = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Revision 2 Graphic',
        altText: 'Graphic verifying real scratch restore count and revision',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(subRes.status, 201);

    const restoreRes = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/restore', {
      headers: { 'x-branded-admin-token': transitToken },
      body: {},
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json().verified, true);
    assert.equal(restoreRes.json().restoredRevision, 2);
    assert.equal(restoreRes.json().restoredSubmissionCount, 1);

    const retireDry = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/retirement', {
      headers: { 'x-branded-admin-token': transitToken },
      body: { execute: false },
    });
    assert.equal(retireDry.status, 200);
    assert.equal(retireDry.json().siblingsUnaffected, true);
    const isoStep = (retireDry.json().checklist as Array<{ step: string; status: string; detail: string }>)
      .find((c) => c.step === 'isolated-teardown');
    assert.equal(isoStep?.status, 'pass');
    assert.ok(isoStep?.detail.includes('Verified 1 sibling organisation(s) unchanged'));

    // 6. Execute /api/v1/branded-services/harbour-transit/page script in JSDOM and verify full DOM/form/preview/receipt/status reset + cross-org storage survival.
    const landingRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/page');
    assert.equal(landingRes.status, 200);
    const dom = new JSDOM(landingRes.text, { runScripts: 'dangerously', url: 'http://127.0.0.1/api/v1/branded-services/harbour-transit/page' });
    const win = dom.window;
    win.sessionStorage.setItem('lolly-service:harbour-transit:draft-title', 'Transit Draft');
    win.sessionStorage.setItem('lolly-service:harbour-arts:draft-title', 'Arts Draft Must Survive');
    win.localStorage.setItem('lolly-service:harbour-transit:pref', '1');
    win.localStorage.setItem('lolly-service:harbour-arts:pref', 'keep');
    (win.document.getElementById('bs-status-token') as { value: string }).value = 'bsstat_secret';
    win.document.getElementById('bs-sub-result')!.textContent = 'Submitted token bsstat_secret';
    win.document.getElementById('bs-status-output')!.textContent = 'PENDING: Waiting';
    assert.ok(win.document.getElementById('bs-flyer-preview')!.children.length > 0);

    (win.document.getElementById('bs-shared-exit') as { click: () => void }).click();

    assert.equal(win.sessionStorage.getItem('lolly-service:harbour-transit:draft-title'), null);
    assert.equal(win.localStorage.getItem('lolly-service:harbour-transit:pref'), null);
    assert.equal(win.sessionStorage.getItem('lolly-service:harbour-arts:draft-title'), 'Arts Draft Must Survive');
    assert.equal(win.localStorage.getItem('lolly-service:harbour-arts:pref'), 'keep');
    assert.equal((win.document.getElementById('bs-status-token') as { value: string }).value, '');
    assert.equal(win.document.getElementById('bs-sub-result')!.textContent, '');
    assert.equal(win.document.getElementById('bs-status-output')!.textContent, '');
    assert.equal(win.document.getElementById('bs-flyer-preview')!.children.length, 0);

    // 3. Retire harbour-transit while submission is still pending, then advance time past retention and restart -> verify expired bytes purged on disk!
    const retireExec = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/retirement', {
      headers: { 'x-branded-admin-token': transitToken },
      body: { execute: true },
    });
    assert.equal(retireExec.status, 200);
  } finally {
    await inst.close(true);
  }

  // Advance clock past 5-day retention and start fresh server -> loadFromDisk + sweepAllExpired purges retired partition bytes on disk!
  nowMs += 6 * 86_400_000;
  const instAfter = await startTestInstance({
    enabled: true,
    packDir: sharedPackDir,
    now: () => new Date(nowMs),
  });
  try {
    const persistedJson = JSON.parse(
      await readFile(join(sharedPackDir, '.branded-services', 'harbour-transit.json'), 'utf8'),
    ) as { retired: boolean; submissions: Array<{ status: string; contentBase64: string | null; sizeBytes: number }> };
    assert.equal(persistedJson.retired, true);
    assert.equal(persistedJson.submissions.length, 1);
    assert.equal(persistedJson.submissions[0]?.status, 'expired');
    assert.equal(persistedJson.submissions[0]?.contentBase64, null);
    assert.equal(persistedJson.submissions[0]?.sizeBytes, 0);
  } finally {
    await instAfter.close(false);
    await rm(sharedPackDir, { recursive: true, force: true });
  }
});

test('Round 3 regressions: strict PNG/WebP/PDF/SVG validation, automatic sibling-triggered expiry sweep, authenticated preview button, zero live-sibling audit mutation, and in-flight exit abort', async () => {
  let nowMs = Date.parse('2027-05-01T10:00:00.000Z');
  const sharedPackDir = await mkdtemp(join(tmpdir(), 'lw-plan91-r3-'));
  const inst = await startTestInstance({
    enabled: true,
    packDir: sharedPackDir,
    rateLimitMaxPerWindow: 25,
    now: () => new Date(nowMs),
  });
  try {
    const [artsPack, transitPack] = createFictionalPilotPacks();
    transitPack.intake.retentionDays = 3;
    const pArts = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: artsPack,
    });
    const artsToken = (pArts.json() as { recipientAdminToken: string }).recipientAdminToken;
    const pTransit = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/organisations', {
      headers: { cookie: inst.ownerCookie },
      body: transitPack,
    });
    const transitToken = (pTransit.json() as { recipientAdminToken: string }).recipientAdminToken;

    // 1a. PNG missing IDAT chunk rejected.
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdrNoIdat = Buffer.concat([
      pngSig,
      Buffer.from([0x00, 0x00, 0x00, 0x0d]),
      Buffer.from('IHDR', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 8, 2, 0, 0, 0]),
      Buffer.from([0x90, 0x77, 0x53, 0xde]),
      Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
    ]);
    const pngReject = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'PNG without IDAT',
        altText: 'PNG missing IDAT chunk',
        format: 'png',
        contentBase64: ihdrNoIdat.toString('base64'),
      },
    });
    assert.equal(pngReject.status, 400);
    assert.equal((pngReject.json().error as { code: string }).code, 'INVALID_PNG');

    // 1b. WebP with valid RIFF size but bogus VP8 sync bytes rejected.
    const badVp8Payload = Buffer.alloc(12, 0x00);
    const badWebp = Buffer.alloc(20 + badVp8Payload.length);
    badWebp.write('RIFF', 0, 'ascii');
    badWebp.writeUInt32LE(badWebp.length - 8, 4);
    badWebp.write('WEBP', 8, 'ascii');
    badWebp.write('VP8 ', 12, 'ascii');
    badWebp.writeUInt32LE(badVp8Payload.length, 16);
    badVp8Payload.copy(badWebp, 20);
    const webpReject = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Bogus VP8 WebP',
        altText: 'WebP missing VP8 keyframe sync bytes',
        format: 'webp',
        contentBase64: badWebp.toString('base64'),
      },
    });
    assert.equal(webpReject.status, 400);
    assert.equal((webpReject.json().error as { code: string }).code, 'INVALID_WEBP');

    // 1c. PDF missing xref/startxref rejected.
    const pdfNoXref = Buffer.from(
      '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n                                        \n%%EOF',
      'latin1',
    );
    const pdfReject = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'PDF without xref',
        altText: 'PDF missing xref and startxref',
        format: 'pdf',
        contentBase64: pdfNoXref.toString('base64'),
      },
    });
    assert.equal(pdfReject.status, 400);
    assert.equal((pdfReject.json().error as { code: string }).code, 'INVALID_PDF');

    // 1d. SVG with malformed unquoted attribute rejected.
    const badSvgAttr = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Bad SVG attr',
        altText: 'SVG with unquoted attribute value',
        format: 'svg',
        contentBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width=100></svg>', 'utf8').toString('base64'),
      },
    });
    assert.equal(badSvgAttr.status, 400);
    assert.equal((badSvgAttr.json().error as { code: string }).code, 'INVALID_SVG');

    // 3. /api/v1/branded-services/:slug/admin-page uses authenticated fetch button for preview (no unauthenticated <a href=".../preview">).
    const adminPage = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/admin-page');
    assert.equal(adminPage.status, 200);
    assert.ok(adminPage.text.includes('data-preview-submission'));
    assert.ok(adminPage.text.includes("headers: { 'x-branded-admin-token': token.trim() }"));
    assert.equal(adminPage.text.includes("prev.href = cfg.base + '/submissions/'"), false);

    // 4. Rehearsing retirement on harbour-transit writes ZERO audit events to live sibling harbour-arts!
    const artsAuditBefore = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/admin/audit', {
      headers: { 'x-branded-admin-token': artsToken },
    })).json().entries as unknown[];

    const retireDry = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/admin/rehearse/retirement', {
      headers: { 'x-branded-admin-token': transitToken },
      body: { execute: false },
    });
    assert.equal(retireDry.status, 200);
    assert.equal(retireDry.json().siblingsUnaffected, true);

    const artsAuditAfter = (await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/admin/audit', {
      headers: { 'x-branded-admin-token': artsToken },
    })).json().entries as unknown[];
    assert.deepEqual(artsAuditAfter, artsAuditBefore);

    // 5. JSDOM: delayed status fetch resolving AFTER clicking #bs-shared-exit must NOT repopulate #bs-status-output!
    const landingRes = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-transit/page');
    assert.equal(landingRes.status, 200);
    const dom = new JSDOM(landingRes.text, { runScripts: 'dangerously', url: 'http://127.0.0.1/api/v1/branded-services/harbour-transit/page' });
    const win = dom.window;
    const deferred: { resolve: ((v: unknown) => void) | null } = { resolve: null };
    (win as unknown as { fetch: unknown }).fetch = () =>
      new Promise((resolve) => {
        deferred.resolve = resolve;
      });
    (win.document.getElementById('bs-status-token') as { value: string }).value = 'bsstat_delayed';
    (win.document.getElementById('bs-check-status') as { click: () => void }).click();
    assert.ok(deferred.resolve, 'expected delayed fetch to be in-flight');
    // User clicks shared-device exit while request is still in-flight!
    (win.document.getElementById('bs-shared-exit') as { click: () => void }).click();
    // Now resolve the stale response and flush microtasks.
    deferred.resolve({
      status: 200,
      json: async () => ({ status: 'pending', accessibleStatusText: 'STALE LEAK MUST NOT APPEAR' }),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(win.document.getElementById('bs-status-output')!.textContent, '');

    // 2. Submit a graphic on harbour-transit, advance time past 3-day retention, and hit ONLY sibling harbour-arts public route -> idle harbour-transit bytes automatically purged on disk!
    const sub = await httpReq(inst.baseUrl, 'POST', '/api/v1/branded-services/harbour-transit/submissions', {
      body: {
        taskId: 'submit-meetup-graphic',
        title: 'Idle Expiry Graphic',
        altText: 'Graphic that should auto-purge via sibling traffic',
        format: 'svg',
        contentBase64: VALID_SVG_BASE64,
      },
    });
    assert.equal(sub.status, 201);

    nowMs += 4 * 86_400_000;
    const siblingHit = await httpReq(inst.baseUrl, 'GET', '/api/v1/branded-services/harbour-arts/public');
    assert.equal(siblingHit.status, 200);

    const diskTransit = JSON.parse(
      await readFile(join(sharedPackDir, '.branded-services', 'harbour-transit.json'), 'utf8'),
    ) as { submissions: Array<{ status: string; contentBase64: string | null; sizeBytes: number }> };
    assert.equal(diskTransit.submissions.length, 1);
    assert.equal(diskTransit.submissions[0]?.status, 'expired');
    assert.equal(diskTransit.submissions[0]?.contentBase64, null);
    assert.equal(diskTransit.submissions[0]?.sizeBytes, 0);
  } finally {
    await inst.close(false);
    await rm(sharedPackDir, { recursive: true, force: true });
  }
});

test('Round 4 regressions: duplicate SVG attr, duplicate PNG IHDR, unpadded odd WebP chunk, out-of-bounds PDF startxref, and restored-partition nextExpiryMs auto-sweep', async () => {
  // 1a. Duplicate SVG attribute rejected.
  const dupSvg = validateStructuredBytes(
    'svg',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" width="20"></svg>', 'utf8'),
  );
  assert.equal(dupSvg.ok, false);

  // 1b. Duplicate PNG IHDR rejected.
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrChunk = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDR', 'ascii'),
    Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 8, 2, 0, 0, 0]),
    Buffer.from([0x90, 0x77, 0x53, 0xde]),
  ]);
  const iendChunk = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  const dupIhdrPng = Buffer.concat([pngSig, ihdrChunk, ihdrChunk, iendChunk]);
  assert.equal(validateStructuredBytes('png', dupIhdrPng).ok, false);

  // 1c. Odd-length WebP chunk missing RIFF even-byte pad rejected.
  const oddVp8lPayload = Buffer.from([0x2f, 0x01, 0x02, 0x03, 0x04]); // 5 bytes (odd)
  const unpaddedWebp = Buffer.alloc(20 + oddVp8lPayload.length); // missing trailing 1-byte pad
  unpaddedWebp.write('RIFF', 0, 'ascii');
  unpaddedWebp.writeUInt32LE(unpaddedWebp.length - 8, 4);
  unpaddedWebp.write('WEBP', 8, 'ascii');
  unpaddedWebp.write('VP8L', 12, 'ascii');
  unpaddedWebp.writeUInt32LE(oddVp8lPayload.length, 16);
  oddVp8lPayload.copy(unpaddedWebp, 20);
  assert.equal(validateStructuredBytes('webp', unpaddedWebp).ok, false);

  // 1d. PDF with out-of-bounds startxref offset rejected.
  const oobPdf = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nxref\n0 1\nstartxref\n999999\n%%EOF\n',
    'latin1',
  );
  assert.equal(validateStructuredBytes('pdf', oobPdf).ok, false);

  // 2. Restored partition recomputes nextExpiryMs so sibling traffic automatically sweeps restored expired bytes!
  let nowMs = Date.parse('2027-06-01T10:00:00.000Z');
  const cfg = { ...BRANDED_SERVICES_DEFAULTS, enabled: true };
  const srcStore = new BrandedServicesStore(cfg, () => new Date(nowMs), null);
  const [artsPack, transitPack] = createFictionalPilotPacks();
  transitPack.intake.retentionDays = 2;
  srcStore.provisionOrganisation(artsPack, 'test');
  srcStore.provisionOrganisation(transitPack, 'test');
  srcStore.submitPublicContribution(
    'harbour-transit',
    {
      taskId: 'submit-meetup-graphic',
      title: 'Restored Expiry Test',
      altText: 'Submission restored into fresh store then expired',
      format: 'svg',
      contentBase64: VALID_SVG_BASE64,
    },
    '127.0.0.1',
  );
  const exportedTransit = srcStore.exportOrganisationData('harbour-transit', 'test');
  const exportedArts = srcStore.exportOrganisationData('harbour-arts', 'test');

  const restoredStore = new BrandedServicesStore(cfg, () => new Date(nowMs), null);
  restoredStore.restoreFromExport(exportedArts, 'restore');
  restoredStore.restoreFromExport(exportedTransit, 'restore');

  // Advance past 2-day retention and hit ONLY sibling harbour-arts -> harbour-transit is auto-swept!
  nowMs += 3 * 86_400_000;
  restoredStore.getPublicBundle('harbour-arts');
  const postExport = restoredStore.exportOrganisationData('harbour-transit', 'test');
  assert.equal(postExport.submissions[0]?.status, 'expired');
  assert.equal(postExport.submissions[0]?.contentBase64, null);
  assert.equal(postExport.submissions[0]?.sizeBytes, 0);
});

test('a public submission full of spaces or unfinished objects is checked in one pass', () => {
  const took = (format: 'svg' | 'pdf', bytes: Buffer): [number, { ok: boolean; code?: string }] => {
    const from = performance.now();
    const out = validateStructuredBytes(format, bytes);
    return [performance.now() - from, out];
  };
  for (const count of [20_000, 1_000_000]) {
    const [svgMs] = took('svg', Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(${' '.repeat(count)}"/></svg>`));
    assert.ok(svgMs < 400, `${count} spaces took ${Math.round(svgMs)} ms`);
  }
  for (const count of [20_000, 200_000]) {
    const [pdfMs, pdf] = took('pdf', Buffer.from('%PDF-1.7\n' + '1 0 obj '.repeat(count)));
    assert.equal(pdf.ok, false);
    assert.ok(pdfMs < 400, `${count} objects took ${Math.round(pdfMs)} ms`);
  }
  const fill = (value: string) => validateStructuredBytes('svg', Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><rect fill="${value}"/></svg>`));
  for (const value of ['url(https://x.example/a)', "url ( ' https://x.example/a')", 'url( //x.example/a)', "url('javascript:x')"]) {
    assert.deepEqual([fill(value).ok, (fill(value) as { code?: string }).code], [false, 'UNSAFE_CONTENT'], value);
  }
  assert.equal(fill('url( #wash )').ok, true);
});
