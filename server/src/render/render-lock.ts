// SPDX-License-Identifier: MPL-2.0
/**
 * RenderLockV1 (plan 464 phase 1): shadow-mode complete dependency lock beside
 * `renderCacheKey()` (cache-key.ts). Does not replace cache keys or alter
 * eviction yet; records and diffs the full dependency envelope so approvals,
 * caching and audits can name the exact input that moved.
 */
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';

export type EffectClass =
  | 'pure'
  | 'clock'
  | 'random'
  | 'network'
  | 'hostNet'
  | 'storage'
  | 'dynamicCode'
  | 'realm'
  | 'unclassified';

export interface RenderLockParts {
  toolId: string;
  toolVersion: string;
  toolSourceDigest: string;
  effectClass: readonly EffectClass[];
  /** Sorted map of resolved asset id -> SHA-256 content hash. */
  assetDigests: Record<string, string>;
  /** Sorted map of resolved font family/weight/subset key -> SHA-256 hash. */
  fontDigests: Record<string, string>;
  /** SHA-256 of the referenced token slice (or full pack hash when dynamic). */
  tokenDigest: string;
  tokenScope: 'scoped' | 'full-pack-fallback';
  compilerAndRenderer: {
    engineVersion: string;
    workerImageDigest: string;
    tier: 'resvg' | 'chromium' | 'lolly-render';
  };
  policyOverlayDigest: string;
  format: string;
  params: Record<string, unknown>;
  determinismInputs?: {
    pinnedNow?: string;
    seed?: number;
  };
}

export interface RenderLockV1 {
  version: 1;
  digest: string;
  /** True only when statically pure and pinned to complete font/asset digests. */
  indefinitelyCacheable: boolean;
  /** Sorted canonical field hashes used by `diffRenderLocks`. */
  fields: Record<string, string>;
}

const sortedMap = (map: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const key of Object.keys(map).sort()) out[key] = map[key]!;
  return out;
};

const normalizedEffects = (effects: readonly EffectClass[]): EffectClass[] => {
  const unique = [...new Set(effects)].sort();
  return unique.length > 0 ? unique : ['unclassified'];
};

export function isIndefinitelyCacheable(parts: RenderLockParts): boolean {
  const effects = normalizedEffects(parts.effectClass);
  const deterministic = effects.every((e) =>
    e === 'pure'
    || (e === 'clock' && Boolean(parts.determinismInputs?.pinnedNow))
    || (e === 'random' && parts.determinismInputs?.seed !== undefined),
  );
  const hasCompleteCompiler = Boolean(parts.compilerAndRenderer.engineVersion && parts.compilerAndRenderer.workerImageDigest);
  const hasSource = Boolean(parts.toolSourceDigest && parts.tokenDigest && parts.policyOverlayDigest);
  return deterministic && hasCompleteCompiler && hasSource;
}

export function computeRenderLock(parts: RenderLockParts): RenderLockV1 {
  const normalized = {
    version: 1 as const,
    toolId: parts.toolId,
    toolVersion: parts.toolVersion,
    toolSourceDigest: parts.toolSourceDigest,
    effectClass: normalizedEffects(parts.effectClass),
    assetDigests: sortedMap(parts.assetDigests),
    fontDigests: sortedMap(parts.fontDigests),
    tokenDigest: parts.tokenDigest,
    tokenScope: parts.tokenScope,
    compilerAndRenderer: {
      engineVersion: parts.compilerAndRenderer.engineVersion,
      workerImageDigest: parts.compilerAndRenderer.workerImageDigest,
      tier: parts.compilerAndRenderer.tier,
    },
    policyOverlayDigest: parts.policyOverlayDigest,
    format: parts.format,
    params: parts.params,
    determinismInputs: parts.determinismInputs ?? {},
  };

  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(normalized)) {
    if (key === 'version') continue;
    fields[key] = sha256Hex(canonicalJson(value));
  }

  return {
    version: 1,
    digest: sha256Hex(canonicalJson(normalized)),
    indefinitelyCacheable: isIndefinitelyCacheable(parts),
    fields,
  };
}

/** Return the sorted list of RenderLockV1 field names that differ between two locks. */
export function diffRenderLocks(a: RenderLockV1, b: RenderLockV1): string[] {
  const keys = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
  return [...keys].filter((key) => a.fields[key] !== b.fields[key]).sort();
}
