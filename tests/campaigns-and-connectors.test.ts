// SPDX-License-Identifier: MPL-2.0
/**
 * End-to-end verification of CampaignV1 editions, dependency invalidation,
 * coordinate slice approvals, structured and pixel edition diffs, ReleasePacketV1
 * sidecars, scheduled deliverNotBefore dispatch, RFC-5545 calendar feeds, Wave 1
 * live data sources (.xlsx, Google Sheets, Airtable), Wave 2 Optimizely CMP
 * brief ingestion and staged delivery, Git PR/MR delivery (GitHub + GitLab),
 * and HMAC-SHA256 inbound webhook triggers.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../server/src/api/app.ts';
import { deriveAuditMacKey, verifyChain } from '../server/src/audit/chain.ts';
import { resolveBindingWithSnapshot } from '../server/src/automation/bindings.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createAirtableDataSource } from '../server/src/data-sources/airtable.ts';
import { createGoogleSheetsDataSource } from '../server/src/data-sources/google-sheets.ts';
import { createOptimizelyCmpDeliveryProvider } from '../server/src/delivery/optimizely-cmp.ts';
import { createHttpsDeliveryProvider } from '../server/src/delivery/https.ts';
import { createWebdavDeliveryProvider } from '../server/src/delivery/webdav.ts';
import { startDeliveryScheduler } from '../server/src/delivery/scheduler.ts';
import type { DeliveryProgress } from '../server/src/delivery/types.ts';
import { sha256Hex } from '../server/src/lib/crypto.ts';
import { buildSigner } from '../server/src/render/c2pa-signer.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';

const engineSpec: string = '@lolly/engine';

let packDir: string;
let server: Server;
let base: string;
let currentClock = new Date('2026-12-06T10:00:00.000Z');

let signedGreenPng: Uint8Array;
let signedBluePng: Uint8Array;
let signedHalfOrangePng: Uint8Array;
let writeXlsxFn: (sheet: { name?: string; rows: Array<Array<string | number | boolean | null>> }) => Uint8Array;

const auditMacKey = deriveAuditMacKey('test-session-secret-32-chars-minimum');
const store = createMemoryStore({
  grants: [
    { principal: 'group:slice-reviewers', action: 'approval.act', resource: '*', effect: 'allow' },
  ],
});
store.setAuditMacKey?.(auditMacKey);
const blobs = createMemoryBlobStore();

const s3Objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
const cmpStagedPuts = new Map<string, { bytes: Uint8Array; contentType: string }>();
const cmpCreatedAssets: Array<Record<string, unknown>> = [];
const cmpTaskAttachments: Array<{ taskId: string; body: Record<string, unknown> }> = [];
const githubBlobs = new Map<string, Uint8Array>();
const githubTrees: Array<Record<string, unknown>> = [];
const githubCommits: Array<Record<string, unknown>> = [];
const githubRefs = new Map<string, string>();
const githubPulls: Array<Record<string, unknown>> = [];
let githubForceNextPr422 = false;
const gitlabCommits: Array<Record<string, unknown>> = [];
const gitlabMergeRequests: Array<Record<string, unknown>> = [];
let gitlabForceNextMr409 = false;
let cmpUploadCounter = 0;

let sheetsRowsState: string[][] = [
  ['locale', 'channel', 'headline'],
  ['de-DE', 'social', 'Sheets Hallo'],
  ['fr-FR', 'social', 'Sheets Bonjour'],
];

before(async () => {
  const eng = (await import(engineSpec)) as {
    generateCaRoot: (o: object) => Promise<{ certDer: Uint8Array; pkcs8Der: Uint8Array }>;
    issueLeafCert: (o: object) => Promise<Uint8Array>;
    derToPem: (der: Uint8Array, label: string) => string;
    embedC2pa: (b: Uint8Array, f: string, o: object) => Promise<Uint8Array>;
    writeXlsx: (sheet: { name?: string; rows: Array<Array<string | number | boolean | null>> }) => Uint8Array;
  };
  writeXlsxFn = eng.writeXlsx;

  const root = await eng.generateCaRoot({ commonName: 'Campaign Root', organization: 'Lolly Campaign Test', days: 3650 });
  const pair = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as {
    publicKey: Parameters<typeof webcrypto.subtle.exportKey>[1];
    privateKey: Parameters<typeof webcrypto.subtle.exportKey>[1];
  };
  const spkiDer = new Uint8Array(await webcrypto.subtle.exportKey('spki', pair.publicKey));
  const keyDer = new Uint8Array(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey));
  const leaf = await eng.issueLeafCert({
    caCertDer: root.certDer,
    caPrivateKey: root.pkcs8Der,
    spkiDer,
    email: 'campaign@test.invalid',
    organization: 'Lolly Campaign Test',
    days: 365,
  });
  const signer = await buildSigner(
    eng.derToPem(leaf, 'CERTIFICATE') + eng.derToPem(root.certDer, 'CERTIFICATE'),
    eng.derToPem(keyDer, 'PRIVATE KEY'),
    'Lolly Campaign Test',
  );
  const { Resvg } = await import('@resvg/resvg-js');
  const greenRaw = new Uint8Array(
    new Resvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#30ba78"/></svg>')
      .render()
      .asPng(),
  );
  const blueRaw = new Uint8Array(
    new Resvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#2453ff"/></svg>')
      .render()
      .asPng(),
  );
  const halfOrangeRaw = new Uint8Array(
    new Resvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="8" fill="#ff5500"/><rect y="8" width="16" height="8" fill="#30ba78"/></svg>')
      .render()
      .asPng(),
  );
  signedGreenPng = await eng.embedC2pa(greenRaw, 'png', { signer, title: 'green-v1', claimGenerator: 'Lolly Campaign Test' });
  signedBluePng = await eng.embedC2pa(blueRaw, 'png', { signer, title: 'blue-v1', claimGenerator: 'Lolly Campaign Test' });
  signedHalfOrangePng = await eng.embedC2pa(halfOrangeRaw, 'png', { signer, title: 'half-orange-v2', claimGenerator: 'Lolly Campaign Test' });

  packDir = await mkdtemp(join(tmpdir(), 'lw-campaigns-connectors-'));
  await mkdir(join(packDir, 'catalog', 'tools'), { recursive: true });
  await mkdir(join(packDir, 'catalog', 'assets'), { recursive: true });
  await mkdir(join(packDir, 'tools', 'card'), { recursive: true });
  await writeFile(join(packDir, 'catalog', 'assets', 'index.json'), JSON.stringify({ version: 1, assets: [] }));
  await writeFile(join(packDir, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [{ id: 'card' }] }));
  await writeFile(
    join(packDir, 'tools', 'card', 'tool.json'),
    JSON.stringify({
      id: 'card',
      name: 'Campaign Card',
      version: '1.0.0',
      engineVersion: '^1.0.0',
      status: 'official',
      render: { width: 16, height: 16, formats: ['svg', 'png'] },
      inputs: [
        { id: 'headline', label: 'Headline', type: 'text', default: 'Default Headline' },
        { id: 'subcopy', label: 'Subcopy', type: 'text', default: '' },
      ],
    }),
  );
  await writeFile(
    join(packDir, 'tools', 'card', 'template.html'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#30ba78"/></svg>',
  );

  await store.putChain({
    id: 'slice-review',
    name: 'Locale Slice Review',
    onReject: 'return-to-submitter',
    steps: [{ name: 'Regional Lead', approvers: { groups: ['slice-reviewers'] }, rule: 'any' }],
  });

  const config = parseConfig(
    JSON.stringify({
      instance: { name: 'Campaigns and Connectors', baseUrl: 'http://localhost', pack: packDir },
      policy: { defaultAccessMode: 'open' },
      rateLimit: { enabled: false },
      dev: {
        enabled: true,
        users: [
          { email: 'admin@test', groups: ['owner', 'admin', 'marketing'] },
          { email: 'maker@test', groups: ['admin', 'marketing'] },
          { email: 'viewer@test', groups: ['marketing'] },
          { email: 'reviewer@test', groups: ['slice-reviewers'] },
          { email: 'lead@test', groups: ['admin', 'slice-reviewers'] },
        ],
      },
      dataSources: [
        {
          id: 'launch-sheet',
          kind: 'google-sheets',
          label: 'Launch Sheet',
          credentialRef: 'SHEETS_TOKEN',
          enabled: true,
          groups: ['marketing'],
          options: {
            spreadsheetId: 'sheet_12345',
            baseUrl: 'https://sheets.googleapis.com',
            writeback: { sheet: 'Campaign', statusColumn: 'D', urlColumn: 'E', sha256Column: 'F' },
          },
        },
        {
          id: 'launch-base',
          kind: 'airtable',
          label: 'Launch Airtable',
          credentialRef: 'AIRTABLE_PAT',
          enabled: true,
          groups: ['marketing'],
          options: {
            baseId: 'appLaunchBase01',
            baseUrl: 'https://api.airtable.com',
            writeback: { statusField: 'RenderStatus', urlField: 'AssetUrl', sha256Field: 'OutputSha256' },
          },
        },
      ],
      delivery: {
        maxBytes: 4 * 1024 * 1024,
        destinations: [
          {
            id: 'archive',
            kind: 's3',
            label: 'S3 Archive',
            credentialRef: 'S3_ARCHIVE_KEY',
            enabled: true,
            groups: ['marketing'],
            formats: ['png', 'svg'],
            options: { bucket: 'campaign-bucket', endpoint: 'https://objects.invalid', region: 'eu-central-1', prefix: 'releases' },
          },
          {
            id: 'cmp-dest',
            kind: 'optimizely-cmp',
            label: 'Optimizely CMP Task',
            credentialRef: 'CMP_TOKEN',
            enabled: true,
            groups: ['marketing'],
            formats: ['png'],
            options: {
              baseUrl: 'https://api.cmp.optimizely.com',
              uploadOrigins: ['https://upload.welcomecdn.com'],
              taskId: 'tsk_42',
              folderId: 'fld_07',
              labels: ['q4-launch'],
            },
          },
          {
            id: 'github-pr',
            kind: 'git-pr',
            label: 'GitHub Brand Repo PR',
            credentialRef: 'GITHUB_TOKEN',
            enabled: true,
            groups: ['marketing'],
            formats: ['png'],
            options: {
              forge: 'github',
              repository: 'acme/brand-site',
              baseBranch: 'main',
              pathPrefix: 'public/campaigns',
              branchPrefix: 'lolly/releases',
            },
          },
          {
            id: 'gitlab-mr',
            kind: 'git-pr',
            label: 'GitLab Web MR',
            credentialRef: 'GITLAB_TOKEN',
            enabled: true,
            groups: ['marketing'],
            formats: ['png'],
            options: {
              forge: 'gitlab',
              repository: 'acme/marketing-web',
              baseBranch: 'main',
              pathPrefix: 'assets/campaigns',
              branchPrefix: 'lolly/releases',
            },
          },
        ],
      },
    }),
  );

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr = String(input);
    const parsed = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();

    // S3 archive mock
    if (parsed.hostname === 'objects.invalid' || parsed.hostname.endsWith('.objects.invalid')) {
      if (method === 'PUT') {
        const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
        const headers = new Headers(init?.headers);
        s3Objects.set(urlStr, { bytes, contentType: headers.get('content-type') ?? '' });
        return new Response(null, { status: 200 });
      }
      if (method === 'HEAD') {
        const found = s3Objects.get(urlStr);
        return found
          ? new Response(null, { status: 200, headers: { 'content-length': String(found.bytes.byteLength) } })
          : new Response(null, { status: 404 });
      }
    }

    // Google Sheets mock
    if (parsed.hostname === 'sheets.googleapis.com') {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth !== 'Bearer sheets-secret-token') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      if (method === 'GET' && parsed.pathname.includes('/spreadsheets/sheet_12345/values/')) {
        return new Response(JSON.stringify({ range: 'Campaign!A1:C10', values: sheetsRowsState }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }

    // Airtable mock (2-page pagination)
    if (parsed.hostname === 'api.airtable.com') {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth !== 'Bearer pat-airtable-secret') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      if (method === 'GET' && parsed.pathname === '/v0/appLaunchBase01/Cells') {
        const offset = parsed.searchParams.get('offset');
        if (!offset) {
          return new Response(
            JSON.stringify({
              records: [{ id: 'recDe01', fields: { locale: 'de-DE', channel: 'social', headline: 'Airtable Hallo' } }],
              offset: 'itr_page_2',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (offset === 'itr_page_2') {
          return new Response(
            JSON.stringify({
              records: [{ id: 'recFr02', fields: { locale: 'fr-FR', channel: 'social', headline: 'Airtable Salut' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }
    }

    // Optimizely CMP mock (brief reader + staged delivery)
    if (parsed.hostname === 'api.cmp.optimizely.com') {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth !== 'Bearer cmp-bearer-secret') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      if (method === 'GET' && parsed.pathname === '/v3/campaigns/cmp_99') {
        return new Response(
          JSON.stringify({
            id: 'cmp_99',
            title: 'Winter Launch 2026',
            start_date: '2026-12-12T08:00:00.000Z',
            due_date: '2026-12-15T18:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET' && parsed.pathname === '/v3/tasks/tsk_42') {
        return new Response(
          JSON.stringify({
            id: 'tsk_42',
            title: 'Hero Social Graphics',
            due_date: '2026-12-14T12:00:00.000Z',
            publish_at: '2026-12-16T09:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET' && parsed.pathname === '/v3/tasks/tsk_42/brief') {
        return new Response(
          JSON.stringify({
            fields: [
              { api_name: 'headline', value: 'CMP Brief Headline' },
              { api_name: 'subcopy', value: 'Approved in CMP' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET' && parsed.pathname === '/v3/upload-url') {
        const idx = ++cmpUploadCounter;
        return new Response(
          JSON.stringify({
            upload_url: `https://upload.welcomecdn.com/stage/upload-${idx}`,
            key: `cmp-key-${idx}`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'POST' && parsed.pathname === '/v3/assets') {
        const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        const assetId = `cmp_asset_${cmpCreatedAssets.length + 1}`;
        cmpCreatedAssets.push({ id: assetId, ...body });
        return new Response(
          JSON.stringify({ id: assetId, url: `https://app.cmp.optimizely.com/assets/${assetId}` }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'POST' && parsed.pathname === '/v3/tasks/tsk_42/assets') {
        const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        cmpTaskAttachments.push({ taskId: 'tsk_42', body });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }

    if (parsed.hostname === 'upload.welcomecdn.com' && method === 'PUT') {
      const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
      const contentType = new Headers(init?.headers).get('content-type') ?? '';
      cmpStagedPuts.set(urlStr, { bytes, contentType });
      return new Response(null, { status: 200 });
    }

    // GitHub Git Data + Pulls API mock
    if (parsed.hostname === 'api.github.com') {
      const prefix = '/repos/acme/brand-site';
      if (method === 'GET' && parsed.pathname === `${prefix}/git/ref/heads/main`) {
        return new Response(JSON.stringify({ object: { sha: 'base_commit_sha_1' } }), { status: 200 });
      }
      if (method === 'GET' && parsed.pathname.startsWith(`${prefix}/git/ref/heads/`)) {
        const refName = decodeURIComponent(parsed.pathname.slice(`${prefix}/git/ref/heads/`.length));
        const sha = githubRefs.get(refName);
        if (!sha) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
        return new Response(JSON.stringify({ object: { sha } }), { status: 200 });
      }
      if (method === 'GET' && parsed.pathname === `${prefix}/git/commits/base_commit_sha_1`) {
        return new Response(JSON.stringify({ tree: { sha: 'base_tree_sha_1' } }), { status: 200 });
      }
      if (method === 'POST' && parsed.pathname === `${prefix}/git/blobs`) {
        const body = JSON.parse(await new Response(init?.body).text()) as { content: string };
        const bytes = new Uint8Array(Buffer.from(body.content, 'base64'));
        const sha = `blob_${sha256Hex(bytes).slice(0, 16)}`;
        githubBlobs.set(sha, bytes);
        return new Response(JSON.stringify({ sha }), { status: 201 });
      }
      if (method === 'POST' && parsed.pathname === `${prefix}/git/trees`) {
        const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        const sha = `tree_${githubTrees.length + 1}`;
        githubTrees.push({ sha, ...body });
        return new Response(JSON.stringify({ sha }), { status: 201 });
      }
      if (method === 'POST' && parsed.pathname === `${prefix}/git/commits`) {
        const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        const sha = `commit_${githubCommits.length + 1}`;
        githubCommits.push({ sha, ...body });
        return new Response(JSON.stringify({ sha }), { status: 201 });
      }
      if (method === 'POST' && parsed.pathname === `${prefix}/git/refs`) {
        const body = JSON.parse(await new Response(init?.body).text()) as { ref: string; sha: string };
        const short = body.ref.replace(/^refs\/heads\//, '');
        if (githubRefs.has(short)) {
          return new Response(JSON.stringify({ message: 'Reference already exists' }), { status: 422 });
        }
        githubRefs.set(short, body.sha);
        return new Response(JSON.stringify({ ref: body.ref, object: { sha: body.sha } }), { status: 201 });
      }
      if (method === 'POST' && parsed.pathname === `${prefix}/pulls`) {
        const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        if (githubForceNextPr422) {
          githubForceNextPr422 = false;
          const existing = {
            number: 77,
            html_url: 'https://github.com/acme/brand-site/pull/77',
            head: body.head,
            base: body.base,
          };
          githubPulls.push(existing);
          return new Response(JSON.stringify({ message: 'A pull request already exists' }), { status: 422 });
        }
        const pr = {
          number: githubPulls.length + 10,
          html_url: `https://github.com/acme/brand-site/pull/${githubPulls.length + 10}`,
          ...body,
        };
        githubPulls.push(pr);
        return new Response(JSON.stringify(pr), { status: 201 });
      }
      if (method === 'GET' && parsed.pathname === `${prefix}/pulls`) {
        const head = parsed.searchParams.get('head') ?? '';
        const branch = head.includes(':') ? head.slice(head.indexOf(':') + 1) : head;
        const matches = githubPulls.filter((p) => p.head === branch);
        return new Response(JSON.stringify(matches), { status: 200 });
      }
    }

    // GitLab Commits + Merge Requests API mock
    if (parsed.hostname === 'gitlab.com') {
      const prefix = '/api/v4/projects/acme%2Fmarketing-web';
      if (method === 'POST' && parsed.pathname === `${prefix}/repository/commits`) {
        const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        const id = `gl_commit_${gitlabCommits.length + 1}`;
        gitlabCommits.push({ id, ...body });
        return new Response(JSON.stringify({ id }), { status: 201 });
      }
      if (method === 'POST' && parsed.pathname === `${prefix}/merge_requests`) {
        const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>;
        if (gitlabForceNextMr409) {
          gitlabForceNextMr409 = false;
          const existing = {
            iid: 88,
            web_url: 'https://gitlab.com/acme/marketing-web/-/merge_requests/88',
            source_branch: body.source_branch,
            target_branch: body.target_branch,
          };
          gitlabMergeRequests.push(existing);
          return new Response(JSON.stringify({ message: ['Another open merge request already exists'] }), { status: 409 });
        }
        const mr = {
          iid: gitlabMergeRequests.length + 20,
          web_url: `https://gitlab.com/acme/marketing-web/-/merge_requests/${gitlabMergeRequests.length + 20}`,
          ...body,
        };
        gitlabMergeRequests.push(mr);
        return new Response(JSON.stringify(mr), { status: 201 });
      }
      if (method === 'GET' && parsed.pathname === `${prefix}/merge_requests`) {
        const sourceBranch = parsed.searchParams.get('source_branch');
        const matches = gitlabMergeRequests.filter((m) => m.source_branch === sourceBranch);
        return new Response(JSON.stringify(matches), { status: 200 });
      }
    }

    return new Response(JSON.stringify({ error: `unhandled mock request: ${method} ${urlStr}` }), { status: 404 });
  }) as typeof fetch;

  const app = buildApp({
    config,
    store,
    blobs,
    fetchImpl,
    now: () => currentClock,
    secrets: {
      session: 'test-session-secret-32-chars-minimum',
      link: 'test-link-secret-32-chars-minimum',
      credential: 'test-credential-master-secret-32-chars',
    },
    destinationSecrets: new Map([
      ['archive', 'access:secret'],
      ['cmp-dest', 'cmp-bearer-secret'],
      ['github-pr', 'ghp_test_token'],
      ['gitlab-mr', 'glpat_test_token'],
    ]),
    dataSourceSecrets: new Map([
      ['launch-sheet', 'sheets-secret-token'],
      ['launch-base', 'pat-airtable-secret'],
    ]),
    onRenderRunner: (runner) => {
      runner.kick = () => {};
    },
  });

  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(packDir, { recursive: true, force: true });
});

async function login(email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('lw_session='))?.split(';')[0];
  assert.ok(cookie, `expected lw_session cookie for ${email}`);
  return cookie;
}

async function settleRender(renderId: string, bytes: Uint8Array, mime = 'image/png'): Promise<void> {
  let claimed = await store.claimRender(30_000);
  const held: Array<{ id: string; token: string }> = [];
  while (claimed && claimed.id !== renderId) {
    held.push({ id: claimed.id, token: claimed.leaseToken! });
    claimed = await store.claimRender(30_000);
  }
  assert.ok(claimed && claimed.id === renderId, `expected to claim render ${renderId}`);
  const ref = `renders/${renderId}/attempt-1-${claimed.leaseToken}`;
  await blobs.put(ref, bytes, mime);
  const ok = await store.settleRender(renderId, claimed.leaseToken!, {
    state: 'succeeded',
    output: {
      name: 'default',
      ref,
      mime,
      size: bytes.byteLength,
      sha256: sha256Hex(bytes),
      cacheKey: `key-${renderId}`,
    },
  });
  assert.equal(ok, true);
  // Release any unrelated renders back to queued if any existed
  for (const h of held) {
    await store.settleRender(h.id, h.token, { state: 'failed', error: { code: 'RETRY', message: 'requeue' }, retryAfterMs: 0 });
  }
}

test('CampaignV1 edition v1 -> v2 reuses unchanged cell renders, invalidates edited slice approvals, and computes structured + pixel diffs', async () => {
  const makerCookie = await login('maker@test');
  const reviewerCookie = await login('reviewer@test');

  // 1. Create CampaignV1 with locale x channel matrix
  const createRes = await fetch(`${base}/api/v1/campaigns`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      name: 'Q4 Locale Matrix',
      slug: 'q4-locale-matrix',
      targetAt: '2026-12-09T12:00:00.000Z',
      publishAt: '2026-12-10T09:00:00.000Z',
      toolId: 'card',
      format: 'png',
      axes: { locale: ['de-DE', 'fr-FR'], channel: ['social'] },
      milestones: [{ id: 'copy-lock', title: 'Copy Lock', at: '2026-12-08T17:00:00.000Z' }],
    }),
  });
  assert.equal(createRes.status, 201);
  const createdBody = (await createRes.json()) as { campaign: { id: string; slug: string } };
  const campaignId = createdBody.campaign.id;
  assert.ok(campaignId.startsWith('cmp_'));

  // 2. Create Edition v1 with distinct headlines per locale
  const ed1Res = await fetch(`${base}/api/v1/campaigns/${campaignId}/editions`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      label: 'Initial localized copy',
      overrides: [
        { match: { locale: 'de-DE' }, inputs: { headline: 'Hallo Welt' } },
        { match: { locale: 'fr-FR' }, inputs: { headline: 'Bonjour le Monde' } },
      ],
    }),
  });
  assert.equal(ed1Res.status, 202);
  const ed1Body = (await ed1Res.json()) as {
    edition: { id: string; editionNumber: number };
    cells: Array<{ cellKey: string; coordinates: Record<string, string>; dependencyHash: string; renderId: string; reusedFromEditionId: string | null }>;
  };
  assert.equal(ed1Body.edition.editionNumber, 1);
  assert.equal(ed1Body.cells.length, 2);

  const ed1De = ed1Body.cells.find((c) => c.coordinates.locale === 'de-DE')!;
  const ed1Fr = ed1Body.cells.find((c) => c.coordinates.locale === 'fr-FR')!;
  assert.ok(ed1De.renderId && ed1Fr.renderId);
  assert.notEqual(ed1De.renderId, ed1Fr.renderId);
  assert.equal(ed1De.reusedFromEditionId, null);
  assert.equal(ed1Fr.reusedFromEditionId, null);

  // Settle both v1 renders with signed PNGs
  await settleRender(ed1De.renderId, signedGreenPng);
  await settleRender(ed1Fr.renderId, signedBluePng);

  // 3. Approve fr-FR directly and de-DE through the governed approval chain
  const frApproveRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/slices/approve`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      selector: { locale: 'fr-FR' },
      comment: 'French copy signed off',
      targetAt: '2026-12-09T15:00:00.000Z',
    }),
  });
  assert.equal(frApproveRes.status, 200);
  const frApproveJson = (await frApproveRes.json()) as { sliceApproval: { sliceKey: string; state: string } };
  assert.equal(frApproveJson.sliceApproval.sliceKey, 'locale=fr-FR');
  assert.equal(frApproveJson.sliceApproval.state, 'approved');

  const deSubmitRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/slices/approve`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      selector: { locale: 'de-DE' },
      chainId: 'slice-review',
      comment: 'Please review German headline',
    }),
  });
  assert.equal(deSubmitRes.status, 202);
  const deSubmitJson = (await deSubmitRes.json()) as { sliceApproval: { state: string; approvalId: string } };
  assert.equal(deSubmitJson.sliceApproval.state, 'pending');
  assert.ok(deSubmitJson.sliceApproval.approvalId);

  const chainDecideRes = await fetch(`${base}/api/v1/approvals/${deSubmitJson.sliceApproval.approvalId}/act`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: reviewerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ action: 'approve', comment: 'German copy approved' }),
  });
  assert.equal(chainDecideRes.status, 200);

  const ed1Check = await (await fetch(`${base}/api/v1/campaigns/${campaignId}/editions/1`, {
    redirect: 'error',
    headers: { cookie: makerCookie },
  })).json() as { sliceApprovals: Array<{ sliceKey: string; state: string }> };
  assert.equal(ed1Check.sliceApprovals.find((s) => s.sliceKey === 'locale=de-DE')?.state, 'approved');
  assert.equal(ed1Check.sliceApprovals.find((s) => s.sliceKey === 'locale=fr-FR')?.state, 'approved');

  // 4. Create Edition v2 changing ONLY de-DE headline; fr-FR stays identical
  const ed2Res = await fetch(`${base}/api/v1/campaigns/${campaignId}/editions`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      label: 'Updated German headline only',
      overrides: [
        { match: { locale: 'de-DE' }, inputs: { headline: 'Hallo Winterzeit' } },
        { match: { locale: 'fr-FR' }, inputs: { headline: 'Bonjour le Monde' } },
      ],
    }),
  });
  assert.equal(ed2Res.status, 202);
  const ed2Body = (await ed2Res.json()) as {
    edition: { id: string; editionNumber: number; reusedCells: number; queuedRenders: number };
    cells: Array<{ cellKey: string; coordinates: Record<string, string>; dependencyHash: string; renderId: string; reusedFromEditionId: string | null }>;
    sliceApprovals: Array<{ sliceKey: string; state: string; carriedFromEditionId: string | null }>;
  };
  assert.equal(ed2Body.edition.editionNumber, 2);
  assert.equal(ed2Body.edition.reusedCells, 1);
  assert.equal(ed2Body.edition.queuedRenders, 1);

  const ed2De = ed2Body.cells.find((c) => c.coordinates.locale === 'de-DE')!;
  const ed2Fr = ed2Body.cells.find((c) => c.coordinates.locale === 'fr-FR')!;

  // fr-FR must reuse edition 1's renderId; de-DE must queue a fresh render
  assert.equal(ed2Fr.dependencyHash, ed1Fr.dependencyHash);
  assert.equal(ed2Fr.renderId, ed1Fr.renderId);
  assert.equal(ed2Fr.reusedFromEditionId, ed1Body.edition.id);
  assert.notEqual(ed2De.dependencyHash, ed1De.dependencyHash);
  assert.notEqual(ed2De.renderId, ed1De.renderId);
  assert.equal(ed2De.reusedFromEditionId, null);

  // Slice approval invalidation: fr-FR stays approved, de-DE becomes stale
  const frSliceV2 = ed2Body.sliceApprovals.find((s) => s.sliceKey === 'locale=fr-FR')!;
  const deSliceV2 = ed2Body.sliceApprovals.find((s) => s.sliceKey === 'locale=de-DE')!;
  assert.equal(frSliceV2.state, 'approved');
  assert.equal(frSliceV2.carriedFromEditionId, ed1Body.edition.id);
  assert.equal(deSliceV2.state, 'stale');

  // Settle the new de-DE render with half-orange / half-green PNG (50% pixels changed)
  await settleRender(ed2De.renderId, signedHalfOrangePng);

  // 5. Diff Edition 1 vs Edition 2 (structured data diff + pixel appearance diff)
  const diffRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/diff?from=1&to=2`, {
    redirect: 'error',
    headers: { cookie: makerCookie },
  });
  assert.equal(diffRes.status, 200);
  const diffBody = (await diffRes.json()) as {
    summary: { totalCells: number; unchanged: number; modified: number; reusedRenders: number };
    cells: Array<{
      cellKey: string;
      status: string;
      reusedRender: boolean;
      inputsDiff: Array<{ key: string; kind: string; from?: unknown; to?: unknown }>;
      artifact?: {
        identicalBytes: boolean | null;
        fromSha256: string | null;
        toSha256: string | null;
        appearance?: {
          widthA: number;
          heightA: number;
          widthB: number;
          heightB: number;
          dimensionsMatch: boolean;
          changedFraction: number | null;
          checks: unknown[];
        };
      };
    }>;
  };
  assert.equal(diffBody.summary.totalCells, 2);
  assert.equal(diffBody.summary.unchanged, 1);
  assert.equal(diffBody.summary.modified, 1);
  assert.equal(diffBody.summary.reusedRenders, 1);

  const diffDe = diffBody.cells.find((c) => c.cellKey.includes('locale=de-DE'))!;
  const diffFr = diffBody.cells.find((c) => c.cellKey.includes('locale=fr-FR'))!;
  assert.equal(diffFr.status, 'unchanged');
  assert.equal(diffFr.reusedRender, true);
  assert.equal(diffDe.status, 'modified');
  assert.deepEqual(diffDe.inputsDiff, [
    { key: 'headline', kind: 'changed', from: 'Hallo Welt', to: 'Hallo Winterzeit' },
  ]);
  assert.equal(diffDe.artifact?.identicalBytes, false);
  assert.notEqual(diffDe.artifact?.fromSha256, diffDe.artifact?.toSha256);
  assert.ok(diffDe.artifact?.appearance, 'expected raster pixel appearance diff');
  assert.equal(diffDe.artifact!.appearance!.widthA, 16);
  assert.equal(diffDe.artifact!.appearance!.heightA, 16);
  assert.equal(diffDe.artifact!.appearance!.dimensionsMatch, true);
  assert.equal(diffDe.artifact!.appearance!.changedFraction, 0.5);
  assert.ok(diffDe.artifact!.appearance!.checks.length >= 1);

  // 6. Governed delivery gate + scheduled deliverNotBefore + ReleasePacketV1 + .ics feed
  const blockedDeliver = await fetch(`${base}/api/v1/campaigns/${campaignId}/deliveries`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      destinationId: 'archive',
      requireApprovedSlice: true,
    }),
  });
  assert.equal(blockedDeliver.status, 409);
  const blockedJson = (await blockedDeliver.json()) as { error: { code: string } };
  assert.equal(blockedJson.error.code, 'SLICE_APPROVAL_REQUIRED');

  // Schedule approved fr-FR slice for future deliverNotBefore (2026-12-10T09:00:00Z)
  const scheduledRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/deliveries`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      destinationId: 'archive',
      selector: { locale: 'fr-FR' },
      requireApprovedSlice: true,
      deliverNotBefore: '2026-12-10T09:00:00.000Z',
    }),
  });
  assert.equal(scheduledRes.status, 202);
  const scheduledBody = (await scheduledRes.json()) as {
    deliveries: Array<{ id: string; state: string; deliverNotBefore: string; packetSha256: string; campaignId: string; editionId: string }>;
  };
  assert.equal(scheduledBody.deliveries.length, 1);
  const scheduledDel = scheduledBody.deliveries[0]!;
  assert.equal(scheduledDel.state, 'queued');
  assert.equal(scheduledDel.deliverNotBefore, '2026-12-10T09:00:00.000Z');
  assert.equal(scheduledDel.campaignId, campaignId);
  assert.equal(scheduledDel.editionId, ed2Body.edition.id);
  assert.ok(scheduledDel.packetSha256);

  // Verify ReleasePacketV1 blob was stored
  const packetBlob = await blobs.get(`deliveries/${scheduledDel.id}/packet.json`);
  assert.ok(packetBlob, 'ReleasePacketV1 blob must exist');
  const packetChunks: Buffer[] = [];
  for await (const chunk of packetBlob.body) packetChunks.push(Buffer.from(chunk));
  const packetParsed = JSON.parse(Buffer.concat(packetChunks).toString('utf8')) as {
    schema: string;
    campaign: { id: string; editionNumber: number; cellKey: string };
    artifact: { sha256: string; reusedFromEditionId: string | null };
    approvals: Array<{ sliceKey: string; state: string }>;
  };
  assert.equal(packetParsed.schema, 'lolly/release-packet-v1');
  assert.equal(packetParsed.campaign.id, campaignId);
  assert.equal(packetParsed.campaign.editionNumber, 2);
  assert.equal(packetParsed.artifact.sha256, sha256Hex(signedBluePng));
  assert.equal(packetParsed.artifact.reusedFromEditionId, ed1Body.edition.id);
  assert.equal(packetParsed.approvals[0]?.sliceKey, 'locale=fr-FR');
  assert.equal(packetParsed.approvals[0]?.state, 'approved');

  // Dispatch due BEFORE deliverNotBefore -> must NOT claim or deliver
  currentClock = new Date('2026-12-09T23:59:59.000Z');
  const earlyDispatch = await (await fetch(`${base}/api/v1/deliveries/dispatch-due`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ limit: 10 }),
  })).json() as { checked: number; delivered: number };
  assert.equal(earlyDispatch.checked, 0);
  assert.equal(earlyDispatch.delivered, 0);
  assert.equal(s3Objects.size, 0);

  // Test .ics calendar feed + revocable calendar token before dispatching
  const mintCalRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/calendar-token`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ ttlDays: 30 }),
  });
  assert.equal(mintCalRes.status, 200);
  const calMint1 = (await mintCalRes.json()) as { token: string; calendarRev: number };
  assert.ok(calMint1.token);

  const icsRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/calendar.ics?token=${encodeURIComponent(calMint1.token)}`, {
    redirect: 'error',
  });
  assert.equal(icsRes.status, 200);
  assert.match(icsRes.headers.get('content-type') ?? '', /^text\/calendar/);
  const icsText = await icsRes.text();
  assert.ok(icsText.includes('\r\n'), 'ICS must use CRLF line endings');
  assert.ok(icsText.includes('BEGIN:VCALENDAR\r\n'));
  assert.ok(icsText.includes('BEGIN:VEVENT\r\n'));
  for (const line of icsText.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `ICS line exceeds 75 octets: ${line}`);
  }
  const unfolded = icsText.replace(/\r\n[ \t]/g, '');
  assert.ok(unfolded.includes('DTSTART:20261210T090000Z'), 'ICS must include scheduled publish/delivery timestamp');
  assert.ok(unfolded.includes('Copy Lock'), 'ICS must include campaign milestone');

  // Rotate calendar token -> prior token must return 401
  const mintCal2Res = await fetch(`${base}/api/v1/campaigns/${campaignId}/calendar-token`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ ttlDays: 30 }),
  });
  assert.equal(mintCal2Res.status, 200);
  const calMint2 = (await mintCal2Res.json()) as { token: string; calendarRev: number };
  assert.equal(calMint2.calendarRev, calMint1.calendarRev + 1);

  const revokedIcsRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/calendar.ics?token=${encodeURIComponent(calMint1.token)}`, {
    redirect: 'error',
  });
  assert.equal(revokedIcsRes.status, 401);

  const validIcsRes2 = await fetch(`${base}/api/v1/campaigns/${campaignId}/calendar.ics?token=${encodeURIComponent(calMint2.token)}`, {
    redirect: 'error',
  });
  assert.equal(validIcsRes2.status, 200);

  // Advance clock past deliverNotBefore -> dispatch-due delivers asset + ReleasePacketV1 sidecar
  currentClock = new Date('2026-12-10T09:05:00.000Z');
  const dueDispatch = await (await fetch(`${base}/api/v1/deliveries/dispatch-due`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ limit: 10 }),
  })).json() as { checked: number; delivered: number; deliveries: Array<{ id: string; state: string }> };
  assert.equal(dueDispatch.checked, 1);
  assert.equal(dueDispatch.delivered, 1);
  assert.equal(dueDispatch.deliveries[0]?.state, 'delivered');

  const s3Keys = [...s3Objects.keys()];
  assert.equal(s3Keys.length, 2, 'S3 archive must receive deliverable and companion .packet.json');
  const sidecarKey = s3Keys.find((k) => k.endsWith('.png.packet.json'));
  assert.ok(sidecarKey, 'expected .png.packet.json sidecar in S3');
  const s3SidecarJson = JSON.parse(Buffer.from(s3Objects.get(sidecarKey!)!.bytes).toString('utf8')) as { schema: string };
  assert.equal(s3SidecarJson.schema, 'lolly/release-packet-v1');

  // Verify background startDeliveryScheduler tick helper directly as well
  let ticked = 0;
  const sched = startDeliveryScheduler({
    store,
    now: () => currentClock,
    intervalMs: 0,
    runDelivery: async (d) => {
      ticked++;
      return d;
    },
  });
  await sched.tick();
  sched.stop();
  assert.equal(ticked, 0);
});

test('Wave 1 live data sources resolve .xlsx, Google Sheets (sheets://) and Airtable (airtable://) with deterministic snapshots and allowlisted writeback', async () => {
  const makerCookie = await login('maker@test');

  // 1. Real .xlsx workbook resolution via @lolly/engine readXlsx
  const xlsxBytes = writeXlsxFn({
    name: 'Locales',
    rows: [
      ['locale', 'channel', 'headline'],
      ['de-DE', 'social', 'XLSX Hallo'],
      ['fr-FR', 'social', 'XLSX Salut'],
    ],
  });
  const xlsxResolved1 = await resolveBindingWithSnapshot(
    { source: 'cms://workbooks/q4-plan.xlsx', sheet: 'Locales' },
    {
      now: () => new Date('2026-12-06T12:00:00.000Z'),
      resolveAsset: async (ref) => ({
        cacheKey: 'xlsx-1',
        stages: [],
        sourceBytes: xlsxBytes.byteLength,
        outputBytes: xlsxBytes.byteLength,
        asset: {
          source: 'remote',
          id: ref.raw,
          type: 'raster',
          format: 'xlsx',
          url: `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${Buffer.from(xlsxBytes).toString('base64')}`,
        },
      }),
    },
  );
  const xlsxResolved2 = await resolveBindingWithSnapshot(
    { source: 'cms://workbooks/q4-plan.xlsx', sheet: 'Locales' },
    async (ref) => ({
      cacheKey: 'xlsx-1',
      stages: [],
      sourceBytes: xlsxBytes.byteLength,
      outputBytes: xlsxBytes.byteLength,
      asset: {
        source: 'remote',
        id: ref.raw,
        type: 'raster',
        format: 'xlsx',
        url: `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${Buffer.from(xlsxBytes).toString('base64')}`,
      },
    }),
  );
  assert.deepEqual(xlsxResolved1.rows, [
    { locale: 'de-DE', channel: 'social', headline: 'XLSX Hallo' },
    { locale: 'fr-FR', channel: 'social', headline: 'XLSX Salut' },
  ]);
  assert.equal(xlsxResolved1.snapshot.sha256, xlsxResolved2.snapshot.sha256);
  assert.equal(xlsxResolved1.snapshot.rowCount, 2);
  assert.equal(xlsxResolved1.snapshot.sheet, 'Locales');

  // 2. Campaign edition bound to live Google Sheets (sheets://) and Airtable (airtable://)
  const campRes = await fetch(`${base}/api/v1/campaigns`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      name: 'Sheet and Airtable Bound Campaign',
      toolId: 'card',
      format: 'png',
      bind: { source: 'sheets://launch-sheet/Campaign!A1:C10', coordinateFields: ['locale', 'channel'] },
    }),
  });
  assert.equal(campRes.status, 201);
  const sheetCampId = ((await campRes.json()) as { campaign: { id: string } }).campaign.id;

  const sheetEdRes = await fetch(`${base}/api/v1/campaigns/${sheetCampId}/editions`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ label: 'From Google Sheets' }),
  });
  assert.equal(sheetEdRes.status, 202);
  const sheetEdBody = (await sheetEdRes.json()) as {
    edition: { sourceSnapshots: Array<{ provider: string; sha256: string; rowCount: number }> };
    cells: Array<{ coordinates: Record<string, string>; resolvedInputs: Record<string, unknown>; bindingRecordKey: string | null }>;
  };
  assert.equal(sheetEdBody.edition.sourceSnapshots.length, 1);
  assert.equal(sheetEdBody.edition.sourceSnapshots[0]?.provider, 'sheets');
  assert.equal(sheetEdBody.edition.sourceSnapshots[0]?.rowCount, 2);
  assert.equal(sheetEdBody.cells.find((c) => c.coordinates.locale === 'de-DE')?.resolvedInputs.headline, 'Sheets Hallo');
  assert.equal(sheetEdBody.cells.find((c) => c.coordinates.locale === 'de-DE')?.bindingRecordKey, '2');

  // Switch edition 2 to paginated Airtable source (airtable://launch-base/Cells)
  const airtableEdRes = await fetch(`${base}/api/v1/campaigns/${sheetCampId}/editions`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      label: 'From Paginated Airtable',
      bind: { source: 'airtable://launch-base/Cells', coordinateFields: ['locale', 'channel'] },
    }),
  });
  assert.equal(airtableEdRes.status, 202);
  const airtableEdBody = (await airtableEdRes.json()) as {
    edition: { sourceSnapshots: Array<{ provider: string; sha256: string; rowCount: number }> };
    cells: Array<{ coordinates: Record<string, string>; resolvedInputs: Record<string, unknown>; bindingRecordKey: string | null }>;
  };
  assert.equal(airtableEdBody.edition.sourceSnapshots[0]?.provider, 'airtable');
  assert.equal(airtableEdBody.edition.sourceSnapshots[0]?.rowCount, 2);
  assert.equal(airtableEdBody.cells.find((c) => c.coordinates.locale === 'de-DE')?.bindingRecordKey, 'recDe01');
  assert.equal(airtableEdBody.cells.find((c) => c.coordinates.locale === 'fr-FR')?.bindingRecordKey, 'recFr02');
  assert.equal(airtableEdBody.cells.find((c) => c.coordinates.locale === 'fr-FR')?.resolvedInputs.headline, 'Airtable Salut');

  // 3. Verify allowlisted Google Sheets batchUpdate writeback and Airtable <=10 chunked PATCH writeback
  const sheetWriteCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const sheetsDriver = createGoogleSheetsDataSource(
    'launch-sheet',
    {
      spreadsheetId: 'sheet_12345',
      writeback: { sheet: 'Campaign', statusColumn: 'D', urlColumn: 'E', sha256Column: 'F' },
    },
    'sheets-secret-token',
    (async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(init?.redirect, 'error');
      sheetWriteCalls.push({
        url: String(input),
        body: JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ totalUpdatedCells: 6 }), { status: 200 });
    }) as typeof fetch,
  );
  const sheetWb = await sheetsDriver.writeBack!('Campaign!A1:C10', [
    { recordKey: '2', status: 'delivered', url: 'https://cdn.example/de.png', sha256: 'aaa111' },
    { recordKey: '3', status: 'delivered', url: 'https://cdn.example/fr.png', sha256: 'bbb222' },
  ]);
  assert.equal(sheetWb.updated, 6);
  assert.equal(sheetWriteCalls.length, 1);
  assert.ok(sheetWriteCalls[0]!.url.endsWith('/v4/spreadsheets/sheet_12345/values:batchUpdate'));
  const batchData = sheetWriteCalls[0]!.body.data as Array<{ range: string; values: string[][] }>;
  assert.equal(batchData.length, 6);
  assert.deepEqual(batchData[0], { range: 'Campaign!D2', values: [['delivered']] });

  const airtablePatchBatches: Array<Array<{ id: string; fields: Record<string, string> }>> = [];
  const airtableDriver = createAirtableDataSource(
    'launch-base',
    {
      baseId: 'appLaunchBase01',
      writeback: { statusField: 'RenderStatus', urlField: 'AssetUrl', sha256Field: 'OutputSha256' },
    },
    'pat-airtable-secret',
    (async (_input: string | URL | Request, init?: RequestInit) => {
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.method, 'PATCH');
      const parsed = JSON.parse(await new Response(init?.body).text()) as {
        records: Array<{ id: string; fields: Record<string, string> }>;
      };
      airtablePatchBatches.push(parsed.records);
      return new Response(JSON.stringify({ records: parsed.records }), { status: 200 });
    }) as typeof fetch,
  );
  const twelveEntries = Array.from({ length: 12 }, (_, idx) => ({
    recordKey: `recRow${idx + 1}`,
    status: 'succeeded',
    url: `https://cdn.example/${idx + 1}.png`,
    sha256: `sha_${idx + 1}`,
  }));
  const airtableWb = await airtableDriver.writeBack!('Cells', twelveEntries);
  assert.equal(airtableWb.updated, 12);
  assert.equal(airtablePatchBatches.length, 2, '12 Airtable records must split into batches of 10 and 2');
  assert.equal(airtablePatchBatches[0]!.length, 10);
  assert.equal(airtablePatchBatches[1]!.length, 2);
  assert.deepEqual(Object.keys(airtablePatchBatches[0]![0]!.fields).sort(), ['AssetUrl', 'OutputSha256', 'RenderStatus']);
});

test('Wave 2 Optimizely CMP brief ingestion seeds CampaignV1 and delivers staged assets + ReleasePacketV1, and Git PR delivers to GitHub & GitLab with retry recovery', async () => {
  const makerCookie = await login('maker@test');
  currentClock = new Date('2026-12-16T10:00:00.000Z');

  // 1. Create CampaignV1 seeded from Optimizely CMP brief
  const cmpCampRes = await fetch(`${base}/api/v1/campaigns`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      name: 'CMP Seeded Launch',
      toolId: 'card',
      format: 'png',
      cmpBrief: { destinationId: 'cmp-dest', campaignId: 'cmp_99', taskId: 'tsk_42' },
    }),
  });
  assert.equal(cmpCampRes.status, 201);
  const cmpCampId = ((await cmpCampRes.json()) as { campaign: { id: string } }).campaign.id;

  const cmpEdRes = await fetch(`${base}/api/v1/campaigns/${cmpCampId}/editions`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ label: 'Edition from CMP Brief' }),
  });
  assert.equal(cmpEdRes.status, 202);
  const cmpEdBody = (await cmpEdRes.json()) as {
    edition: {
      id: string;
      targetAt: string | null;
      publishAt: string | null;
      cmpBrief: { campaignId: string; taskId: string; briefSha256: string; fields: Record<string, unknown> } | null;
    };
    cells: Array<{ cellKey: string; renderId: string; resolvedInputs: Record<string, unknown> }>;
  };
  assert.ok(cmpEdBody.edition.cmpBrief, 'edition must record CMP brief snapshot');
  assert.equal(cmpEdBody.edition.cmpBrief!.campaignId, 'cmp_99');
  assert.equal(cmpEdBody.edition.cmpBrief!.taskId, 'tsk_42');
  assert.equal(cmpEdBody.edition.cmpBrief!.fields.headline, 'CMP Brief Headline');
  assert.equal(cmpEdBody.edition.targetAt, '2026-12-14T12:00:00.000Z');
  assert.equal(cmpEdBody.edition.publishAt, '2026-12-12T08:00:00.000Z');
  assert.equal(cmpEdBody.cells[0]!.resolvedInputs.headline, 'CMP Brief Headline');
  assert.equal(cmpEdBody.cells[0]!.resolvedInputs.subcopy, 'Approved in CMP');

  await settleRender(cmpEdBody.cells[0]!.renderId, signedGreenPng);

  // 2. Deliver to Optimizely CMP staged destination (with ReleasePacketV1 sidecar)
  const cmpDelRes = await fetch(`${base}/api/v1/campaigns/${cmpCampId}/deliveries`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ destinationId: 'cmp-dest' }),
  });
  assert.equal(cmpDelRes.status, 201);
  const cmpDelBody = (await cmpDelRes.json()) as {
    deliveries: Array<{ id: string; state: string; remoteId: string; url: string | null }>;
  };
  assert.equal(cmpDelBody.deliveries[0]!.state, 'delivered');
  assert.equal(cmpDelBody.deliveries[0]!.remoteId, 'cmp_asset_1');
  assert.equal(cmpStagedPuts.size, 2, 'CMP must stage both the PNG deliverable and the companion .packet.json');
  assert.equal(cmpCreatedAssets.length, 2);
  assert.equal(cmpTaskAttachments.length, 2, 'both deliverable and release packet must attach to CMP task tsk_42');

  // Verify CMP crash-safety refusal when phase is uncertain ('creating')
  const cmpDirect = createOptimizelyCmpDeliveryProvider(
    { baseUrl: 'https://api.cmp.optimizely.com', uploadOrigins: ['https://upload.welcomecdn.com'] },
    'cmp-bearer-secret',
    (async () => new Response(null, { status: 500 })) as typeof fetch,
  );
  const uncertainProgress: DeliveryProgress = { phase: 'creating' };
  await assert.rejects(
    () =>
      cmpDirect.deliver({
        deliveryId: 'del_uncertain',
        name: 'hero',
        format: 'png',
        contentType: 'image/png',
        bytes: signedGreenPng,
        sha256: sha256Hex(signedGreenPng),
        progress: uncertainProgress,
      }),
    /outcome is uncertain/,
  );

  // 3. Deliver to GitHub PR (including 422 open-PR recovery path)
  githubForceNextPr422 = true;
  const ghDelRes = await fetch(`${base}/api/v1/campaigns/${cmpCampId}/deliveries`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ destinationId: 'github-pr' }),
  });
  assert.equal(ghDelRes.status, 201);
  const ghDelBody = (await ghDelRes.json()) as {
    deliveries: Array<{ state: string; remoteId: string; url: string | null }>;
  };
  assert.equal(ghDelBody.deliveries[0]!.state, 'delivered');
  assert.equal(ghDelBody.deliveries[0]!.remoteId, 'pr#77');
  assert.equal(ghDelBody.deliveries[0]!.url, 'https://github.com/acme/brand-site/pull/77');
  assert.equal(githubBlobs.size, 2, 'GitHub PR commit must upload blobs for both deliverable and .packet.json');
  const treePaths = (githubTrees[0]!.tree as Array<{ path: string }>).map((e) => e.path);
  assert.equal(treePaths.length, 2);
  assert.ok(treePaths.some((p) => p.endsWith('.png')));
  assert.ok(treePaths.some((p) => p.endsWith('.png.packet.json')));

  // 4. Deliver to GitLab MR (including 409 open-MR recovery path)
  gitlabForceNextMr409 = true;
  const glDelRes = await fetch(`${base}/api/v1/campaigns/${cmpCampId}/deliveries`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ destinationId: 'gitlab-mr' }),
  });
  assert.equal(glDelRes.status, 201);
  const glDelBody = (await glDelRes.json()) as {
    deliveries: Array<{ state: string; remoteId: string; url: string | null }>;
  };
  assert.equal(glDelBody.deliveries[0]!.state, 'delivered');
  assert.equal(glDelBody.deliveries[0]!.remoteId, 'mr!88');
  assert.equal(glDelBody.deliveries[0]!.url, 'https://gitlab.com/acme/marketing-web/-/merge_requests/88');
  const glActions = gitlabCommits[0]!.actions as Array<{ file_path: string }>;
  assert.equal(glActions.length, 2, 'GitLab commit must include both deliverable and .packet.json');
  assert.ok(glActions.some((a) => a.file_path.endsWith('.png.packet.json')));
});

test('Wave 2 HMAC-SHA256 inbound webhook triggers enforce timestamp window, nonce replay deduplication, secret rotation, and audit privacy', async () => {
  const adminCookie = await login('admin@test');
  const viewerCookie = await login('viewer@test');
  currentClock = new Date('2026-12-06T15:00:00.000Z');

  // Create a target campaign owned by admin@test for the webhook trigger
  const campRes = await fetch(`${base}/api/v1/campaigns`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: adminCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      name: 'Webhook Driven Campaign',
      toolId: 'card',
      format: 'png',
      inputs: { headline: 'Webhook v1' },
    }),
  });
  assert.equal(campRes.status, 201);
  const webhookCampId = ((await campRes.json()) as { campaign: { id: string } }).campaign.id;

  // Non-admin cannot create triggers
  const forbiddenRes = await fetch(`${base}/api/v1/triggers`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: viewerCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      label: 'Unauthorized Trigger',
      actionKind: 'campaign-edition',
      actionSpec: { campaignId: webhookCampId },
    }),
  });
  assert.equal(forbiddenRes.status, 403);

  // Admin creates trigger; plaintext secret is returned once
  const createTrigRes = await fetch(`${base}/api/v1/triggers`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: adminCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      label: 'CMS Publish Hook',
      actionKind: 'campaign-edition',
      actionSpec: { campaignId: webhookCampId, editionBody: { label: 'Triggered Edition' } },
      replayWindowSec: 300,
    }),
  });
  assert.equal(createTrigRes.status, 201);
  const createdTrig = (await createTrigRes.json()) as {
    trigger: { id: string; secretFingerprint: string; secret?: string };
    secret: string;
  };
  const triggerId = createdTrig.trigger.id;
  const secret1 = createdTrig.secret;
  assert.ok(secret1.startsWith('whsec_'));
  assert.equal(createdTrig.trigger.secret, undefined);

  // GET /api/v1/triggers and GET /api/v1/triggers/:id never leak the secret
  const listRes = await fetch(`${base}/api/v1/triggers`, {
    redirect: 'error',
    headers: { cookie: adminCookie },
  });
  assert.equal(listRes.status, 200);
  const listText = await listRes.text();
  assert.equal(listText.includes(secret1), false, 'trigger list must never contain plaintext secret');

  const signPayload = (secret: string, tsSec: number, rawBody: string): string =>
    `sha256=${createHmac('sha256', secret).update(`${tsSec}.${rawBody}`).digest('hex')}`;

  const nowSec = Math.floor(currentClock.getTime() / 1000);
  const payload1 = JSON.stringify({ inputs: { headline: 'Triggered Headline 1' } });
  const sig1 = signPayload(secret1, nowSec, payload1);

  // 1. Valid signed webhook fires 202 and creates edition 1
  const fire1 = await fetch(`${base}/api/v1/triggers/${triggerId}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-lolly-timestamp': String(nowSec),
      'x-lolly-signature': sig1,
      'x-lolly-nonce': 'nonce-001',
    },
    body: payload1,
  });
  assert.equal(fire1.status, 202);
  const fire1Body = (await fire1.json()) as { ok: boolean; editionNumber: number };
  assert.equal(fire1Body.ok, true);
  assert.equal(fire1Body.editionNumber, 1);

  // 2. Replay exact same request -> 409 TRIGGER_REPLAY
  const replayRes = await fetch(`${base}/api/v1/triggers/${triggerId}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-lolly-timestamp': String(nowSec),
      'x-lolly-signature': sig1,
      'x-lolly-nonce': 'nonce-001',
    },
    body: payload1,
  });
  assert.equal(replayRes.status, 409);
  const replayJson = (await replayRes.json()) as { error: { code: string } };
  assert.equal(replayJson.error.code, 'TRIGGER_REPLAY');

  // 2b. The nonce header is not signed, so the same signed message under another nonce, or none, is a replay too
  for (const nonce of ['nonce-001b', undefined]) {
    const renamed = await fetch(`${base}/api/v1/triggers/${triggerId}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-lolly-timestamp': String(nowSec),
        'x-lolly-signature': sig1,
        ...(nonce ? { 'x-lolly-nonce': nonce } : {}),
      },
      body: payload1,
    });
    assert.equal(renamed.status, 409, `nonce ${nonce}`);
    assert.equal(((await renamed.json()) as { error: { code: string } }).error.code, 'TRIGGER_REPLAY');
  }

  // 2c. A sender's own nonce still counts once, whatever message carries the nonce
  const payload1c = JSON.stringify({ inputs: { headline: 'Another message' } });
  const reusedNonce = await fetch(`${base}/api/v1/triggers/${triggerId}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-lolly-timestamp': String(nowSec),
      'x-lolly-signature': signPayload(secret1, nowSec, payload1c),
      'x-lolly-nonce': 'nonce-001',
    },
    body: payload1c,
  });
  assert.equal(reusedNonce.status, 409);

  // 3. Tampered body with valid timestamp -> 401 INVALID_SIGNATURE
  const tamperedRes = await fetch(`${base}/api/v1/triggers/${triggerId}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-lolly-timestamp': String(nowSec),
      'x-lolly-signature': sig1,
      'x-lolly-nonce': 'nonce-002',
    },
    body: JSON.stringify({ inputs: { headline: 'Tampered!' } }),
  });
  assert.equal(tamperedRes.status, 401);
  assert.equal(((await tamperedRes.json()) as { error: { code: string } }).error.code, 'TRIGGER_SIGNATURE_INVALID');

  // 4. Expired timestamp outside replayWindowSec -> 401 TRIGGER_TIMESTAMP_EXPIRED
  const expiredTs = nowSec - 1000;
  const expiredSig = signPayload(secret1, expiredTs, payload1);
  const expiredRes = await fetch(`${base}/api/v1/triggers/${triggerId}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-lolly-timestamp': String(expiredTs),
      'x-lolly-signature': expiredSig,
      'x-lolly-nonce': 'nonce-003',
    },
    body: payload1,
  });
  assert.equal(expiredRes.status, 401);
  assert.equal(((await expiredRes.json()) as { error: { code: string } }).error.code, 'TRIGGER_TIMESTAMP_EXPIRED');

  // 5. Rotate secret -> old secret fails 401, new secret succeeds 202
  const rotateRes = await fetch(`${base}/api/v1/triggers/${triggerId}/rotate-secret`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: adminCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: '{}',
  });
  assert.equal(rotateRes.status, 200);
  const rotated = (await rotateRes.json()) as { secret: string };
  assert.notEqual(rotated.secret, secret1);

  const payload2 = JSON.stringify({ inputs: { headline: 'Triggered Headline 2' } });
  const oldSecretAttempt = await fetch(`${base}/api/v1/triggers/${triggerId}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-lolly-timestamp': String(nowSec),
      'x-lolly-signature': signPayload(secret1, nowSec, payload2),
      'x-lolly-nonce': 'nonce-004',
    },
    body: payload2,
  });
  assert.equal(oldSecretAttempt.status, 401);

  const newSecretAttempt = await fetch(`${base}/api/v1/triggers/${triggerId}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      'x-lolly-timestamp': String(nowSec),
      'x-lolly-signature': signPayload(rotated.secret, nowSec, payload2),
      'x-lolly-nonce': 'nonce-005',
    },
    body: payload2,
  });
  assert.equal(newSecretAttempt.status, 202);
  assert.equal(((await newSecretAttempt.json()) as { editionNumber: number }).editionNumber, 2);

  // 6. Verify audit hash chain integrity and strict secret/PII redaction
  const auditEvents = await store.listAudit();
  const chainVerdict = verifyChain(auditEvents, null, auditMacKey);
  assert.equal(chainVerdict.ok, true, 'audit chain must verify cleanly');
  const firedEvents = auditEvents.filter((e) => e.action === 'trigger.fired');
  assert.equal(firedEvents.length, 2);
  const serializedAudit = JSON.stringify(auditEvents);
  assert.equal(serializedAudit.includes(secret1), false, 'audit log must never contain trigger secret 1');
  assert.equal(serializedAudit.includes(rotated.secret), false, 'audit log must never contain rotated trigger secret');
  assert.equal(serializedAudit.includes('admin@test'), false, 'audit log must never contain raw email addresses');
});

test('HTTPS and WebDAV delivery adapters emit ReleasePacketV1 sidecars and scoped service tokens reach campaigns but never triggers', async () => {
  const adminCookie = await login('admin@test');

  // 1. HTTPS + WebDAV companion .packet.json sidecar verification
  const packetBytes = new Uint8Array(Buffer.from(JSON.stringify({ schema: 'lolly/release-packet-v1', deliveryId: 'del_sidecar' })));
  const packetInput = { bytes: packetBytes, sha256: sha256Hex(packetBytes) };

  const httpsCalls: Array<{ name: string; contentType: string }> = [];
  const httpsDriver = createHttpsDeliveryProvider(
    { url: 'https://receiver.invalid/ingest' },
    'https-hmac-secret',
    (async (_url, init) => {
      assert.equal(init?.redirect, 'error');
      const hdrs = new Headers(init?.headers);
      const rawName = Buffer.from(hdrs.get('x-lolly-name') ?? '', 'base64url').toString('utf8');
      httpsCalls.push({ name: rawName, contentType: hdrs.get('content-type') ?? '' });
      return new Response(JSON.stringify({ id: `https_${httpsCalls.length}` }), { status: 200 });
    }) as typeof fetch,
    () => 1_700_000_000_000,
  );
  await httpsDriver.deliver({
    deliveryId: 'del_https_1',
    name: 'hero-banner',
    format: 'png',
    contentType: 'image/png',
    bytes: signedGreenPng,
    sha256: sha256Hex(signedGreenPng),
    packet: packetInput,
  });
  assert.equal(httpsCalls.length, 2);
  assert.equal(httpsCalls[0]!.contentType, 'image/png');
  assert.equal(httpsCalls[1]!.contentType, 'application/json');
  assert.ok(httpsCalls[1]!.name.endsWith('.packet.json'));

  const webdavUrls: string[] = [];
  const webdavBodies = new Map<string, Uint8Array>();
  const webdavDriver = createWebdavDeliveryProvider(
    { url: 'https://dav.invalid/remote.php/dav/files/bot/' },
    'bot:password123',
    (async (url, init) => {
      assert.equal(init?.redirect, 'error');
      const u = String(url);
      if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
        webdavUrls.push(u);
        const putBytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
        webdavBodies.set(u, putBytes);
        return new Response(null, { status: 201 });
      }
      const stored = webdavBodies.get(u);
      return stored
        ? new Response(Buffer.from(stored), { status: 200, headers: { 'content-length': String(stored.byteLength) } })
        : new Response(null, { status: 404 });
    }) as typeof fetch,
  );
  await webdavDriver.deliver({
    deliveryId: 'del_dav_1',
    name: 'hero-banner',
    format: 'png',
    contentType: 'image/png',
    bytes: signedGreenPng,
    sha256: sha256Hex(signedGreenPng),
    packet: packetInput,
  });
  assert.equal(webdavUrls.length, 2);
  assert.ok(webdavUrls[0]!.endsWith('.png'));
  assert.ok(webdavUrls[1]!.endsWith('.png.packet.json'));

  // 2. Scoped service token ('render') can create/read campaigns, while /api/v1/triggers refuses scoped tokens
  const mintRes = await fetch(`${base}/api/v1/tokens`, {
    method: 'POST',
    redirect: 'error',
    headers: { cookie: adminCookie, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      label: 'Campaign Automation Bot',
      role: 'automation',
      scopes: ['render', 'delivery', 'approvals.request'],
      ttlDays: 30,
    }),
  });
  assert.equal(mintRes.status, 201);
  const { token: svcToken } = (await mintRes.json()) as { token: string };

  const svcCampRes = await fetch(`${base}/api/v1/campaigns`, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${svcToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Bot Campaign', toolId: 'card', format: 'png' }),
  });
  assert.equal(svcCampRes.status, 201);

  const svcTrigRes = await fetch(`${base}/api/v1/triggers`, {
    redirect: 'error',
    headers: { authorization: `Bearer ${svcToken}` },
  });
  assert.equal(svcTrigRes.status, 403);
});

/** Campaign calls as one person, and a campaign with a settled render per locale. */
function campaignCaller(cookie: string) {
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/api/v1/campaigns${path}`, {
      method, redirect: 'error', headers: { cookie, 'content-type': 'application/json', origin: 'http://localhost' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = await res.json() as any;
    return { status: res.status, json, code: json.error?.code as string | undefined };
  };
  return {
    send,
    /** A new edition; every render it still needs is settled. Its cell keys by locale. */
    edition: async (campaignId: string, headline: string, over: Record<string, unknown> = {}): Promise<Record<string, string>> => {
      const made = await send('POST', `/${campaignId}/editions`, { inputs: { headline }, ...over });
      assert.equal(made.status, 202, JSON.stringify(made.json));
      const keys: Record<string, string> = {};
      for (const cell of made.json.cells as Array<{ cellKey: string; renderId: string; reusedFromEditionId: string | null; coordinates: { locale: string } }>) {
        keys[cell.coordinates.locale] = cell.cellKey;
        if (!cell.reusedFromEditionId) await settleRender(cell.renderId, signedGreenPng);
      }
      return keys;
    },
    campaign: async (name: string, over: Record<string, unknown> = {}): Promise<string> => {
      const made = await send('POST', '', { name, toolId: 'card', format: 'png', axes: { locale: ['de-DE', 'fr-FR'] }, ...over });
      assert.equal(made.status, 201, JSON.stringify(made.json));
      return made.json.campaign.id as string;
    },
    deliver: (campaignId: string, over: Record<string, unknown>) => send('POST', `/${campaignId}/deliveries`, { destinationId: 'archive', ...over }),
    approve: (campaignId: string, over: Record<string, unknown>) => send('POST', `/${campaignId}/slices/approve`, over),
  };
}

test('slice review holds campaign deliveries back once a slice exists, and a list of cells approves only those cells', async () => {
  const maker = campaignCaller(await login('maker@test'));
  const id = await maker.campaign('Held by review');
  const cells = await maker.edition(id, 'First look');

  // No chain and no slices: deliveries go out as they always have.
  assert.equal((await maker.deliver(id, { selector: { locale: 'de-DE' } })).status, 201);

  // One cell approved from a list, under a name. The other one is not covered.
  const hero = await maker.approve(id, { sliceKey: 'hero', cellKeys: [cells['fr-FR']] });
  assert.equal(hero.status, 200);
  assert.deepEqual([hero.json.sliceApproval.sliceKey, hero.json.sliceApproval.cellKeys], ['hero', [cells['fr-FR']]]);
  for (const over of [{}, { requireApprovedSlice: true }, { requireApprovedSlice: false }]) {
    assert.equal((await maker.deliver(id, { selector: { locale: 'de-DE' }, ...over })).code, 'SLICE_APPROVAL_REQUIRED');
  }
  assert.equal((await maker.deliver(id, {})).code, 'SLICE_APPROVAL_REQUIRED', 'every selected cell needs an approval');
  assert.equal((await maker.deliver(id, { selector: { locale: 'fr-FR' } })).status, 201);

  // A list without a name is not called '*', which is every cell.
  const listed = await maker.approve(id, { cellKeys: [cells['fr-FR']] });
  assert.match(listed.json.sliceApproval.sliceKey, /^cells-[0-9a-f]{16}$/);
  const starred = await maker.approve(id, { sliceKey: '*', cellKeys: [cells['fr-FR']] });
  assert.equal(starred.json.sliceApproval.sliceKey, listed.json.sliceApproval.sliceKey);
  assert.equal((await maker.deliver(id, { selector: { locale: 'de-DE' } })).code, 'SLICE_APPROVAL_REQUIRED');

  // The next edition keeps the approval of the cell that did not change, and
  // one that starts from nothing does not escape the review.
  await maker.edition(id, 'First look', { overrides: [{ match: { locale: 'de-DE' }, inputs: { headline: 'Zweiter Blick' } }] });
  assert.equal((await maker.deliver(id, { selector: { locale: 'fr-FR' } })).status, 201);
  assert.equal((await maker.deliver(id, { selector: { locale: 'de-DE' } })).code, 'SLICE_APPROVAL_REQUIRED');

  const all = await maker.approve(id, {});
  assert.deepEqual([all.status, all.json.sliceApproval.sliceKey], [200, '*']);
  assert.equal((await maker.deliver(id, {})).status, 201);
});

test('a campaign that names an approval chain is not delivered or signed off by its maker alone', async () => {
  const maker = campaignCaller(await login('maker@test'));
  const colleague = campaignCaller(await login('admin@test'));
  const reviewer = await login('reviewer@test');
  const act = (approvalId: string, action: 'approve' | 'reject') => fetch(`${base}/api/v1/approvals/${approvalId}/act`, {
    method: 'POST', redirect: 'error', headers: { cookie: reviewer, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ action, comment: 'Looked at every cell' }),
  });
  const id = await maker.campaign('Named chain', { approvalChain: 'slice-review' });
  const cells = await maker.edition(id, 'Ready for review');
  const german = { selector: { locale: 'de-DE' } };
  const french = { selector: { locale: 'fr-FR' } };

  assert.equal((await maker.deliver(id, german)).code, 'SLICE_APPROVAL_REQUIRED', 'before anyone asked for a review');
  assert.equal((await maker.approve(id, german)).code, 'SEPARATION_OF_DUTIES');
  assert.equal((await maker.approve(id, {})).code, 'SEPARATION_OF_DUTIES');

  // Through the chain, for a list of cells: approved for those cells only.
  const asked = await maker.approve(id, { sliceKey: 'hero', cellKeys: [cells['de-DE']], chainId: 'slice-review' });
  assert.equal(asked.status, 202);
  assert.equal((await maker.deliver(id, german)).code, 'SLICE_APPROVAL_REQUIRED', 'while the review is open');
  assert.equal((await act(asked.json.approvalId, 'approve')).status, 200);
  assert.equal((await maker.deliver(id, german)).status, 201);
  assert.equal((await maker.deliver(id, french)).code, 'SLICE_APPROVAL_REQUIRED');

  // Someone else who may approve still can, without the chain.
  assert.equal((await colleague.approve(id, french)).status, 200);
  assert.equal((await maker.deliver(id, french)).status, 201);
});

test('a slice a reviewer rejected stays held, in the next edition too, until it changes and is approved', async () => {
  const makerCookie = await login('maker@test');
  const maker = campaignCaller(makerCookie);
  const reviewer = await login('reviewer@test');
  const id = await maker.campaign('Refused once');
  const cells = await maker.edition(id, 'Too bold');
  const german = { selector: { locale: 'de-DE' } };
  assert.equal((await maker.approve(id, { selector: { locale: 'fr-FR' } })).status, 200, 'no chain, so the maker may sign off');
  const asked = await maker.approve(id, { ...german, chainId: 'slice-review' });
  const refused = await fetch(`${base}/api/v1/approvals/${asked.json.approvalId}/act`, {
    method: 'POST', redirect: 'error', headers: { cookie: reviewer, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ action: 'reject', comment: 'Tone it down' }),
  });
  assert.equal(refused.status, 200);

  // These cells went to a chain, so their maker does not sign them off, under this slice or another.
  assert.equal((await maker.approve(id, german)).code, 'SEPARATION_OF_DUTIES');
  assert.equal((await maker.approve(id, {})).code, 'SEPARATION_OF_DUTIES');
  assert.equal((await maker.deliver(id, german)).code, 'SLICE_APPROVAL_REQUIRED');
  // Nor does the refused slice's name go to other cells, which would lose the decision.
  const renamed = { selector: {}, sliceKey: 'locale=de-DE', cellKeys: [cells['fr-FR']] };
  assert.equal((await maker.approve(id, renamed)).code, 'SLICE_NAME_IN_USE');
  assert.equal((await maker.approve(id, { ...renamed, chainId: 'slice-review' })).code, 'SLICE_NAME_IN_USE');

  await maker.edition(id, 'Too bold');
  const again = await maker.send('GET', `/${id}`);
  assert.equal(again.json.campaign.sliceApprovals.find((s: { sliceKey: string }) => s.sliceKey === 'locale=de-DE')?.state, 'rejected');
  assert.equal((await maker.deliver(id, german)).code, 'SLICE_APPROVAL_REQUIRED');
  assert.equal((await maker.approve(id, german)).code, 'SEPARATION_OF_DUTIES');
  assert.equal((await maker.deliver(id, { selector: { locale: 'fr-FR' } })).status, 201, 'the approved slice carried over');

  // Changed cells are new work: the refusal ends, and they still need an approval.
  await maker.edition(id, 'Calmer now');
  assert.equal((await maker.deliver(id, german)).code, 'SLICE_APPROVAL_REQUIRED');
  assert.equal((await maker.approve(id, german)).code, 'SEPARATION_OF_DUTIES', 'they went to a chain before');
  // Asking again and withdrawing the request does not end the review either.
  const second = await maker.approve(id, { ...german, chainId: 'slice-review' });
  const withdrawn = await fetch(`${base}/api/v1/approvals/${second.json.approvalId}/withdraw`, {
    method: 'POST', redirect: 'error', headers: { cookie: makerCookie, 'content-type': 'application/json', origin: 'http://localhost' }, body: '{}',
  });
  assert.equal(withdrawn.status, 200);
  assert.equal((await maker.approve(id, german)).code, 'SEPARATION_OF_DUTIES');
  await maker.edition(id, 'Calmer now');
  assert.equal((await maker.deliver(id, german)).code, 'SLICE_APPROVAL_REQUIRED');
});

test('an approval of calendar slots that changed during the review settles as stale', async () => {
  const maker = campaignCaller(await login('maker@test'));
  const reviewer = await login('reviewer@test');
  const slot = (headline: string) => ({ cellKey: 'day-1', channel: 'bluesky', toolId: 'card', format: 'png', inputs: { headline } });
  const sync = (headline: string) => maker.send('POST', '/sync-calendar', { slug: 'swap-under-review', name: 'Swap', slots: [slot(headline)] });
  const act = async (approvalId: string) => assert.equal((await fetch(`${base}/api/v1/approvals/${approvalId}/act`, {
    method: 'POST', redirect: 'error', headers: { cookie: reviewer, 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ action: 'approve' }),
  })).status, 200);
  const made = await sync('Shown to the reviewer');
  assert.ok(made.status === 200 || made.status === 201, JSON.stringify(made.json));
  const id = made.json.campaign.id as string;
  const state = async () => (await maker.send('GET', `/${id}`)).json.campaign.sliceApprovals.map((s: { state: string }) => s.state);
  const ask = async () => (await maker.approve(id, { selector: { channel: 'bluesky' }, chainId: 'slice-review' })).json.approvalId as string;

  const first = await ask();
  await sync('Shown to the reviewer');
  await act(first);
  assert.deepEqual(await state(), ['approved'], 'a sync that changes nothing keeps the request as it was');

  const second = await ask();
  await sync('Swapped in afterwards');
  await act(second);
  assert.deepEqual(await state(), ['stale']);
  assert.equal((await maker.deliver(id, {})).code, 'SLICE_APPROVAL_REQUIRED');
});

test('a grant that denies approval.act on a chain stops an approval sent to the campaign, as it does on the approvals page', async () => {
  const maker = campaignCaller(await login('maker@test'));
  const cookie = await login('lead@test');
  const lead = campaignCaller(cookie);
  const id = await maker.campaign('Denied lead');
  await maker.edition(id, 'Ready for review');
  const german = { selector: { locale: 'de-DE' } };
  const asked = await maker.approve(id, { ...german, chainId: 'slice-review' });
  assert.equal(asked.status, 202);

  const me = (await store.listUsers()).find((u) => u.email === 'lead@test')!;
  const deny = { principal: `user:${me.id}`, action: 'approval.act', resource: 'chain:slice-review', effect: 'deny' as const };
  await store.putGrant(deny);
  try {
    const page = await fetch(`${base}/api/v1/approvals/${asked.json.approvalId}/act`, {
      method: 'POST', redirect: 'error', headers: { cookie, 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ action: 'approve' }),
    });
    assert.equal(page.status, 403);
    assert.equal((await lead.approve(id, german)).status, 403);
    assert.equal((await store.getApproval(asked.json.approvalId))?.state, 'in_review');
  } finally { await store.deleteGrant(deny); }
  assert.equal((await lead.approve(id, german)).json.sliceApproval.state, 'approved');
});
