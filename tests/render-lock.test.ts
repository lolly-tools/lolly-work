// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeRenderLock, diffRenderLocks, type RenderLockParts } from '../server/src/render/render-lock.ts';

function baseParts(overrides: Partial<RenderLockParts> = {}): RenderLockParts {
  return {
    toolId: 'qr-code',
    toolVersion: '2.12.1',
    toolSourceDigest: 'src-sha',
    effectClass: ['pure'],
    assetDigests: { 'b/logo': 'sha-b', 'a/icon': 'sha-a' },
    fontDigests: { 'SUSE:400': 'font-sha' },
    tokenDigest: 'tok-sha',
    tokenScope: 'scoped',
    compilerAndRenderer: {
      engineVersion: '1.360.0',
      workerImageDigest: 'sha256:worker',
      tier: 'resvg',
    },
    policyOverlayDigest: 'pol-sha',
    format: 'svg',
    params: { url: 'https://example.org', ecl: 'M' },
    ...overrides,
  };
}

test('computeRenderLock is order-independent and marks pure tools indefinitelyCacheable', () => {
  const a = computeRenderLock(baseParts());
  const b = computeRenderLock(baseParts({
    assetDigests: { 'a/icon': 'sha-a', 'b/logo': 'sha-b' },
    params: { ecl: 'M', url: 'https://example.org' },
  }));
  assert.equal(a.digest, b.digest);
  assert.equal(a.indefinitelyCacheable, true);
  assert.deepEqual(diffRenderLocks(a, b), []);
});

test('computeRenderLock fails closed for clock, random, network and unclassified tools', () => {
  assert.equal(computeRenderLock(baseParts({ effectClass: ['clock'] })).indefinitelyCacheable, false);
  assert.equal(
    computeRenderLock(baseParts({ effectClass: ['clock'], determinismInputs: { pinnedNow: '2027-01-01T00:00:00Z' } })).indefinitelyCacheable,
    true,
  );
  assert.equal(computeRenderLock(baseParts({ effectClass: ['random'] })).indefinitelyCacheable, false);
  assert.equal(
    computeRenderLock(baseParts({ effectClass: ['random'], determinismInputs: { seed: 42 } })).indefinitelyCacheable,
    true,
  );
  assert.equal(computeRenderLock(baseParts({ effectClass: ['network'] })).indefinitelyCacheable, false);
  assert.equal(computeRenderLock(baseParts({ effectClass: [] })).indefinitelyCacheable, false);
  assert.equal(
    computeRenderLock(baseParts({ compilerAndRenderer: { engineVersion: '1.360.0', workerImageDigest: '', tier: 'resvg' } })).indefinitelyCacheable,
    false,
  );
});

test('diffRenderLocks names the exact dependency fields that moved', () => {
  const a = computeRenderLock(baseParts());
  const b = computeRenderLock(baseParts({
    fontDigests: { 'SUSE:400': 'font-sha-v2' },
    policyOverlayDigest: 'pol-sha-v2',
  }));
  assert.notEqual(a.digest, b.digest);
  assert.deepEqual(diffRenderLocks(a, b), ['fontDigests', 'policyOverlayDigest']);
});
