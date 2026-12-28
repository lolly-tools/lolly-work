// SPDX-License-Identifier: MPL-2.0
/**
 * Unit and end-to-end verification of Content Calendar coordination and
 * governed social media publishing:
 *   - Bluesky, Mastodon, LinkedIn, and Discord delivery adapters (UTF-8 rich-text
 *     facets, alt-text fallback, checkpoint idempotency on retry, bounded 64 KiB
 *     responses, and DNS-pinned SSRF refusal of private addresses);
 *   - POST /api/v1/campaigns/sync-calendar, GET /api/v1/campaigns/calendar,
 *     PATCH /api/v1/campaigns/:id/cells/:cellKey, POST /api/v1/campaigns/:id/approvals,
 *     embargo enforcement, and cell publish state tracking;
 *   - POST /api/v1/destinations/:id/deliveries with x-lolly-editorial and
 *     scheduled ?deliverNotBefore= dispatch through DeliveryScheduler;
 *   - Enriched RFC 5545 .ics feed and the Console #/campaigns calendar view.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { ProviderEgressError } from '../server/src/catalog/providers/egress.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import {
  atUriToBlueskyPostUrl,
  buildBlueskyFacets,
  createBlueskyDeliveryProvider,
} from '../server/src/delivery/bluesky.ts';
import { createDiscordDeliveryProvider } from '../server/src/delivery/discord.ts';
import { createLinkedinDeliveryProvider, linkedinPostFeedUrl } from '../server/src/delivery/linkedin.ts';
import { createMastodonDeliveryProvider } from '../server/src/delivery/mastodon.ts';
import type { DeliveryScheduler } from '../server/src/delivery/scheduler.ts';
import type { DeliveryInput, DeliveryProgress } from '../server/src/delivery/types.ts';
import { randomId, sha256Hex } from '../server/src/lib/crypto.ts';
import { buildSigner } from '../server/src/render/c2pa-signer.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { readConsoleSource } from './console-source.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const engineSpec: string = '@lolly/engine';

const PUBLIC_DNS = async () => ['93.184.216.34'];
const PRIVATE_DNS = async () => ['10.0.0.42'];

function makeEditorialPacket(editorial: Record<string, unknown>) {
  const json = {
    schema: 'lolly/release-packet-v1',
    editorial,
  };
  const bytes = new Uint8Array(Buffer.from(JSON.stringify(json), 'utf8'));
  return { bytes, sha256: sha256Hex(bytes), json };
}

function makeSampleInput(
  overrides: Partial<DeliveryInput> & { editorial?: Record<string, unknown> } = {},
): DeliveryInput {
  const bytes = overrides.bytes ?? new Uint8Array(Buffer.from('lolly-social-sample-bytes', 'utf8'));
  const { editorial, ...rest } = overrides;
  return {
    deliveryId: 'del_social_sample_01',
    bytes,
    sha256: sha256Hex(bytes),
    name: 'Autumn Launch Card',
    format: 'png',
    contentType: 'image/png',
    ...(editorial ? { packet: makeEditorialPacket(editorial) } : {}),
    ...rest,
  };
}

test('Bluesky adapter computes UTF-8 rich-text facets, truncates to 300 graphemes, checkpoints retries, and refuses SSRF', async () => {
  // Multi-byte emoji + accented characters verify exact UTF-8 byte slicing
  const sampleText = 'Café 🚀 launch: https://lolly.tools/launch?utm_source=bsky #OpenSource #DesignSystem';
  const facets = buildBlueskyFacets(sampleText);
  const rawUtf8 = Buffer.from(sampleText, 'utf8');
  assert.equal(facets.length, 3);
  assert.equal(
    rawUtf8.subarray(facets[0]!.index.byteStart, facets[0]!.index.byteEnd).toString('utf8'),
    'https://lolly.tools/launch?utm_source=bsky',
  );
  assert.deepEqual(facets[0]!.features, [
    { $type: 'app.bsky.richtext.facet#link', uri: 'https://lolly.tools/launch?utm_source=bsky' },
  ]);
  assert.equal(
    rawUtf8.subarray(facets[1]!.index.byteStart, facets[1]!.index.byteEnd).toString('utf8'),
    '#OpenSource',
  );
  assert.deepEqual(facets[1]!.features, [
    { $type: 'app.bsky.richtext.facet#tag', tag: 'OpenSource' },
  ]);
  assert.equal(
    rawUtf8.subarray(facets[2]!.index.byteStart, facets[2]!.index.byteEnd).toString('utf8'),
    '#DesignSystem',
  );
  assert.equal(
    atUriToBlueskyPostUrl('at://did:plc:abc123xyz/app.bsky.feed.post/3k9xyz', 'brand.bsky.social'),
    'https://bsky.app/profile/brand.bsky.social/post/3k9xyz',
  );

  // Checkpoint resume: fail createRecord once after uploadBlob succeeds, then retry without re-uploading blob
  const calls: string[] = [];
  let failFirstRecord = true;
  let savedProgress: DeliveryProgress | undefined;
  let capturedRecordBody: Record<string, unknown> | undefined;

  const mockFetch: typeof fetch = async (inputUrl, init) => {
    const url = String(inputUrl);
    calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    if (url.endsWith('/xrpc/com.atproto.server.createSession')) {
      return new Response(
        JSON.stringify({ accessJwt: 'jwt-bsky-1', did: 'did:plc:lollybrand', handle: 'lolly.bsky.social' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/xrpc/com.atproto.repo.uploadBlob')) {
      return new Response(
        JSON.stringify({ blob: { $type: 'blob', ref: { $link: 'bafkrei123' }, mimeType: 'image/png', size: 25 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/xrpc/com.atproto.repo.createRecord')) {
      capturedRecordBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (failFirstRecord) {
        failFirstRecord = false;
        return new Response(JSON.stringify({ error: 'UpstreamTransient' }), { status: 502 });
      }
      return new Response(
        JSON.stringify({ uri: 'at://did:plc:lollybrand/app.bsky.feed.post/3lollypost1', cid: 'bafyreicid1' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const longCopy = `${'Launch update 🌟 '.repeat(25)}extra words beyond three hundred graphemes`;
  const provider = createBlueskyDeliveryProvider(
    { serviceUrl: 'https://bsky.social', handle: 'lolly.bsky.social' },
    JSON.stringify({ identifier: 'lolly.bsky.social', appPassword: 'app-pw-secret' }),
    mockFetch,
    { resolver: PUBLIC_DNS, now: () => new Date('2026-12-06T12:00:00.000Z') },
  );

  const attempt1 = makeSampleInput({
    editorial: {
      title: 'Release 1.2.5',
      postCopy: longCopy,
      altText: 'Green geometric release banner',
      utmUrl: 'https://lolly.tools/releases/1-2-5',
      hashtags: ['LollyWork', '#BrandOps'],
    },
    onProgress: (p) => { savedProgress = structuredClone(p); },
  });

  await assert.rejects(() => provider.deliver(attempt1), /createRecord failed \(502\)/);
  assert.ok(savedProgress?.blob, 'blob must be checkpointed before createRecord');
  assert.equal(savedProgress?.did, 'did:plc:lollybrand');
  assert.deepEqual(calls, [
    'POST /xrpc/com.atproto.server.createSession',
    'POST /xrpc/com.atproto.repo.uploadBlob',
    'POST /xrpc/com.atproto.repo.createRecord',
  ]);

  // Retry resumes from savedProgress: skips uploadBlob!
  const attempt2 = makeSampleInput({
    progress: savedProgress,
    editorial: {
      title: 'Release 1.2.5',
      postCopy: longCopy,
      altText: 'Green geometric release banner',
      utmUrl: 'https://lolly.tools/releases/1-2-5',
      hashtags: ['LollyWork', '#BrandOps'],
    },
    onProgress: (p) => { savedProgress = structuredClone(p); },
  });
  const receipt = await provider.deliver(attempt2);
  assert.equal(receipt.remoteId, 'at://did:plc:lollybrand/app.bsky.feed.post/3lollypost1');
  assert.equal(receipt.url, 'https://bsky.app/profile/lolly.bsky.social/post/3lollypost1');
  assert.equal(receipt.transformation, 'provider-managed');
  assert.deepEqual(calls.slice(3), [
    'POST /xrpc/com.atproto.server.createSession',
    'POST /xrpc/com.atproto.repo.createRecord',
  ]);

  const record = (capturedRecordBody?.record ?? {}) as {
    text: string;
    facets?: unknown[];
    embed?: { images?: Array<{ alt: string }> };
  };
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(record.text)];
  assert.ok(graphemes.length <= 300, `post text must be <= 300 graphemes, got ${graphemes.length}`);
  assert.equal(record.embed?.images?.[0]?.alt, 'Green geometric release banner');
  assert.ok((record.facets?.length ?? 0) >= 2, 'facets must include link and hashtag entries');

  // Third call with completed checkpoint makes zero HTTP calls
  const beforeCount = calls.length;
  const cachedReceipt = await provider.deliver(makeSampleInput({ progress: savedProgress }));
  assert.equal(cachedReceipt.url, 'https://bsky.app/profile/lolly.bsky.social/post/3lollypost1');
  assert.equal(calls.length, beforeCount);

  // Oversized > 64 KiB response body is refused
  const hugeProvider = createBlueskyDeliveryProvider(
    { serviceUrl: 'https://bsky.social' },
    'lolly.bsky.social:app-pw',
    async () => new Response('x'.repeat(70 * 1024), { status: 200 }),
    { resolver: PUBLIC_DNS },
  );
  await assert.rejects(() => hugeProvider.deliver(makeSampleInput()), /exceeds 65536 bytes/);

  // SSRF refusal: literal loopback IP and DNS-rebinding private IP
  const loopbackProvider = createBlueskyDeliveryProvider(
    { serviceUrl: 'https://127.0.0.1:8443' },
    'lolly.bsky.social:app-pw',
    mockFetch,
  );
  await assert.rejects(() => loopbackProvider.deliver(makeSampleInput()), (err: unknown) => err instanceof ProviderEgressError);

  const rebindProvider = createBlueskyDeliveryProvider(
    { serviceUrl: 'https://bsky.social' },
    'lolly.bsky.social:app-pw',
    mockFetch,
    { resolver: PRIVATE_DNS },
  );
  await assert.rejects(() => rebindProvider.deliver(makeSampleInput()), (err: unknown) => err instanceof ProviderEgressError);
});

test('Mastodon adapter handles 202 media processing poll, sends Idempotency-Key, checkpoints mediaId, and refuses SSRF', async () => {
  const calls: Array<{ method: string; path: string; idempotencyKey?: string | null }> = [];
  let mediaPolls = 0;
  let capturedFormDesc = '';
  let capturedStatusPayload: Record<string, unknown> | undefined;
  let checkpointed: DeliveryProgress | undefined;

  const mockFetch: typeof fetch = async (inputUrl, init) => {
    const u = new URL(String(inputUrl));
    const headers = new Headers(init?.headers);
    calls.push({ method: init?.method ?? 'GET', path: u.pathname, idempotencyKey: headers.get('idempotency-key') });

    if (u.pathname === '/api/v2/media' && init?.method === 'POST') {
      const form = await new Request(String(inputUrl), init).formData();
      capturedFormDesc = String(form.get('description') ?? '');
      return new Response(JSON.stringify({ id: 'media_991', url: null }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname === '/api/v1/media/media_991' && init?.method === 'GET') {
      mediaPolls++;
      if (mediaPolls === 1) {
        return new Response(null, { status: 206 });
      }
      return new Response(JSON.stringify({ id: 'media_991', url: 'https://files.mastodon.example/media_991.mp4' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname === '/api/v1/statuses' && init?.method === 'POST') {
      capturedStatusPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ id: 'status_777', url: 'https://mastodon.example/@lolly/status_777' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const provider = createMastodonDeliveryProvider(
    { instanceUrl: 'https://mastodon.example', visibility: 'unlisted', pollDelayMs: 0, pollAttempts: 4 },
    'masto-oauth-token-xyz',
    mockFetch,
    { resolver: PUBLIC_DNS },
  );

  const mp4Bytes = new Uint8Array(Buffer.from('fake-mp4-video-stream', 'utf8'));
  const receipt = await provider.deliver(
    makeSampleInput({
      deliveryId: 'del_masto_idem_42',
      bytes: mp4Bytes,
      sha256: sha256Hex(mp4Bytes),
      format: 'mp4',
      contentType: 'video/mp4',
      editorial: {
        postCopy: 'Shipping governed Mastodon video publishing today.',
        altText: 'Short product walkthrough clip',
        hashtags: ['Fediverse', 'OpenWeb'],
        utmUrl: 'https://lolly.tools/fediverse',
      },
      onProgress: (p) => { checkpointed = structuredClone(p); },
    }),
  );

  assert.equal(capturedFormDesc, 'Short product walkthrough clip');
  assert.equal(mediaPolls, 2);
  assert.equal(calls.find((c) => c.path === '/api/v1/statuses')?.idempotencyKey, 'del_masto_idem_42');
  assert.equal(capturedStatusPayload?.visibility, 'unlisted');
  assert.deepEqual(capturedStatusPayload?.media_ids, ['media_991']);
  assert.match(String(capturedStatusPayload?.status ?? ''), /#Fediverse/);
  assert.equal(receipt.remoteId, 'status_777');
  assert.equal(receipt.url, 'https://mastodon.example/@lolly/status_777');
  assert.equal(checkpointed?.mediaId, 'media_991');
  assert.equal(checkpointed?.statusId, 'status_777');

  // SSRF refusal for private IP target
  const ssrfMasto = createMastodonDeliveryProvider(
    { instanceUrl: 'https://mastodon.example' },
    'masto-oauth-token-xyz',
    mockFetch,
    { resolver: async () => ['169.254.169.254'] },
  );
  await assert.rejects(() => ssrfMasto.deliver(makeSampleInput()), (err: unknown) => err instanceof ProviderEgressError);
});

test('LinkedIn adapter supports OAuth refresh token exchange, image + PDF document uploads, checkpoint resume, and SSRF refusal', async () => {
  const requests: Array<{ method: string; url: string; headers: Headers; body?: unknown }> = [];
  let savedProgress: DeliveryProgress | undefined;
  let failPostOnce = true;

  const mockFetch: typeof fetch = async (inputUrl, init) => {
    const url = String(inputUrl);
    const headers = new Headers(init?.headers);
    requests.push({ method: init?.method ?? 'GET', url, headers, body: init?.body });

    if (url === 'https://www.linkedin.com/oauth/v2/accessToken') {
      return new Response(JSON.stringify({ access_token: 'li-fresh-access-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://api.linkedin.com/rest/documents?action=initializeUpload') {
      assert.equal(headers.get('linkedin-version'), '202611');
      assert.equal(headers.get('x-restli-protocol-version'), '2.0.0');
      return new Response(
        JSON.stringify({
          value: {
            uploadUrl: 'https://www.linkedin.com/dms-uploads/doc-upload-1',
            document: 'urn:li:document:doc98765',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://www.linkedin.com/dms-uploads/doc-upload-1' && init?.method === 'PUT') {
      return new Response('', { status: 201 });
    }
    if (url === 'https://api.linkedin.com/rest/posts' && init?.method === 'POST') {
      assert.equal(headers.get('linkedin-version'), '202611');
      assert.equal(headers.get('x-restli-protocol-version'), '2.0.0');
      if (failPostOnce) {
        failPostOnce = false;
        return new Response('gateway timeout', { status: 504 });
      }
      return new Response('', {
        status: 201,
        headers: { 'x-restli-id': 'urn:li:share:730000112233' },
      });
    }
    return new Response('unexpected', { status: 404 });
  };

  const provider = createLinkedinDeliveryProvider(
    { authorUrn: 'urn:li:organization:123456', visibility: 'PUBLIC' },
    JSON.stringify({
      clientId: 'byot-li-client',
      clientSecret: 'byot-li-secret',
      refreshToken: `li-refresh-${randomId(8)}`,
    }),
    mockFetch,
    { resolver: PUBLIC_DNS },
  );

  const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.7 governed carousel deck', 'utf8'));
  const attempt1 = makeSampleInput({
    bytes: pdfBytes,
    sha256: sha256Hex(pdfBytes),
    format: 'pdf',
    contentType: 'application/pdf',
    editorial: {
      title: 'Q4 Executive Carousel',
      postCopy: 'Download our Q4 architecture carousel.',
      hashtags: ['EnterpriseDesign', 'BrandGovernance'],
      utmUrl: 'https://lolly.tools/q4-deck',
    },
    onProgress: (p) => { savedProgress = structuredClone(p); },
  });

  await assert.rejects(() => provider.deliver(attempt1), /post publish failed \(504\)/);
  assert.equal(savedProgress?.assetUrn, 'urn:li:document:doc98765');

  // Retry uses cached in-memory OAuth token AND checkpointed assetUrn (skips initializeUpload + PUT)
  const beforeRetryCount = requests.length;
  const receipt = await provider.deliver({
    ...attempt1,
    progress: savedProgress,
  });
  assert.equal(requests.length - beforeRetryCount, 1, 'retry must only call POST /rest/posts');
  assert.equal(receipt.remoteId, 'urn:li:share:730000112233');
  assert.equal(receipt.url, linkedinPostFeedUrl('urn:li:share:730000112233'));
  assert.equal(receipt.transformation, 'provider-managed');

  // SSRF refusal if LinkedIn uploadUrl points at a private address
  const maliciousUploadProvider = createLinkedinDeliveryProvider(
    { authorUrn: 'urn:li:person:abc99' },
    'static-bearer-token',
    async (inputUrl) => {
      if (String(inputUrl).includes('initializeUpload')) {
        return new Response(
          JSON.stringify({
            value: {
              uploadUrl: 'https://192.168.1.25/internal-put',
              image: 'urn:li:image:img1',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', { status: 200 });
    },
    { resolver: PUBLIC_DNS },
  );
  await assert.rejects(
    () => maliciousUploadProvider.deliver(makeSampleInput()),
    (err: unknown) => err instanceof ProviderEgressError,
  );
});

test('Discord adapter posts multipart attachment + altText description to ?wait=true, checkpoints messageId, and validates webhook host', async () => {
  let postCount = 0;
  let capturedPayloadJson: Record<string, unknown> | undefined;
  let capturedUrl = '';
  let savedProgress: DeliveryProgress | undefined;

  const mockFetch: typeof fetch = async (inputUrl, init) => {
    postCount++;
    capturedUrl = String(inputUrl);
    const form = await new Request(String(inputUrl), init).formData();
    capturedPayloadJson = JSON.parse(String(form.get('payload_json') ?? '{}')) as Record<string, unknown>;
    const fileBlob = form.get('files[0]');
    assert.ok(fileBlob instanceof Blob);
    return new Response(JSON.stringify({ id: '129900112233445566' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const provider = createDiscordDeliveryProvider(
    { username: 'Lolly Release Bot' },
    'https://discord.com/api/webhooks/1122334455/secretWebhookToken_abc',
    mockFetch,
    { resolver: PUBLIC_DNS },
  );

  const input = makeSampleInput({
    editorial: {
      postCopy: '@everyone New community visual dropped! <@&1234>',
      altText: 'Community release announcement graphic',
      hashtags: ['Community'],
      utmUrl: 'https://lolly.tools/community',
    },
    onProgress: (p) => { savedProgress = structuredClone(p); },
  });

  const receipt = await provider.deliver(input);
  assert.equal(postCount, 1);
  assert.match(capturedUrl, /\?wait=true$/);
  assert.equal(capturedPayloadJson?.username, 'Lolly Release Bot');
  // The text goes as written, and no mention in the text calls anyone.
  assert.match(String(capturedPayloadJson?.content), /^@everyone New community/);
  assert.deepEqual(capturedPayloadJson?.allowed_mentions, { parse: [] });
  const attachments = capturedPayloadJson?.attachments as Array<Record<string, unknown>>;
  assert.equal(attachments?.[0]?.id, 0);
  assert.equal(attachments?.[0]?.description, 'Community release announcement graphic');
  assert.equal(receipt.remoteId, '129900112233445566');
  assert.equal(savedProgress?.messageId, '129900112233445566');

  // Retry with checkpointed messageId does not re-post
  const retryReceipt = await provider.deliver(makeSampleInput({ progress: savedProgress }));
  assert.equal(retryReceipt.remoteId, '129900112233445566');
  assert.equal(postCount, 1);

  // Reject non-Discord webhook hosts
  assert.throws(
    () => createDiscordDeliveryProvider({}, 'https://evil.example/api/webhooks/123/abc', mockFetch),
    /official Discord webhook URL/,
  );
});

let packDir = '';
let server: Server | undefined;
let base = '';
let currentClock = new Date('2026-12-06T10:00:00.000Z');
let signedCardPng: Uint8Array;
let scheduler: DeliveryScheduler | undefined;
const outboundCalls: Array<{ method: string; url: string; bodyText?: string }> = [];

before(async () => {
  const eng = (await import(engineSpec)) as {
    generateCaRoot: (o: object) => Promise<{ certDer: Uint8Array; pkcs8Der: Uint8Array }>;
    issueLeafCert: (o: object) => Promise<Uint8Array>;
    derToPem: (der: Uint8Array, label: string) => string;
    embedC2pa: (b: Uint8Array, f: string, o: object) => Promise<Uint8Array>;
  };
  const root = await eng.generateCaRoot({ commonName: 'Social Calendar Root', organization: 'Lolly Social Test', days: 3650 });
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
    email: 'social@test.invalid',
    organization: 'Lolly Social Test',
    days: 365,
  });
  const signer = await buildSigner(
    eng.derToPem(leaf, 'CERTIFICATE') + eng.derToPem(root.certDer, 'CERTIFICATE'),
    eng.derToPem(keyDer, 'PRIVATE KEY'),
    'Lolly Social Test',
  );
  const { Resvg } = await import('@resvg/resvg-js');
  const rawPng = new Uint8Array(
    new Resvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#30ba78"/></svg>')
      .render()
      .asPng(),
  );
  signedCardPng = await eng.embedC2pa(rawPng, 'png', {
    signer,
    title: 'social-card-v1',
    claimGenerator: 'Lolly Social Test',
  });

  packDir = await mkdtemp(join(tmpdir(), 'lw-social-calendar-'));
  await mkdir(join(packDir, 'catalog', 'tools'), { recursive: true });
  await mkdir(join(packDir, 'catalog', 'assets'), { recursive: true });
  await mkdir(join(packDir, 'tools', 'social-card'), { recursive: true });
  await writeFile(join(packDir, 'catalog', 'assets', 'index.json'), JSON.stringify({ version: 1, assets: [] }));
  await writeFile(join(packDir, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [{ id: 'social-card' }] }));
  await writeFile(
    join(packDir, 'tools', 'social-card', 'tool.json'),
    JSON.stringify({
      id: 'social-card',
      name: 'Social Card',
      version: '1.0.0',
      engineVersion: '^1.0.0',
      status: 'official',
      render: { width: 16, height: 16, formats: ['svg', 'png'] },
      inputs: [{ id: 'headline', label: 'Headline', type: 'text', default: 'Hello' }],
    }),
  );
  await writeFile(
    join(packDir, 'tools', 'social-card', 'template.html'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#30ba78"/></svg>',
  );
});

after(async () => {
  scheduler?.stop();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  if (packDir) await rm(packDir, { recursive: true, force: true });
});

test('End-to-end social calendar sync, PATCH slot invalidation, embargo gate, direct x-lolly-editorial scheduled delivery, and .ics enrichment', async () => {
  const store = createMemoryStore({
    grants: [
      { principal: 'group:marketing', action: 'approval.act', resource: '*', effect: 'allow' },
    ],
  });
  const blobs = createMemoryBlobStore();

  process.env.TEST_BSKY_CRED = 'brand.bsky.social:bsky-app-secret';
  process.env.TEST_LI_CRED = 'li-org-bearer-token';

  const config = parseConfig(
    JSON.stringify({
      instance: { name: 'Social Hub', baseUrl: 'http://localhost', pack: packDir },
      policy: { defaultAccessMode: 'open' },
      rateLimit: { enabled: false },
      dev: {
        enabled: true,
        users: [
          { email: 'lead@test', groups: ['owner', 'admin', 'marketing'] },
        ],
      },
      delivery: {
        maxBytes: 4 * 1024 * 1024,
        destinations: [
          {
            id: 'bsky-brand',
            kind: 'bluesky',
            label: 'Brand Bluesky',
            credentialRef: 'TEST_BSKY_CRED',
            enabled: true,
            groups: ['marketing'],
            formats: ['png', 'webp'],
            options: { serviceUrl: 'https://bsky.social', handle: 'brand.bsky.social' },
          },
          {
            id: 'linkedin-corp',
            kind: 'linkedin',
            label: 'Corporate LinkedIn',
            credentialRef: 'TEST_LI_CRED',
            enabled: true,
            groups: ['marketing'],
            formats: ['png', 'pdf'],
            options: { authorUrn: 'urn:li:organization:998877', visibility: 'PUBLIC' },
          },
        ],
      },
    }),
  );
  assert.equal(config.delivery.destinations[0]!.maxBytes, 1_000_000, 'bluesky defaults maxBytes to 1_000_000');

  let bskyPostCounter = 0;
  const mockUpstreamFetch: typeof fetch = async (inputUrl, init) => {
    const url = String(inputUrl);
    const bodyText = typeof init?.body === 'string'
      ? init.body
      : Buffer.isBuffer(init?.body)
        ? init.body.toString('utf8')
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : undefined;
    outboundCalls.push({ method: init?.method ?? 'GET', url, ...(bodyText ? { bodyText } : {}) });

    if (url === 'https://bsky.social/xrpc/com.atproto.server.createSession') {
      return new Response(
        JSON.stringify({ accessJwt: 'bsky-jwt', did: 'did:plc:brandorg', handle: 'brand.bsky.social' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://bsky.social/xrpc/com.atproto.repo.uploadBlob') {
      return new Response(
        JSON.stringify({ blob: { $type: 'blob', ref: { $link: 'bafkreicard' }, mimeType: 'image/png', size: signedCardPng.byteLength } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://bsky.social/xrpc/com.atproto.repo.createRecord') {
      bskyPostCounter++;
      return new Response(
        JSON.stringify({
          uri: `at://did:plc:brandorg/app.bsky.feed.post/rkey${bskyPostCounter}`,
          cid: `bafycid${bskyPostCounter}`,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://api.linkedin.com/rest/images?action=initializeUpload') {
      return new Response(
        JSON.stringify({
          value: {
            uploadUrl: 'https://www.linkedin.com/dms-uploads/img-1',
            image: 'urn:li:image:img555',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://www.linkedin.com/dms-uploads/img-1' && init?.method === 'PUT') {
      return new Response('', { status: 201 });
    }
    if (url === 'https://api.linkedin.com/rest/posts' && init?.method === 'POST') {
      return new Response('', {
        status: 201,
        headers: { 'x-restli-id': 'urn:li:share:88442211' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const app = buildApp({
    config,
    store,
    blobs,
    secrets: { session: 'social-session-secret-32-chars-min', link: 'social-link-secret-32-chars-minimum' },
    fetchImpl: mockUpstreamFetch,
    providerResolver: PUBLIC_DNS,
    now: () => currentClock,
    onDeliveryScheduler: (s) => { scheduler = s; },
    onRenderRunner: (r) => { r.kick = () => {}; },
  });

  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  base = `http://127.0.0.1:${addr.port}`;

  const loginRes = await fetch(`${base}/api/auth/dev?email=lead@test`, { redirect: 'manual' });
  const cookie = loginRes.headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
  const authedHeaders = { cookie, 'content-type': 'application/json', origin: 'http://localhost' };

  // 1. Sync calendar slots without queuing server-side render jobs
  const sync1Res = await fetch(`${base}/api/v1/campaigns/sync-calendar`, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      name: 'Winter Launch Social',
      slug: 'winter-launch-social',
      slots: [
        {
          cellKey: 'bsky-day1',
          toolId: 'social-card',
          format: 'png',
          coordinates: { channel: 'bluesky', locale: 'en-US' },
          inputs: { headline: 'Day 1 on Bluesky' },
          publishAt: '2026-12-08T14:00:00.000Z',
          embargoUntil: '2026-12-08T12:00:00.000Z',
          expiresAt: '2027-01-08T00:00:00.000Z',
          timezone: 'Europe/Berlin',
          scheduleStatus: 'ready',
          destinationId: 'bsky-brand',
          assignee: 'lead@test',
          editorial: {
            title: 'Bluesky Kickoff',
            postCopy: 'Launching Lolly 1.2.5 social coordination!',
            altText: 'Teal card reading Day 1 on Bluesky',
            ctaLabel: 'Read notes',
            utmUrl: 'https://lolly.tools/blog/1-2-5?utm_source=bluesky',
            hashtags: ['#LollyWork', 'DesignOps'],
          },
        },
        {
          cellKey: 'li-day2',
          toolId: 'social-card',
          format: 'png',
          coordinates: { channel: 'linkedin', locale: 'en-US' },
          inputs: { headline: 'Day 2 on LinkedIn' },
          publishAt: '2026-12-09T09:00:00.000Z',
          timezone: 'America/New_York',
          scheduleStatus: 'planned',
          destinationId: 'linkedin-corp',
          editorial: {
            title: 'LinkedIn Announcement',
            postCopy: 'Governed social publishing for brand teams.',
            altText: 'Corporate announcement card',
            hashtags: ['BrandGovernance'],
          },
        },
      ],
    }),
  });
  assert.equal(sync1Res.status, 201, await sync1Res.clone().text());
  const sync1 = (await sync1Res.json()) as {
    campaign: { id: string; editionId: string; editionNumber: number };
    items: Array<{ cellKey: string; renderId: string | null; scheduleStatus: string; approvalState: string }>;
  };
  const campaignId = sync1.campaign.id;
  const editionId = sync1.campaign.editionId;
  assert.equal(sync1.campaign.editionNumber, 1);
  assert.equal(sync1.items.length, 2);
  assert.equal(sync1.items[0]!.renderId, null, 'sync-calendar must not submit durable renders');

  // 2. Approve Bluesky slice via the POST /api/v1/campaigns/:id/approvals alias
  const approveRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/approvals`, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      selector: { channel: 'bluesky' },
      comment: 'Bluesky copy approved',
    }),
  });
  assert.equal(approveRes.status, 200, await approveRes.clone().text());

  // 3. Query GET /api/v1/campaigns/calendar with channel filter
  const calListRes = await fetch(`${base}/api/v1/campaigns/calendar?campaignId=${campaignId}&channel=bluesky`, {
    headers: { cookie },
  });
  assert.equal(calListRes.status, 200);
  const calList = (await calListRes.json()) as {
    items: Array<{ cellKey: string; approvalState: string; channel: string; editorial: { hashtags?: string[] } }>;
    campaigns: Array<{ id: string; name: string }>;
  };
  assert.equal(calList.items.length, 1);
  assert.equal(calList.items[0]!.cellKey, 'bsky-day1');
  assert.equal(calList.items[0]!.approvalState, 'approved');
  assert.deepEqual(calList.items[0]!.editorial.hashtags, ['#LollyWork', '#DesignOps']);
  assert.equal(calList.campaigns.length, 1);

  // 4. PATCH validation: embargo after publishAt and credentialed utmUrl are refused
  const badEmbargoRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/cells/bsky-day1`, {
    method: 'PATCH',
    headers: authedHeaders,
    body: JSON.stringify({ embargoUntil: '2026-12-08T18:00:00.000Z' }),
  });
  assert.equal(badEmbargoRes.status, 400);

  const badUtmRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/cells/bsky-day1`, {
    method: 'PATCH',
    headers: authedHeaders,
    body: JSON.stringify({ editorial: { utmUrl: 'https://user:pass@lolly.tools/leak' } }),
  });
  assert.equal(badUtmRes.status, 400);

  // 5. PATCH postCopy on an approved cell transitions covering slice approval to 'stale'
  const patchCopyRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/cells/bsky-day1`, {
    method: 'PATCH',
    headers: authedHeaders,
    body: JSON.stringify({
      editorial: {
        postCopy: 'Updated copy: Lolly 1.2.5 social calendar is live!',
      },
    }),
  });
  assert.equal(patchCopyRes.status, 200, await patchCopyRes.clone().text());
  const patched = (await patchCopyRes.json()) as {
    cell: { approvalState: string; editorial: { postCopy: string; title: string } };
    invalidatedSlices: string[];
  };
  assert.deepEqual(patched.invalidatedSlices, ['channel=bluesky']);
  assert.equal(patched.cell.approvalState, 'stale');
  assert.equal(patched.cell.editorial.title, 'Bluesky Kickoff', 'unpatched editorial fields are preserved');

  // Re-approve Bluesky slice and attach a succeeded render to bsky-day1, then re-sync to verify preservation
  await fetch(`${base}/api/v1/campaigns/${campaignId}/slices/approve`, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({ selector: { channel: 'bluesky' } }),
  });

  const submitRenderRes = await fetch(`${base}/api/v1/renders`, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({ toolId: 'social-card', format: 'png', inputs: { headline: 'Day 1 on Bluesky' } }),
  });
  assert.equal(submitRenderRes.status, 202);
  const submittedRender = (await submitRenderRes.json()) as { id: string };
  const claimed = await store.claimRender(30_000);
  assert.ok(claimed && claimed.id === submittedRender.id);
  const renderRef = `renders/${claimed.id}/output.png`;
  await blobs.put(renderRef, Buffer.from(signedCardPng), 'image/png');
  const settledOk = await store.settleRender(claimed.id, claimed.leaseToken!, {
    state: 'succeeded',
    output: {
      name: 'default',
      ref: renderRef,
      mime: 'image/png',
      size: signedCardPng.byteLength,
      sha256: sha256Hex(signedCardPng),
      cacheKey: `key-${claimed.id}`,
    },
  });
  assert.equal(settledOk, true);
  const storedCell = await store.getCampaignCell(editionId, 'bsky-day1');
  assert.ok(storedCell);
  await store.putCampaignCell({ ...storedCell, renderId: claimed.id });

  // Re-sync with unchanged bsky-day1 and updated li-day2 -> bsky-day1 keeps renderId and 'approved' slice!
  const sync2Res = await fetch(`${base}/api/v1/campaigns/sync-calendar`, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      campaignId,
      name: 'Winter Launch Social',
      slots: [
        {
          cellKey: 'bsky-day1',
          toolId: 'social-card',
          format: 'png',
          coordinates: { channel: 'bluesky', locale: 'en-US' },
          inputs: { headline: 'Day 1 on Bluesky' },
          publishAt: '2026-12-08T14:00:00.000Z',
          embargoUntil: '2026-12-08T12:00:00.000Z',
          expiresAt: '2027-01-08T00:00:00.000Z',
          timezone: 'Europe/Berlin',
          scheduleStatus: 'approved',
          destinationId: 'bsky-brand',
          assignee: 'lead@test',
          editorial: {
            title: 'Bluesky Kickoff',
            postCopy: 'Updated copy: Lolly 1.2.5 social calendar is live!',
            altText: 'Teal card reading Day 1 on Bluesky',
            ctaLabel: 'Read notes',
            utmUrl: 'https://lolly.tools/blog/1-2-5?utm_source=bluesky',
            hashtags: ['#LollyWork', '#DesignOps'],
          },
        },
        {
          cellKey: 'li-day2',
          toolId: 'social-card',
          format: 'png',
          coordinates: { channel: 'linkedin', locale: 'en-US' },
          inputs: { headline: 'Day 2 on LinkedIn Revised' },
          publishAt: '2026-12-09T09:00:00.000Z',
          scheduleStatus: 'withdrawn',
          destinationId: 'linkedin-corp',
          editorial: {
            title: 'LinkedIn Revised',
            postCopy: 'Updated LinkedIn slot.',
          },
        },
      ],
    }),
  });
  assert.equal(sync2Res.status, 200, await sync2Res.clone().text());
  const sync2 = (await sync2Res.json()) as {
    items: Array<{ cellKey: string; renderId: string | null; approvalState: string }>;
  };
  const bskyAfterSync2 = sync2.items.find((i) => i.cellKey === 'bsky-day1')!;
  assert.equal(bskyAfterSync2.renderId, claimed.id);
  assert.equal(bskyAfterSync2.approvalState, 'approved');

  // 6. Campaign delivery embargo enforcement + useCellSchedule queued delivery
  // Immediate delivery at 2026-12-06T10:00Z (< embargoUntil 2026-12-08T12:00Z) must fail 409 EMBARGO_ACTIVE
  const embargoBlockedRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/deliveries`, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      destinationId: 'bsky-brand',
      cellKeys: ['bsky-day1'],
    }),
  });
  assert.equal(embargoBlockedRes.status, 409);
  const embargoErr = (await embargoBlockedRes.json()) as { error?: { code?: string } };
  assert.equal(embargoErr.error?.code, 'EMBARGO_ACTIVE');

  // Queuing with useCellSchedule: true sets deliverNotBefore = cell.publishAt (2026-12-08T14:00Z >= embargoUntil)
  const scheduledCampDelRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/deliveries`, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({
      destinationId: 'bsky-brand',
      cellKeys: ['bsky-day1'],
      useCellSchedule: true,
      requireApprovedSlice: true,
    }),
  });
  assert.equal(scheduledCampDelRes.status, 202, await scheduledCampDelRes.clone().text());
  const cellWhileScheduled = await store.getCampaignCell(editionId, 'bsky-day1');
  assert.equal(cellWhileScheduled?.scheduleStatus, 'scheduled');

  // 7. Check enriched .ics calendar feed (CONFIRMED for scheduled, CANCELLED for withdrawn, copy + hashtags + assignee)
  const calTokenRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/calendar-token`, {
    method: 'POST',
    headers: authedHeaders,
    body: JSON.stringify({ rotate: false }),
  });
  assert.equal(calTokenRes.status, 200);
  const { token: calToken } = (await calTokenRes.json()) as { token: string };
  const icsRes = await fetch(`${base}/api/v1/campaigns/${campaignId}/calendar.ics?token=${encodeURIComponent(calToken)}`);
  assert.equal(icsRes.status, 200);
  const rawIcs = await icsRes.text();
  for (const line of rawIcs.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `ICS line exceeds 75 bytes: ${line}`);
  }
  const unfoldedIcs = rawIcs.replace(/\r\n[ \t]/g, '');
  assert.match(unfoldedIcs, /STATUS:CONFIRMED/);
  assert.match(unfoldedIcs, /STATUS:CANCELLED/);
  assert.match(unfoldedIcs, /Assignee: lead@test/);
  assert.match(unfoldedIcs, /Destination: bsky-brand/);
  assert.match(unfoldedIcs, /#LollyWork #DesignOps/);
  assert.match(unfoldedIcs, /https:\/\/lolly\.tools\/blog\/1-2-5\?utm_source=bluesky/);

  // 8. Direct destination delivery with x-lolly-editorial + ?deliverNotBefore=
  // Secret-like keys inside x-lolly-editorial are rejected
  const badEditorialHeader = Buffer.from(
    JSON.stringify({ postCopy: 'Hello', apiKey: 'leaked-secret' }),
    'utf8',
  ).toString('base64url');
  const rejectedDirectRes = await fetch(
    `${base}/api/v1/destinations/linkedin-corp/deliveries?name=DirectCard&format=png`,
    {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://localhost',
        'content-type': 'image/png',
        'x-lolly-editorial': badEditorialHeader,
      },
      body: Buffer.from(signedCardPng),
    },
  );
  assert.equal(rejectedDirectRes.status, 400);

  // Valid scheduled direct delivery to LinkedIn
  const validEditorialHeader = Buffer.from(
    JSON.stringify({
      title: 'Direct LinkedIn Launch',
      postCopy: 'Scheduled direct export from Lolly shell.',
      altText: 'Green signed Lolly card',
      ctaLabel: 'Explore',
      utmUrl: 'https://lolly.tools/direct',
      hashtags: ['LollyDirect', 'C2PA'],
      channel: 'linkedin',
      publishAt: '2026-12-08T15:00:00.000Z',
      timezone: 'UTC',
    }),
    'utf8',
  ).toString('base64url');

  const directSchedRes = await fetch(
    `${base}/api/v1/destinations/linkedin-corp/deliveries?name=DirectCard&format=png&deliverNotBefore=${encodeURIComponent('2026-12-08T15:00:00.000Z')}`,
    {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://localhost',
        'content-type': 'image/png',
        'idempotency-key': 'direct-sched-li-01',
        'x-lolly-editorial': validEditorialHeader,
      },
      body: Buffer.from(signedCardPng),
    },
  );
  assert.equal(directSchedRes.status, 202, await directSchedRes.clone().text());
  const directQueued = (await directSchedRes.json()) as { id: string; state: string; packetSha256: string | null };
  assert.equal(directQueued.state, 'queued');
  assert.ok(directQueued.packetSha256, 'direct delivery with x-lolly-editorial must persist ReleasePacketV1 sidecar');
  const storedPacketBlob = await blobs.get(`deliveries/${directQueued.id}/packet.json`);
  assert.ok(storedPacketBlob, 'packet.json blob must exist in BlobStore');

  // Before due time, scheduler dispatches nothing
  assert.ok(scheduler);
  const earlyTick = await scheduler.tick();
  assert.equal(earlyTick.checked, 0);

  // Advance clock past both 2026-12-08T14:00Z and 2026-12-08T15:00Z -> scheduler dispatches both!
  currentClock = new Date('2026-12-08T15:05:00.000Z');
  const dueTick = await scheduler.tick();
  assert.equal(dueTick.checked, 2);
  assert.equal(dueTick.delivered, 2);

  // Verify Bluesky campaign cell transitioned to 'published' with publishedUrl, publishedAt, and lastDeliveryId
  const calAfterPublish = (await (
    await fetch(`${base}/api/v1/campaigns/calendar?campaignId=${campaignId}&status=published`, {
      headers: { cookie },
    })
  ).json()) as {
    items: Array<{
      cellKey: string;
      scheduleStatus: string;
      publishedUrl: string | null;
      publishedAt: string | null;
      lastDeliveryId: string | null;
      deliveryState: string | null;
    }>;
  };
  assert.equal(calAfterPublish.items.length, 1);
  assert.equal(calAfterPublish.items[0]!.cellKey, 'bsky-day1');
  assert.equal(calAfterPublish.items[0]!.scheduleStatus, 'published');
  assert.equal(calAfterPublish.items[0]!.deliveryState, 'delivered');
  assert.equal(calAfterPublish.items[0]!.publishedUrl, 'https://bsky.app/profile/brand.bsky.social/post/rkey1');
  assert.equal(calAfterPublish.items[0]!.publishedAt, '2026-12-08T15:05:00.000Z');
  assert.ok(calAfterPublish.items[0]!.lastDeliveryId);

  // Verify LinkedIn direct delivery received the editorial commentary + altText from ReleasePacketV1
  const liPostCall = outboundCalls.find((c) => c.url === 'https://api.linkedin.com/rest/posts');
  assert.ok(liPostCall?.bodyText);
  const liPostPayload = JSON.parse(liPostCall.bodyText) as {
    commentary: string;
    content: { media: { id: string; altText: string } };
  };
  assert.match(liPostPayload.commentary, /Scheduled direct export from Lolly shell\./);
  assert.match(liPostPayload.commentary, /\{hashtag\|\\#\|LollyDirect\} \{hashtag\|\\#\|C2PA\}/);
  assert.equal(liPostPayload.content.media.id, 'urn:li:image:img555');
  assert.equal(liPostPayload.content.media.altText, 'Green signed Lolly card');
});

test('Console #/campaigns view renders grouped slots, badges, .ics token minting, and Dispatch due action', async () => {
  const consoleSource = readConsoleSource()
    .replace(/^import .*;$/gm, '')
    .replace(/\nboot\(\);\s*$/, '');
  const dom = new JSDOM('<div id="app"></div><div id="live"></div><div id="tip"></div>', {
    url: 'https://work.test/admin#/campaigns',
    runScripts: 'outside-only',
  });
  try {
    const w = dom.window;
    w.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
    w.eval(
      `${consoleSource}\nwindow.testCampaigns = { viewCampaigns, consoleNavigation, setSession: (s) => { session = s; } };`,
    );
    w.testCampaigns.setSession({
      console: {
        views: { campaigns: true, projects: true, approvals: true },
        actions: ['delivery.create'],
      },
    });

    const nav = w.testCampaigns.consoleNavigation('campaigns');
    w.document.body.append(nav);
    assert.equal(nav.querySelector('[aria-current="page"]')?.textContent, 'Campaigns');

    const apiCalls: string[] = [];
    w.fetch = async (url: string, init?: RequestInit) => {
      apiCalls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.startsWith('/api/v1/campaigns/calendar')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            campaigns: [{ id: 'cmp_1', name: 'Autumn Social', slug: 'autumn-social', latestEdition: 1 }],
            items: [
              {
                id: 'ccl_1',
                campaignId: 'cmp_1',
                campaignName: 'Autumn Social',
                cellKey: 'bsky-1',
                toolId: 'social-card',
                format: 'png',
                title: 'Bluesky Launch Post',
                channel: 'bluesky',
                scheduleStatus: 'published',
                approvalState: 'approved',
                publishAt: '2026-12-08T14:00:00.000Z',
                timezone: 'UTC',
                publishedUrl: 'https://bsky.app/profile/brand.bsky.social/post/rkey1',
                results: { likes: 1, comments: 0, shares: 12, checkedAt: '2026-12-09T14:00:00.000Z' },
                editorial: {
                  postCopy: 'Shipping end-to-end social coordination!',
                  hashtags: ['#LollyWork'],
                  utmUrl: 'https://lolly.tools/social',
                  ctaLabel: 'Learn more',
                },
              },
            ],
          }),
        };
      }
      if (url === '/api/v1/campaigns/cmp_1/calendar-token' && init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            campaignId: 'cmp_1',
            calendarRev: 1,
            token: 'cal_tok_123',
            url: 'https://work.test/api/v1/campaigns/cmp_1/calendar.ics?token=cal_tok_123',
          }),
        };
      }
      if (url === '/api/v1/deliveries/dispatch-due' && init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ checked: 1, delivered: 1, failed: 0, deliveries: [] }),
        };
      }
      return { ok: false, status: 404, statusText: 'Not Found', json: async () => null };
    };

    const main = w.document.getElementById('app');
    await w.testCampaigns.viewCampaigns(main, new w.URLSearchParams());

    assert.equal(main.querySelector('h1')?.textContent, 'Campaigns');
    assert.match(main.textContent, /Bluesky Launch Post/);
    assert.match(main.textContent, /Shipping end-to-end social coordination!/);
    assert.match(main.textContent, /Approved slice/);
    assert.equal(main.querySelector('.cal-results')?.textContent, '1 like · 0 comments · 12 shares');
    assert.equal(main.querySelector('.cal-compare'), null, 'one channel has nothing to compare');
    assert.equal(
      main.querySelector('a[href="https://bsky.app/profile/brand.bsky.social/post/rkey1"]')?.textContent,
      'Published post ↗',
    );

    const buttons = [...main.querySelectorAll('button')] as Array<{ textContent?: string | null; click: () => void }>;
    const feedBtn = buttons.find((b) => b.textContent === 'Get .ics link');
    assert.ok(feedBtn, 'Get .ics link button is rendered');
    feedBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const feedInput = main.querySelector('input[aria-label="Calendar subscription URL"]') as { value?: string } | null;
    assert.equal(feedInput?.value, 'https://work.test/api/v1/campaigns/cmp_1/calendar.ics?token=cal_tok_123');

    const dispatchBtn = [...main.querySelectorAll('button')].find(
      (b: { textContent?: string | null }) => b.textContent === 'Dispatch due',
    ) as { click: () => void } | undefined;
    assert.ok(dispatchBtn, 'Dispatch due button is rendered');
    dispatchBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(apiCalls.includes('POST /api/v1/deliveries/dispatch-due'));
  } finally {
    dom.window.close();
  }
});
