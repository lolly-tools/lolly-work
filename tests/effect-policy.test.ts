// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveEffectPolicy } from '../server/src/render/effect-policy.ts';

test('pure isolated tools with complete digests earn indefinite caching on fast tier', () => {
  const decision = resolveEffectPolicy({
    effectClass: ['pure'],
    isolate: true,
    hasCompleteDigests: true,
  });
  assert.deepEqual(decision, {
    cachePolicy: 'indefinite',
    executionTier: 'isolated-fast',
    deterministic: true,
    offlineSafe: true,
    unclassified: false,
    operatorSignals: [],
  });
});

test('incomplete digests or missing isolation downgrade pure tools conservatively', () => {
  const missingDigest = resolveEffectPolicy({
    effectClass: ['pure'],
    isolate: true,
    hasCompleteDigests: false,
  });
  assert.equal(missingDigest.cachePolicy, 'request-key-only');
  assert.equal(missingDigest.executionTier, 'sandboxed-worker');
  assert.equal(missingDigest.deterministic, false);
  assert.deepEqual(missingDigest.operatorSignals, ['incomplete-digests']);

  const notIsolated = resolveEffectPolicy({
    effectClass: ['pure'],
    isolate: false,
    hasCompleteDigests: true,
  });
  assert.equal(notIsolated.cachePolicy, 'request-key-only');
  assert.deepEqual(notIsolated.operatorSignals, ['not-isolated']);
});

test('clock and random require explicit pins before caching indefinitely', () => {
  const unpinnedClock = resolveEffectPolicy({
    effectClass: ['clock'],
    isolate: true,
    hasCompleteDigests: true,
  });
  assert.equal(unpinnedClock.cachePolicy, 'pinned-only');
  assert.equal(unpinnedClock.offlineSafe, true);
  assert.deepEqual(unpinnedClock.operatorSignals, ['needs:clock']);

  const pinnedBoth = resolveEffectPolicy({
    effectClass: ['clock', 'random'],
    isolate: true,
    hasCompleteDigests: true,
    pinnedNow: '2027-01-01T00:00:00.000Z',
    seed: 7,
  });
  assert.equal(pinnedBoth.cachePolicy, 'indefinite');
  assert.equal(pinnedBoth.executionTier, 'isolated-fast');
  assert.equal(pinnedBoth.deterministic, true);
});

test('network refuses air-gapped hosts and unknown effects stay unclassified', () => {
  const airGapped = resolveEffectPolicy({
    effectClass: ['network'],
    isolate: true,
    hasCompleteDigests: true,
    airGapped: true,
  });
  assert.equal(airGapped.executionTier, 'refuse');
  assert.equal(airGapped.cachePolicy, 'bypass');
  assert.equal(airGapped.offlineSafe, false);

  const empty = resolveEffectPolicy({
    effectClass: [],
    isolate: true,
    hasCompleteDigests: true,
  });
  assert.equal(empty.unclassified, true);
  assert.equal(empty.cachePolicy, 'request-key-only');
  assert.equal(empty.deterministic, false);
});
