// SPDX-License-Identifier: MPL-2.0
/**
 * YunoHost pre-start custom pack reconciliation:
 * - Unsigned custom pack replacement at the same generation is automatically
 *   accepted with monotonic sequence advancement and a signed audit event.
 * - Normal restarts with no pack change perform zero resets or sequence bumps.
 * - Signed release packs carrying catalog/tools/index.sig.json are never
 *   auto-reset when tampered in place (Issue #455 fail-closed invariant).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { reconcileYunohostPack } from '../scripts/yunohost-reconcile-pack.ts';
import { deriveAuditMacKey } from '../server/src/audit/chain.ts';
import { catalogPublication } from '../server/src/catalog/publication.ts';
import { createCatalogSigning } from '../server/src/catalog/signing.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';

async function put(root: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), content);
}

test('reconcileYunohostPack auto-accepts unsigned custom pack swaps monotonically and leaves signed packs fail-closed', async t => {
  const pack = await mkdtemp(join(tmpdir(), 'lw-ynh-reconcile-'));
  t.after(async () => { await rm(pack, { recursive: true, force: true }); });

  await put(pack, 'tools/qr-code/tool.json', JSON.stringify({
    id: 'qr-code', name: 'QR Code', version: '1.0.0', engineVersion: '^1.0.0',
    status: 'official', inputs: [], render: { width: 100, height: 100, formats: ['svg'] },
  }));
  await put(pack, 'tools/qr-code/template.html', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await put(pack, 'catalog/tools/index.json', JSON.stringify({ version: 1, tools: [{ id: 'qr-code', name: 'QR Code' }] }));
  await put(pack, 'catalog/assets/index.json', JSON.stringify({ version: 1, brandTokens: null, assets: [] }));

  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signingKey = JSON.stringify(keys.privateKey.export({ format: 'jwk' }));
  const signing = createCatalogSigning(signingKey);

  const config = parseConfig(JSON.stringify({
    instance: { name: 'YunoHost', baseUrl: 'https://lolly.example.org', pack, catalogPublicationGeneration: 6 },
    idp: { additional: [{ id: 'email', kind: 'password' }] },
    policy: { defaultAccessMode: 'gated' },
    rateLimit: { enabled: false },
  }));

  const store = createMemoryStore();
  store.setAuditMacKey?.(deriveAuditMacKey('s'.repeat(64)));
  const env: NodeJS.ProcessEnv = {
    LW_CATALOG_SIGNING_KEY: signingKey,
    LW_SESSION_SECRET: 's'.repeat(64),
  };

  // Seed initial serving state at seq = 2, generation = 6.
  const initialPub = await catalogPublication({ pack, generation: 6, signing });
  assert.equal(await store.catalogDeliverySequence('a'.repeat(64), initialPub), 1);
  assert.equal(await store.catalogDeliverySequence('b'.repeat(64), initialPub), 2);

  // 1. Restart with unchanged pack is a no-op (seq stays 2, zero audit events).
  const unchanged = await reconcileYunohostPack({ env, config, store, log: () => {}, error: () => {} });
  assert.equal(unchanged.accepted, false);
  assert.equal(await store.catalogDeliverySequence('b'.repeat(64), initialPub), 2);
  assert.equal((await store.listAudit()).length, 0);

  // 2. Admin swaps <data_dir>/pack with a custom unsigned brand pack (new assets/index.json) at generation 6.
  await put(pack, 'catalog/assets/index.json', JSON.stringify({
    version: 1,
    brandTokens: 'custom/tokens',
    assets: [{ id: 'custom/tokens', type: 'tokens', formats: [{ format: 'json', url: '/catalog/assets/tokens.json' }] }],
  }));
  await put(pack, 'catalog/assets/tokens.json', '{}');

  const swapped = await reconcileYunohostPack({ env, config, store, log: () => {}, error: () => {} });
  assert.equal(swapped.accepted, true);

  const updatedPub = await catalogPublication({ pack, generation: 6, signing });
  const nextSeq = await store.catalogDeliverySequence('c'.repeat(64), updatedPub);
  assert.ok(nextSeq > 2, `expected monotonic seq > 2 after custom pack swap, got ${nextSeq}`);
  assert.equal((await store.listAudit()).some(e => e.action === 'catalog.publication.accept'), true);

  // 3. If a pack carries catalog/tools/index.sig.json, reconcileYunohostPack never auto-resets it.
  await put(pack, 'catalog/tools/index.sig.json', '{"seq":6,"tampered":true}');
  await put(pack, 'catalog/assets/tokens.json', '{"changed":true}');
  const signedSkipped = await reconcileYunohostPack({ env, config, store, log: () => {}, error: () => {} });
  assert.equal(signedSkipped.accepted, false);
});
