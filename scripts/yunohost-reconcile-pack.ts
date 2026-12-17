#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * Reconcile an unsigned custom YunoHost pack directory (<data_dir>/pack) at
 * service start before server/src/main.ts opens HTTP traffic.
 *
 * Signed release packs (carrying catalog/tools/index.sig.json) remain strictly
 * read-only and fail closed on in-place tampering (Issue #455). When an admin
 * replaces <data_dir>/pack with a custom unsigned pack built by
 * scripts/build-instance-pack.ts (deploy/yunohost/doc/ADMIN.md) and restarts
 * lolly-work, its digest changes at the same catalogPublicationGeneration; this
 * pre-start step runs `catalog accept --reset` so seq advances monotonically
 * with an audit record instead of serving 503 PUBLICATION_REJECTED.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveAuditMacKey } from '../server/src/audit/chain.ts';
import { runCatalogAcceptCommand } from '../server/src/catalog/accept-cli.ts';
import { loadConfig, parseAutoMigrate, type InstanceConfig } from '../server/src/config/instance.ts';
import { migrationDatabaseUrl, runMigrations } from '../server/src/store/migrate.ts';
import type { Store } from '../server/src/store/types.ts';

export interface ReconcileYunohostPackResult {
  accepted: boolean;
}

export async function reconcileYunohostPack(opts: {
  env?: NodeJS.ProcessEnv;
  config?: InstanceConfig;
  store?: Store;
  log?: (line: string) => void;
  error?: (line: string) => void;
} = {}): Promise<ReconcileYunohostPackResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string) => console.log(`[lolly-work] ${line}`));
  const printErr = opts.error ?? ((line: string) => console.error(`[lolly-work] ${line}`));
  const config = opts.config ?? loadConfig(env.LW_CONFIG);
  const packRoot = resolve(config.instance.pack);
  if (!existsSync(packRoot)) {
    return { accepted: false };
  }

  // Never auto-reset a pack carrying a static publisher signature: in-place
  // edits to a signed release pack must fail closed with PACK_MODIFIED_AFTER_SIGNING.
  if (existsSync(join(packRoot, 'catalog', 'tools', 'index.sig.json'))) {
    return { accepted: false };
  }

  if (!opts.store && !env.DATABASE_URL?.trim()) {
    return { accepted: false };
  }

  const ownedStore = !opts.store;
  if (ownedStore && parseAutoMigrate(env)) {
    const migrationUrl = migrationDatabaseUrl(env) ?? env.DATABASE_URL!;
    await runMigrations(migrationUrl);
  }

  const store = opts.store ?? await (async () => {
    const { createPostgresStore } = await import('../server/src/store/postgres.ts');
    const created = await createPostgresStore(env.DATABASE_URL!);
    if (env.LW_SESSION_SECRET) created.setAuditMacKey?.(deriveAuditMacKey(env.LW_SESSION_SECRET));
    return created;
  })();

  try {
    const probeCode = await runCatalogAcceptCommand(['--dry-run'], env, {
      store,
      config,
      log: () => {},
      error: () => {},
    });
    if (probeCode !== 2) {
      return { accepted: false };
    }
    const acceptCode = await runCatalogAcceptCommand(
      ['--reset', '--reason', 'YunoHost custom pack updated on disk'],
      env,
      { store, config, log, error: printErr },
    );
    if (acceptCode !== 0) {
      throw new Error(`catalog accept --reset exited with status ${acceptCode}`);
    }
    return { accepted: true };
  } finally {
    if (ownedStore) await (store as Store & { close?: () => Promise<void> }).close?.();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  reconcileYunohostPack().catch((err: unknown) => {
    console.error(`[lolly-work] pack reconciliation failed: ${(err as Error).message}`);
    process.exit(1);
  });
}
