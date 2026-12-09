// SPDX-License-Identifier: MPL-2.0
/** Mounted release identity is immutable; user grants have a separate revision. */
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { CatalogPublication } from '../store/types.ts';
import type { CatalogSigning } from './signing.ts';
import {
  CatalogPublicationError,
  publicationRejectedError,
  scanAndVerifyMountedPack,
  type CatalogPublicationErrorCode,
} from './verify-signed-pack.ts';
import enginePin from '../../../engine-pin.json' with { type: 'json' };

export { CatalogPublicationError, publicationRejectedError, type CatalogPublicationErrorCode };

/** Called once for an immutable mounted release, never for a mutable brand projection. */
export async function catalogPublication(options: {
  pack: string; generation?: number; publicKey?: Record<string, unknown>; signing: CatalogSigning | null;
  /** The delivery service's verified, immutable source map, shared with startup. */
  fileDigests?: () => Promise<Record<string, string>>;
}): Promise<CatalogPublication> {
  const { manifest, generation } = await scanAndVerifyMountedPack(options);
  // Source and bundled hosts bind the same committed JSON value, without a path fallback.
  const digest = sha256Hex(canonicalJson({ files: manifest, enginePin: sha256Hex(canonicalJson(enginePin)) }));
  return { generation, digest };
}
