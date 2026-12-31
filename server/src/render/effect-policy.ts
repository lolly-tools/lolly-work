// SPDX-License-Identifier: MPL-2.0
/**
 * Effect-aware render routing and cache policy (plan 464 phase 2).
 *
 * Pure policy decision table pairing static `effectClass` (from Lolly's
 * `analyseEffects` once `vendor/lolly` is repinned) with isolation, digest
 * completeness and caller-supplied determinism pins. Anything unanalysed or
 * incomplete stays conservative and never earns indefinite caching.
 */
import type { EffectClass } from './render-lock.ts';

export type CachePolicy = 'indefinite' | 'pinned-only' | 'bypass' | 'request-key-only';
export type ExecutionTier = 'isolated-fast' | 'sandboxed-worker' | 'refuse';

export interface EffectPolicyInput {
  effectClass: readonly EffectClass[];
  /** True only when the runtime confirms no realm-bound global access. */
  isolate: boolean;
  /** True when tool source, asset, font, token and compiler digests are complete. */
  hasCompleteDigests: boolean;
  pinnedNow?: string;
  seed?: number;
  /** True on strict or air-gapped deployments that prohibit outbound fetches. */
  airGapped?: boolean;
}

export interface EffectPolicyDecision {
  cachePolicy: CachePolicy;
  executionTier: ExecutionTier;
  deterministic: boolean;
  offlineSafe: boolean;
  unclassified: boolean;
  operatorSignals: string[];
}

export function resolveEffectPolicy(input: EffectPolicyInput): EffectPolicyDecision {
  const unique = [...new Set(input.effectClass)].sort();
  const effects: EffectClass[] = unique.length > 0 ? unique : ['unclassified'];
  const has = (cls: EffectClass): boolean => effects.includes(cls);
  const signals: string[] = [];

  if (has('unclassified') || has('storage') || has('dynamicCode') || has('realm')) {
    signals.push('unclassified');
    return {
      cachePolicy: 'request-key-only',
      executionTier: 'sandboxed-worker',
      deterministic: false,
      offlineSafe: false,
      unclassified: true,
      operatorSignals: signals,
    };
  }

  const needsNetwork = has('network') || has('hostNet');
  if (needsNetwork) {
    signals.push('needs:network');
    if (input.airGapped) {
      signals.push('refused:air-gapped');
      return {
        cachePolicy: 'bypass',
        executionTier: 'refuse',
        deterministic: false,
        offlineSafe: false,
        unclassified: false,
        operatorSignals: signals,
      };
    }
    return {
      cachePolicy: 'bypass',
      executionTier: 'sandboxed-worker',
      deterministic: false,
      offlineSafe: false,
      unclassified: false,
      operatorSignals: signals,
    };
  }

  const needsClock = has('clock');
  const needsRandom = has('random');
  const hasClockPin = Boolean(input.pinnedNow);
  const hasSeedPin = input.seed !== undefined;

  if (needsClock) signals.push('needs:clock');
  if (needsRandom) signals.push('needs:random');

  const pinsSatisfied = (!needsClock || hasClockPin) && (!needsRandom || hasSeedPin);

  if (!pinsSatisfied) {
    return {
      cachePolicy: 'pinned-only',
      executionTier: 'sandboxed-worker',
      deterministic: false,
      offlineSafe: true,
      unclassified: false,
      operatorSignals: signals,
    };
  }

  if (!input.isolate || !input.hasCompleteDigests) {
    if (!input.isolate) signals.push('not-isolated');
    if (!input.hasCompleteDigests) signals.push('incomplete-digests');
    return {
      cachePolicy: 'request-key-only',
      executionTier: 'sandboxed-worker',
      deterministic: false,
      offlineSafe: true,
      unclassified: false,
      operatorSignals: signals,
    };
  }

  return {
    cachePolicy: 'indefinite',
    executionTier: 'isolated-fast',
    deterministic: true,
    offlineSafe: true,
    unclassified: false,
    operatorSignals: signals,
  };
}
