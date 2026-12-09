// SPDX-License-Identifier: MPL-2.0
/**
 * Issue #455 regression suite:
 * - PACK_MODIFIED_AFTER_SIGNING naming exact modified/added/missing files and hashes
 * - Guard against unreferenced files injected into catalog/assets/ before index.json changes
 * - Startup / setup diagnostics surfacing PACK_MODIFIED_AFTER_SIGNING immediately
 * - Distinct PUBLICATION_REJECTED quoting accepted vs source generation and digest
 * - Monotonic `lw catalog accept --reset` and `POST /api/v1/catalog/publication/accept`
 * - YunoHost `lollywork_seed_pack` marking signed release packs read-only
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync, webcrypto } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';

import { buildApp } from '../server/src/api/app.ts';
import { deriveAuditMacKey, verifyChain } from '../server/src/audit/chain.ts';
import { runCatalogAcceptCommand } from '../server/src/catalog/accept-cli.ts';
import { catalogPublication, CatalogPublicationError } from '../server/src/catalog/publication.ts';
import { completeToolFileDigests, createCatalogSigning, toolDirectoryDigests } from '../server/src/catalog/signing.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { mintSessionCookie } from '../server/src/iam/sessions.ts';
import { sha256Hex } from '../server/src/lib/crypto.ts';
import { assessSetup } from '../server/src/setup/checks.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const engineSpecifier: string = '@lolly/engine';
const { CATALOG_SIG_ALG, jwkThumbprint, signCatalogEnvelope, verifyCatalogEnvelope, importSpkiOrJwkPublicKey } = await import(engineSpecifier) as {
  CATALOG_SIG_ALG: string;
  jwkThumbprint(key: webcrypto.JsonWebKey): Promise<string>;
  signCatalogEnvelope(envelope: Record<string, unknown>, key: webcrypto.CryptoKey): Promise<Record<string, unknown> & { signature: string }>;
  verifyCatalogEnvelope(envelope: unknown, bytes: Uint8Array, key: webcrypto.CryptoKey): Promise<{ ok: boolean }>;
  importSpkiOrJwkPublicKey(material: string): Promise<webcrypto.CryptoKey>;
};

async function put(root: string, rel: string, bytes: Uint8Array | string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), bytes);
}

function sriSha256(bytes: Uint8Array | string): string {
  return 'sha256-' + Buffer.from(sha256Hex(bytes), 'hex').toString('base64');
}

async function createSignedPackFixture(t: TestContext, seq = 6) {
  const pack = await mkdtemp(join(tmpdir(), 'lw-signed-pack-455-'));
  t.after(async () => {
    await chmod(pack, 0o755).catch(() => {});
    await rm(pack, { recursive: true, force: true });
  });

  const manifest = {
    id: 'contrast-check',
    name: 'Contrast Check',
    version: '1.0.0',
    engineVersion: '^1.0.0',
    status: 'official',
    inputs: [{ id: 'fg', type: 'text', label: 'Foreground', default: '#000000' }],
    hooks: { onInit: true },
    render: { width: 100, height: 100, formats: ['svg'] },
  };
  const templateBytes = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>';
  const hooksBytes = '({ onInit() { return {}; } })';
  const logoBytes = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>';
  const toolIndexBytes = Buffer.from(JSON.stringify({ version: 1, tools: [manifest] }));
  const slimIndexBytes = Buffer.from(JSON.stringify({ version: 1, tools: [{ id: 'contrast-check', name: 'Contrast Check' }] }));
  const assetIndexBytes = Buffer.from(JSON.stringify({
    version: 1,
    brandTokens: null,
    assets: [
      {
        id: 'starter/logo',
        type: 'vector',
        formats: [{ format: 'svg', url: '/catalog/assets/logo.svg', checksum: sriSha256(logoBytes) }],
      },
    ],
  }));

  await put(pack, 'tools/contrast-check/tool.json', JSON.stringify(manifest));
  await put(pack, 'tools/contrast-check/template.html', templateBytes);
  await put(pack, 'tools/contrast-check/hooks.js', hooksBytes);
  await put(pack, 'catalog/tools/index.json', toolIndexBytes);
  await put(pack, 'catalog/tools/index.slim.json', slimIndexBytes);
  await put(pack, 'catalog/assets/logo.svg', logoBytes);
  await put(pack, 'catalog/assets/logo.svg.gz', gzipSync(Buffer.from(logoBytes)));
  await put(pack, 'catalog/assets/logo.svg.br', brotliCompressSync(Buffer.from(logoBytes)));
  await put(pack, 'catalog/assets/index.json', assetIndexBytes);
  await put(pack, `catalog/assets/index.${sha256Hex(assetIndexBytes).slice(0, 16)}.json`, assetIndexBytes);

  const publisherKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publisherPublicJwk = { ...publisherKeys.publicKey.export({ format: 'jwk' }) } as Record<string, unknown>;
  const publisherPrivateKey = await webcrypto.subtle.importKey(
    'jwk',
    publisherKeys.privateKey.export({ format: 'jwk' }),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );

  const instanceKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const instanceSigningMaterial = JSON.stringify(instanceKeys.privateKey.export({ format: 'jwk' }));
  const instancePublicMaterial = JSON.stringify(instanceKeys.publicKey.export({ format: 'jwk' }));

  const files = await completeToolFileDigests(pack);
  const envelope = await signCatalogEnvelope({
    alg: CATALOG_SIG_ALG,
    keyId: await jwkThumbprint(publisherPublicJwk as webcrypto.JsonWebKey),
    signedAt: '2026-12-06T22:00:00Z',
    seq,
    indexHash: sha256Hex(toolIndexBytes),
    assetIndexHash: sha256Hex(assetIndexBytes),
    slimHash: sha256Hex(slimIndexBytes),
    files,
    toolDirs: toolDirectoryDigests(files),
  }, publisherPrivateKey);
  const envelopeBytes = Buffer.from(JSON.stringify(envelope));
  await put(pack, 'catalog/tools/index.sig.json', envelopeBytes);

  return {
    pack,
    publisherPublicJwk,
    instanceSigningMaterial,
    instancePublicMaterial,
    toolIndexBytes,
    slimIndexBytes,
    assetIndexBytes,
    logoBytes,
    hooksBytes,
    envelopeBytes,
  };
}

async function listen(t: TestContext, server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

test('catalogPublication verifies pristine signed packs and reports PACK_MODIFIED_AFTER_SIGNING with exact file and hashes on any mutation', async t => {
  const f = await createSignedPackFixture(t, 6);
  const pristine = await catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null });
  assert.equal(pristine.generation, 6);
  assert.match(pristine.digest, /^[0-9a-f]{64}$/);

  // 1. Unreferenced file injected into catalog/assets/ BEFORE index.json is touched.
  const injectedBytes = '<svg>eo2027-logo</svg>';
  await put(f.pack, 'catalog/assets/eo2027/logo.svg', injectedBytes);
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => {
      assert.ok(err instanceof CatalogPublicationError);
      assert.equal(err.code, 'PACK_MODIFIED_AFTER_SIGNING');
      assert.equal(err.status, 503);
      assert.match(err.message, /catalog\/assets\/eo2027\/logo\.svg/);
      assert.match(err.message, new RegExp(`signed absent, actual ${sha256Hex(injectedBytes).slice(0, 16)}`));
      assert.equal(err.detail?.file, 'catalog/assets/eo2027/logo.svg');
      return true;
    },
  );
  await rm(join(f.pack, 'catalog/assets/eo2027'), { recursive: true, force: true });

  // 2. Rewritten catalog/assets/index.json (exact Issue #455 brand install mutation).
  const mutatedAssets = Buffer.from(JSON.stringify({
    version: 1,
    brandTokens: 'eo2027/tokens/brand',
    assets: [{ id: 'eo2027/tokens/brand', type: 'tokens', formats: [{ format: 'json', url: '/catalog/assets/tokens.json' }] }],
  }));
  await put(f.pack, 'catalog/assets/index.json', mutatedAssets);
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => {
      assert.ok(err instanceof CatalogPublicationError);
      assert.equal(err.code, 'PACK_MODIFIED_AFTER_SIGNING');
      assert.match(err.message, /catalog\/assets\/index\.json/);
      assert.match(err.message, new RegExp(`signed ${sha256Hex(f.assetIndexBytes).slice(0, 16)}, actual ${sha256Hex(mutatedAssets).slice(0, 16)}`));
      assert.equal(err.detail?.file, 'catalog/assets/index.json');
      return true;
    },
  );
  await put(f.pack, 'catalog/assets/index.json', f.assetIndexBytes);

  // 3. In-place modification of a referenced asset file whose SRI checksum is in assets/index.json.
  const tamperedLogo = '<svg>tampered</svg>';
  await put(f.pack, 'catalog/assets/logo.svg', tamperedLogo);
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => {
      assert.ok(err instanceof CatalogPublicationError);
      assert.equal(err.code, 'PACK_MODIFIED_AFTER_SIGNING');
      assert.match(err.message, /catalog\/assets\/logo\.svg/);
      assert.match(err.message, new RegExp(`signed ${sha256Hex(f.logoBytes).slice(0, 16)}, actual ${sha256Hex(tamperedLogo).slice(0, 16)}`));
      return true;
    },
  );
  await put(f.pack, 'catalog/assets/logo.svg', f.logoBytes);

  // 4. Modified, added, and missing tool files.
  const tamperedHooks = '({ onInit() { return { injected: true }; } })';
  await put(f.pack, 'tools/contrast-check/hooks.js', tamperedHooks);
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => err instanceof CatalogPublicationError
      && err.code === 'PACK_MODIFIED_AFTER_SIGNING'
      && /tools\/contrast-check\/hooks\.js/.test(err.message)
      && err.message.includes(sha256Hex(f.hooksBytes).slice(0, 16))
      && err.message.includes(sha256Hex(tamperedHooks).slice(0, 16)),
  );
  await rm(join(f.pack, 'tools/contrast-check/hooks.js'));
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => err instanceof CatalogPublicationError
      && err.code === 'PACK_MODIFIED_AFTER_SIGNING'
      && /tools\/contrast-check\/hooks\.js/.test(err.message)
      && /actual missing/.test(err.message),
  );
  await put(f.pack, 'tools/contrast-check/hooks.js', f.hooksBytes);

  await put(f.pack, 'tools/contrast-check/styles.css', 'svg { opacity: 1; }');
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => err instanceof CatalogPublicationError
      && err.code === 'PACK_MODIFIED_AFTER_SIGNING'
      && /tools\/contrast-check\/styles\.css/.test(err.message)
      && /signed absent/.test(err.message),
  );
  await rm(join(f.pack, 'tools/contrast-check/styles.css'));

  // 5. Modified catalog/tools/index.json, index.slim.json, and index.sig.json.
  const mutatedSlim = Buffer.from('{"version":1,"tools":[]}');
  await put(f.pack, 'catalog/tools/index.slim.json', mutatedSlim);
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => err instanceof CatalogPublicationError
      && err.code === 'PACK_MODIFIED_AFTER_SIGNING'
      && /catalog\/tools\/index\.slim\.json/.test(err.message),
  );
  await put(f.pack, 'catalog/tools/index.slim.json', f.slimIndexBytes);

  const mutatedIndex = Buffer.from('{"version":1,"tools":[]}');
  await put(f.pack, 'catalog/tools/index.json', mutatedIndex);
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => err instanceof CatalogPublicationError
      && err.code === 'PACK_MODIFIED_AFTER_SIGNING'
      && /catalog\/tools\/index\.json/.test(err.message),
  );
  await put(f.pack, 'catalog/tools/index.json', f.toolIndexBytes);

  const forgedSig = JSON.parse(f.envelopeBytes.toString('utf8')) as Record<string, unknown>;
  forgedSig.seq = 999;
  await put(f.pack, 'catalog/tools/index.sig.json', JSON.stringify(forgedSig));
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }),
    (err: unknown) => err instanceof CatalogPublicationError
      && err.code === 'PACK_MODIFIED_AFTER_SIGNING'
      && /catalog\/tools\/index\.sig\.json/.test(err.message),
  );
  await put(f.pack, 'catalog/tools/index.sig.json', f.envelopeBytes);

  // Restored pack matches the exact original publication digest again.
  assert.deepEqual(await catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null }), pristine);

  // 6. Materialized release layout: format.url rewritten to `<stem>.<16hex>.<ext>` while the
  // legacy unaddressed `<stem>.<ext>` file with matching bytes remains beside it on disk.
  const logoHex = sha256Hex(f.logoBytes);
  const addressedLogoRel = `catalog/assets/logo.${logoHex.slice(0, 16)}.svg`;
  await put(f.pack, addressedLogoRel, f.logoBytes);
  const materializedAssets = Buffer.from(JSON.stringify({
    version: 1,
    brandTokens: null,
    assets: [
      {
        id: 'starter/logo',
        type: 'vector',
        formats: [{ format: 'svg', url: `/${addressedLogoRel}`, checksum: sriSha256(f.logoBytes) }],
      },
    ],
  }));
  await put(f.pack, 'catalog/assets/index.json', materializedAssets);
  await put(f.pack, `catalog/assets/index.${sha256Hex(materializedAssets).slice(0, 16)}.json`, materializedAssets);
  await rm(join(f.pack, `catalog/assets/index.${sha256Hex(f.assetIndexBytes).slice(0, 16)}.json`), { force: true });
  const matSigner = createCatalogSigning(f.instanceSigningMaterial);
  const matPubKey = await matSigner.publicKey();
  const matEnvelope = await matSigner.envelopeFor(
    f.pack,
    { bytes: f.toolIndexBytes, json: true, visible: () => true },
    { seq: 7, catalogScope: 'a'.repeat(64), assetIndexHash: sha256Hex(materializedAssets), slimHash: sha256Hex(f.slimIndexBytes) },
  );
  await put(f.pack, 'catalog/tools/index.sig.json', matEnvelope);

  const materializedPub = await catalogPublication({ pack: f.pack, publicKey: matPubKey as Record<string, unknown>, signing: null });
  assert.equal(materializedPub.generation, 7);

  // Tampering with the legacy unaddressed sibling still fails against the signed SRI checksum.
  await put(f.pack, 'catalog/assets/logo.svg', '<svg>corrupted-legacy-sibling</svg>');
  await assert.rejects(
    catalogPublication({ pack: f.pack, publicKey: matPubKey as Record<string, unknown>, signing: null }),
    (err: unknown) => err instanceof CatalogPublicationError
      && err.code === 'PACK_MODIFIED_AFTER_SIGNING'
      && /catalog\/assets\/logo\.svg/.test(err.message),
  );
  await put(f.pack, 'catalog/assets/logo.svg', f.logoBytes);
  assert.deepEqual(await catalogPublication({ pack: f.pack, publicKey: matPubKey as Record<string, unknown>, signing: null }), materializedPub);
});

test('assessSetup and HTTP routes surface PACK_MODIFIED_AFTER_SIGNING instead of BAD_REQUEST or RENDER_FAILED', async t => {
  const f = await createSignedPackFixture(t, 6);
  await put(f.pack, 'catalog/assets/index.json', '{"version":1,"brandTokens":"eo2027/tokens/brand","assets":[]}');

  const secrets = {
    session: 's'.repeat(40),
    link: 'l'.repeat(40),
    catalogSigningKey: f.instanceSigningMaterial,
  };
  const prodConfig = parseConfig(JSON.stringify({
    deployment: { mode: 'production', application: 'api' },
    instance: {
      name: 'Signed Setup',
      baseUrl: 'https://work.example.test',
      pack: f.pack,
      catalogPublicationGeneration: 6,
      catalogPublicKey: f.publisherPublicJwk,
    },
    idp: { issuer: 'https://idp.example.test', clientId: 'work', admission: { domains: ['example.test'] } },
    policy: { defaultAccessMode: 'gated' },
    rateLimit: { enabled: false },
  }));

  const report = await assessSetup(prodConfig, secrets, true);
  assert.equal(report.ready, false);
  const packCheck = report.checks.find(c => c.id === 'pack');
  assert.equal(packCheck?.status, 'fail');
  assert.match(packCheck?.message ?? '', /PACK_MODIFIED_AFTER_SIGNING/);
  assert.match(packCheck?.message ?? '', /catalog\/assets\/index\.json/);

  const store = createMemoryStore();
  const owner = await store.upsertUserBySub({ sub: 'owner-455', email: 'owner@example.test', groups: ['owner'], role: 'owner' });
  const cookie = mintSessionCookie({
    sub: owner.sub,
    email: owner.email,
    name: 'Owner',
    groups: owner.groups,
    role: owner.role,
    epoch: owner.sessionEpoch,
  }, secrets.session, false).split(';')[0]!;

  const evalConfig = parseConfig(JSON.stringify({
    deployment: { mode: 'evaluation' },
    instance: {
      name: 'Signed HTTP',
      baseUrl: 'http://localhost',
      pack: f.pack,
      catalogPublicationGeneration: 6,
      catalogPublicKey: f.publisherPublicJwk,
    },
    idp: { additional: [{ id: 'email', kind: 'password' }] },
    policy: { defaultAccessMode: 'gated' },
    render: { allowHooksInFastPath: true },
    rateLimit: { enabled: false },
  }));

  const base = await listen(t, createServer(buildApp({ config: evalConfig, store, secrets, backgroundPollMs: 0 })));
  const sigRes = await fetch(`${base}/catalog/tools/index.sig.json`, { headers: { cookie } });
  assert.equal(sigRes.status, 503);
  const sigJson = await sigRes.json() as { error: { code: string; message: string; file?: string } };
  assert.equal(sigJson.error.code, 'PACK_MODIFIED_AFTER_SIGNING');
  assert.equal(sigJson.error.file, 'catalog/assets/index.json');
  assert.match(sigJson.error.message, /catalog\/assets\/index\.json/);

  const renderRes = await fetch(`${base}/api/v1/render`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'contrast-check', format: 'svg', inputs: {} }),
  });
  assert.equal(renderRes.status, 503);
  const renderJson = await renderRes.json() as { error: { code: string; message: string } };
  assert.equal(renderJson.error.code, 'PACK_MODIFIED_AFTER_SIGNING');
});

test('PUBLICATION_REJECTED quotes generations and digests, and monotonic catalog accept --reset repairs signing via CLI and HTTP', async t => {
  const f = await createSignedPackFixture(t, 6);
  const macKey = deriveAuditMacKey('s'.repeat(40));
  const store = createMemoryStore();
  store.setAuditMacKey?.(macKey);

  // Simulate the exact Issue #455 post-corruption state: generation 6 was previously
  // accepted at seq 3 with a mutated digest, and the operator has now restored the signed pack.
  const corruptedDigest = '385d15ce7f1fd44c' + '0'.repeat(48);
  assert.equal(await store.catalogDeliverySequence('a'.repeat(64), { generation: 6, digest: corruptedDigest }), 1);
  assert.equal(await store.catalogDeliverySequence('b'.repeat(64), { generation: 6, digest: corruptedDigest }), 2);
  assert.equal(await store.catalogDeliverySequence('c'.repeat(64), { generation: 6, digest: corruptedDigest }), 3);

  const restoredPub = await catalogPublication({ pack: f.pack, publicKey: f.publisherPublicJwk, signing: null });
  assert.equal(restoredPub.generation, 6);
  assert.notEqual(restoredPub.digest, corruptedDigest);

  const secrets = {
    session: 's'.repeat(40),
    link: 'l'.repeat(40),
    catalogSigningKey: f.instanceSigningMaterial,
  };
  const config = parseConfig(JSON.stringify({
    deployment: { mode: 'evaluation' },
    instance: {
      name: 'Recovery 455',
      baseUrl: 'http://localhost',
      pack: f.pack,
      catalogPublicationGeneration: 6,
      catalogPublicKey: f.publisherPublicJwk,
    },
    idp: { additional: [{ id: 'email', kind: 'password' }] },
    policy: { defaultAccessMode: 'gated' },
    rateLimit: { enabled: false },
  }));

  const owner = await store.upsertUserBySub({ sub: 'owner-rec', email: 'owner@rec.test', groups: ['owner'], role: 'owner' });
  const admin = await store.upsertUserBySub({ sub: 'admin-rec', email: 'admin@rec.test', groups: ['admin'], role: 'admin' });
  const ownerCookie = mintSessionCookie({
    sub: owner.sub, email: owner.email, name: 'Owner', groups: owner.groups, role: owner.role, epoch: owner.sessionEpoch,
  }, secrets.session, false).split(';')[0]!;
  const adminCookie = mintSessionCookie({
    sub: admin.sub, email: admin.email, name: 'Admin', groups: admin.groups, role: admin.role, epoch: admin.sessionEpoch,
  }, secrets.session, false).split(';')[0]!;

  const base = await listen(t, createServer(buildApp({ config, store, secrets, backgroundPollMs: 0 })));

  // 1. Before reset, /catalog/tools/index.sig.json returns 503 PUBLICATION_REJECTED quoting both digests.
  const rejectedRes = await fetch(`${base}/catalog/tools/index.sig.json`, { headers: { cookie: ownerCookie } });
  assert.equal(rejectedRes.status, 503);
  const rejectedBody = await rejectedRes.json() as {
    error: { code: string; message: string; acceptedGeneration?: number; sourceGeneration?: number; acceptedDigest?: string; sourceDigest?: string };
  };
  assert.equal(rejectedBody.error.code, 'PUBLICATION_REJECTED');
  assert.match(rejectedBody.error.message, /Catalog source publication is older or conflicts with the accepted release/);
  assert.match(rejectedBody.error.message, new RegExp(`accepted generation 6 digest ${corruptedDigest.slice(0, 16)}`));
  assert.match(rejectedBody.error.message, new RegExp(`source generation 6 digest ${restoredPub.digest.slice(0, 16)}`));
  assert.match(rejectedBody.error.message, /lw catalog accept --reset/);
  assert.equal(rejectedBody.error.acceptedDigest, corruptedDigest);
  assert.equal(rejectedBody.error.sourceDigest, restoredPub.digest);

  // 2. Non-owner is refused 403 on the admin accept route.
  const forbiddenRes = await fetch(`${base}/api/v1/catalog/publication/accept`, {
    method: 'POST',
    headers: { cookie: adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ reset: true }),
  });
  assert.equal(forbiddenRes.status, 403);

  // 3. Without --reset, both CLI and HTTP refuse the conflicting digest with PUBLICATION_REJECTED.
  const cliErrors: string[] = [];
  const noResetExit = await runCatalogAcceptCommand([], { LW_CATALOG_SIGNING_KEY: f.instanceSigningMaterial }, {
    store,
    config,
    log: () => {},
    error: line => { cliErrors.push(line); },
  });
  assert.equal(noResetExit, 2);
  assert.match(cliErrors.join('\n'), /PUBLICATION_REJECTED/);

  // 4. --reset refuses if the mounted pack on disk is tampered.
  await put(f.pack, 'catalog/assets/eo2027/unverified.svg', '<svg/>');
  cliErrors.length = 0;
  const tamperedExit = await runCatalogAcceptCommand(['--reset'], { LW_CATALOG_SIGNING_KEY: f.instanceSigningMaterial }, {
    store,
    config,
    log: () => {},
    error: line => { cliErrors.push(line); },
  });
  assert.equal(tamperedExit, 2);
  assert.match(cliErrors.join('\n'), /PACK_MODIFIED_AFTER_SIGNING/);
  await rm(join(f.pack, 'catalog/assets/eo2027'), { recursive: true, force: true });

  // 5. --reset --dry-run previews the monotonic seq (4 > 3) without mutating store or audit.
  const cliOut: string[] = [];
  const dryExit = await runCatalogAcceptCommand(['--reset', '--dry-run', '--json'], { LW_CATALOG_SIGNING_KEY: f.instanceSigningMaterial }, {
    store,
    config,
    log: line => { cliOut.push(line); },
    error: line => { assert.fail(line); },
  });
  assert.equal(dryExit, 0);
  const dryJson = JSON.parse(cliOut.join('\n')) as { dryRun: boolean; seq: number; previous: { seq: number; digest: string } };
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.seq, 4, 'seq increments monotonically from 3 to 4, never back to 1');
  assert.equal(dryJson.previous.seq, 3);
  assert.equal((await store.listAudit()).some(e => e.action === 'catalog.publication.accept'), false);

  // 6. Owner HTTP POST /api/v1/catalog/publication/accept repairs live signing without restart.
  const acceptRes = await fetch(`${base}/api/v1/catalog/publication/accept`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ reset: true, reason: 'restored pristine signed pack' }),
  });
  assert.equal(acceptRes.status, 200, await acceptRes.clone().text());
  const acceptBody = await acceptRes.json() as {
    ok: boolean; seq: number; previous: { seq: number; generation: number; digest: string }; auditSeq: number;
  };
  assert.equal(acceptBody.ok, true);
  assert.equal(acceptBody.seq, 4);
  assert.equal(acceptBody.previous.seq, 3);
  assert.equal(acceptBody.previous.digest, corruptedDigest);

  // 7. /catalog/tools/index.sig.json immediately returns 200 with verifiable signature and monotonic seq > 3.
  const repairedSigRes = await fetch(`${base}/catalog/tools/index.sig.json`, { headers: { cookie: ownerCookie } });
  assert.equal(repairedSigRes.status, 200, await repairedSigRes.clone().text());
  const repairedEnv = await repairedSigRes.json() as { seq: number; indexHash: string };
  assert.ok(repairedEnv.seq > 3, `expected repaired envelope seq > 3, got ${repairedEnv.seq}`);
  const indexBytes = Buffer.from(await (await fetch(`${base}/catalog/tools/index.json`, { headers: { cookie: ownerCookie } })).arrayBuffer());
  assert.equal(sha256Hex(indexBytes), repairedEnv.indexHash);
  assert.equal((await verifyCatalogEnvelope(repairedEnv, indexBytes, await importSpkiOrJwkPublicKey(f.instancePublicMaterial))).ok, true);

  // 8. CLI local-store accept --reset also increments monotonically and keeps the audit chain intact.
  cliOut.length = 0;
  const cliExit = await runCatalogAcceptCommand(['--reset', '--reason', 'verified cli repair', '--json'], { LW_CATALOG_SIGNING_KEY: f.instanceSigningMaterial }, {
    store,
    config,
    log: line => { cliOut.push(line); },
    error: line => { assert.fail(line); },
  });
  assert.equal(cliExit, 0);
  const cliAccepted = JSON.parse(cliOut.join('\n')) as { seq: number; previous: { seq: number } };
  assert.ok(cliAccepted.seq > repairedEnv.seq);
  assert.equal(cliAccepted.previous.seq, repairedEnv.seq);

  const auditEvents = await store.listAudit();
  const acceptAudits = auditEvents.filter(e => e.action === 'catalog.publication.accept');
  assert.equal(acceptAudits.length, 2);
  assert.equal(verifyChain(auditEvents, null, macKey).ok, true);
});

test('YunoHost lollywork_seed_pack makes signed release packs read-only and leaves unsigned custom packs writable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lw-ynh-seed-455-'));
  t.after(async () => {
    spawnSync('chmod', ['-R', 'u+w', dir]);
    await rm(dir, { recursive: true, force: true });
  });

  const installDir = join(dir, 'install');
  const dataDir = join(dir, 'data');
  await put(installDir, 'shell/tools/qr-code/tool.json', '{"id":"qr-code"}');
  await put(installDir, 'shell/catalog/tools/index.json', '{"tools":[{"id":"qr-code"}]}');
  await put(installDir, 'shell/catalog/tools/index.sig.json', '{"seq":6}');
  await put(installDir, 'shell/catalog/assets/index.json', '{"assets":[]}');

  const script = `
    set -e
    chown() { :; }
    source "${join(ROOT, 'deploy/yunohost/scripts/_common.sh')}"
    lollywork_seed_pack
  `;
  const seeded = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, install_dir: installDir, data_dir: dataDir, app: 'lolly-work', domain: 'work.example.org' },
  });
  assert.equal(seeded.status, 0, seeded.stderr);

  const assetIndexMode = (await stat(join(dataDir, 'pack/catalog/assets/index.json'))).mode;
  const packDirMode = (await stat(join(dataDir, 'pack/catalog/assets'))).mode;
  assert.equal(assetIndexMode & 0o222, 0, 'signed pack files have no write bits');
  assert.equal(packDirMode & 0o222, 0, 'signed pack directories have no write bits');

  // Custom unsigned pack (without index.sig.json) stays writable across upgrades.
  const customDataDir = join(dir, 'custom-data');
  await put(customDataDir, 'pack/tools/custom/tool.json', '{"id":"custom"}');
  await put(customDataDir, 'pack/catalog/tools/index.json', '{"tools":[{"id":"custom"}]}');
  await put(customDataDir, 'pack/catalog/assets/index.json', '{"assets":[]}');
  const upgraded = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, install_dir: installDir, data_dir: customDataDir, app: 'lolly-work', domain: 'work.example.org' },
  });
  assert.equal(upgraded.status, 0, upgraded.stderr);
  const customMode = (await stat(join(customDataDir, 'pack/catalog/assets/index.json'))).mode;
  assert.notEqual(customMode & 0o200, 0, 'unsigned custom pack remains owner-writable');
  assert.equal(
    JSON.parse(await readFile(join(customDataDir, 'pack/catalog/tools/index.json'), 'utf8')).tools[0].id,
    'custom',
  );
});
