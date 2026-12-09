// SPDX-License-Identifier: MPL-2.0
/**
 * Operator entry for verifying and accepting the mounted catalog publication
 * directly in the durable store, following the local database pattern of
 * `lw audit retire-key`.
 */
import { parseArgs } from 'node:util';
import { deriveAuditMacKey } from '../audit/chain.ts';
import { loadConfig, type InstanceConfig } from '../config/instance.ts';
import { productionMode } from '../setup/checks.ts';
import type { CatalogPublication, Store } from '../store/types.ts';
import { catalogPublication, CatalogPublicationError } from './publication.ts';
import { completeToolFileDigests, createCatalogSigning } from './signing.ts';

const USAGE = 'usage: catalog accept [--reset] [--reason "..."] [--dry-run] [--json]';

export interface CatalogAcceptResult {
  ok: true;
  dryRun: boolean;
  reset: boolean;
  seq: number;
  publication: CatalogPublication;
  previous: { seq: number; generation: number; digest: string } | null;
  auditSeq?: number;
}

export function checkAcceptReason(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--reason must not be empty when supplied');
  if (trimmed.length > 500) throw new Error('--reason must be at most 500 characters');
  if (/[\x00-\x1f\x7f]/.test(trimmed)) throw new Error('--reason must not contain control characters');
  return trimmed;
}

function formatSummary(result: CatalogAcceptResult): string {
  const prev = result.previous
    ? ` (was seq ${result.previous.seq}, generation ${result.previous.generation}, digest ${result.previous.digest.slice(0, 16)})`
    : ' (initial acceptance)';
  const prefix = result.dryRun ? 'dry run: would accept' : result.reset ? 'reset and accepted' : 'accepted';
  const audit = result.auditSeq !== undefined ? `; audit #${result.auditSeq}` : '';
  return `${prefix} catalog publication generation ${result.publication.generation} digest ${result.publication.digest.slice(0, 16)} at seq ${result.seq}${prev}${audit}.`;
}

export async function runCatalogAcceptCommand(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: {
    store?: Store;
    config?: InstanceConfig;
    log?: (line: string) => void;
    error?: (line: string) => void;
  } = {},
): Promise<number> {
  const print = deps.log ?? console.log;
  const printErr = deps.error ?? console.error;
  let values: { reset?: boolean; reason?: string; 'dry-run'?: boolean; json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        reset: { type: 'boolean' },
        reason: { type: 'string' },
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    printErr(`catalog accept: ${(err as Error).message}\n${USAGE}`);
    return 1;
  }
  if (values.help) {
    print(USAGE);
    return 0;
  }

  let reason: string | undefined;
  try {
    reason = checkAcceptReason(values.reason);
  } catch (err) {
    printErr(`catalog accept: ${(err as Error).message}\n${USAGE}`);
    return 1;
  }

  const dryRun = values['dry-run'] === true;
  const reset = values.reset === true;
  let config: InstanceConfig;
  try {
    config = deps.config ?? loadConfig(env.LW_CONFIG);
  } catch (err) {
    printErr(`catalog accept: ${(err as Error).message}`);
    return 1;
  }

  if (!deps.store && !env.DATABASE_URL) {
    printErr('catalog accept: DATABASE_URL is not set. Run this where the server runs, or pass --base <url> to call the running instance as an owner.');
    return 1;
  }
  const secret = env.LW_SESSION_SECRET;
  if (!dryRun && !deps.store && !secret) {
    printErr('catalog accept: LW_SESSION_SECRET is not set. The audit event is signed under the key derived from it; run this with the server environment.');
    return 1;
  }

  const signingMaterial = env.LW_CATALOG_SIGNING_KEY?.trim();
  const signing = signingMaterial ? createCatalogSigning(signingMaterial) : null;

  let publication: CatalogPublication;
  try {
    const files = await completeToolFileDigests(config.instance.pack);
    publication = await catalogPublication({
      pack: config.instance.pack,
      generation: config.instance.catalogPublicationGeneration,
      publicKey: config.instance.catalogPublicKey,
      signing,
      fileDigests: async () => files,
    });
    if (productionMode(config, env) && publication.generation <= 0) {
      throw new CatalogPublicationError(
        'CATALOG_PUBLICATION_INVALID',
        'Production catalog publication requires a positive generation: set instance.catalogPublicationGeneration, or mount a pack whose signed publication instance.catalogPublicKey verifies',
      );
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    printErr(`catalog accept: ${code ? `${code}: ` : ''}${(err as Error).message}`);
    return 2;
  }

  const ownedStore = !deps.store;
  const store = deps.store ?? await (async () => {
    const { createPostgresStore } = await import('../store/postgres.ts');
    const created = await createPostgresStore(env.DATABASE_URL!);
    if (secret) created.setAuditMacKey?.(deriveAuditMacKey(secret));
    return created;
  })();

  try {
    const accepted = await store.acceptCatalogDeliveryPublication(publication, { reset, dryRun });
    let auditSeq: number | undefined;
    if (!dryRun) {
      const event = await store.appendAudit({
        at: new Date().toISOString(),
        actor: 'cli:catalog-accept',
        action: 'catalog.publication.accept',
        subject: `catalog:generation:${publication.generation}`,
        payload: {
          reset,
          seq: accepted.seq,
          generation: publication.generation,
          digest: publication.digest,
          previous: accepted.previous,
          ...(reason ? { reason } : {}),
        },
      });
      auditSeq = event.seq;
    }
    const result: CatalogAcceptResult = {
      ok: true,
      dryRun,
      reset,
      seq: accepted.seq,
      publication,
      previous: accepted.previous,
      ...(auditSeq !== undefined ? { auditSeq } : {}),
    };
    print(values.json ? JSON.stringify(result, null, 2) : formatSummary(result));
    return 0;
  } catch (err) {
    const code = (err as { code?: string }).code;
    printErr(`catalog accept: ${code ? `${code}: ` : ''}${(err as Error).message}`);
    return code === 'PUBLICATION_REJECTED' ? 2 : 1;
  } finally {
    if (ownedStore) await (store as Store & { close?: () => Promise<void> }).close?.();
  }
}
