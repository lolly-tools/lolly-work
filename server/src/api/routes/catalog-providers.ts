/** Catalog provider administration and catalog search. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditEvent } from '../../audit/chain.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { checkAcceptReason } from '../../catalog/accept-cli.ts';
import { extractedHaystack, fieldHaystack } from '../../catalog/asset-meta.ts';
import { createCatalogDelivery } from '../../catalog/delivery.ts';
import { providerDrift } from '../../catalog/drift.ts';
import { type Federation, buildFragment, credentialContext, mapProviderAsset, passesExposure } from '../../catalog/federation.ts';
import { PREVIEW_INPUT_LIMIT, createFilePreview } from '../../catalog/file-preview.ts';
import { INST_PREFIX } from '../../catalog/instance-assets.ts';
import { type AssetIndexEntry, combinedState, entryWindow } from '../../catalog/lifecycle.ts';
import { cutoverProvider, materializeAsset, materializeProvider } from '../../catalog/materialize.ts';
import { createProviderFetch } from '../../catalog/providers/egress.ts';
import { invalidateAccessTokens } from '../../catalog/providers/oauth.ts';
import { createProvider } from '../../catalog/providers/registry.ts';
import { providerSetupRevision } from '../../catalog/providers/setup-oauth.ts';
import { providerWire, readProviderConfigBody, registerProviderSetupRoutes } from '../../catalog/providers/setup-routes.ts';
import { validateGuidedProvider } from '../../catalog/providers/setup.ts';
import type { ProviderRecord } from '../../catalog/providers/types.ts';
import { extractProvenance, verifyLollyExport } from '../../catalog/publish.ts';
import type { PartnerRightsState } from '../../catalog/rights-mode.ts';
import { composeRightsRecords, loadRightsEngine } from '../../catalog/rights.ts';
import { type ServedIndexer, licenceGate } from '../../catalog/served-index.ts';
import { visibleSourceStatuses } from '../../catalog/source-status.ts';
import { hideEntryTags, loadTagRules } from '../../catalog/tag-rules.ts';
import type { InstanceConfig, Secrets } from '../../config/instance.ts';
import { sealSecret, secretFingerprint } from '../../lib/crypto.ts';
import type { PinLookup } from '../../programmes/rights.ts';
import { isProgrammeScoped, partnerGroupsOf } from '../../programmes/types.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import { type WorkerConfig, WorkerError } from '../../render/worker-client.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { PROVIDER_PUBLISH_BYTES } from '../body-limits.ts';
import { createRouter, readJson, readRaw, sendError, sendJson } from '../router.ts';
import { type ProviderReach } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface CatalogProviderRoutesWiring {
  readonly providersReady: Promise<void>;
  readonly store: Store;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly router: ReturnType<typeof createRouter>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly config: InstanceConfig;
  readonly secrets: Secrets;
  readonly providerFetch: ReturnType<typeof createProviderFetch>;
  readonly federation: Federation;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly blobs: BlobStore;
  readonly bustInstanceCatalog: () => void;
  readonly serving: { maxProviderAssets: number; pagedProviderThreshold: number; extCache: { maxBytes: number; maxItemBytes: number; }; };
  readonly catalogDelivery: ReturnType<typeof createCatalogDelivery>;
  readonly refreshCatalogPreparation: () => Promise<void>;
  readonly servedIndex: ServedIndexer;
  readonly providerVisibleTo: (rec: ProviderRecord, groups: string[]) => boolean;
  readonly renderWorker: WorkerConfig | undefined;
  readonly INERT_BYTES: Readonly<Record<string, string>>;
  readonly partnerRightsReady: Promise<PartnerRightsState>;
  readonly pinsNow: () => Promise<PinLookup>;
  readonly providerReach: (rec: ProviderRecord, groups: string[]) => Promise<ProviderReach>;
  readonly reachesAsset: (reach: ProviderReach, asset: { folder?: string; }) => boolean;
}

export function registerCatalogProviderRoutes(wiring: CatalogProviderRoutesWiring) {
  const { providersReady, store, memberOf, router, requireAction, config, secrets, providerFetch, federation, audit, blobs, bustInstanceCatalog, serving, catalogDelivery, refreshCatalogPreparation, servedIndex, providerVisibleTo, renderWorker, INERT_BYTES, partnerRightsReady, pinsNow, providerReach, reachesAsset } = wiring;

  // ── catalog providers control plane (plans/17 §10) ────────────────────────
  const dbManagedProvider = async (res: ServerResponse, id: string): Promise<ProviderRecord | null> => {
    await providersReady;
    const rec = await store.getProvider(id);
    if (!rec) {
      sendError(res, 404, 'NOT_FOUND', 'no such provider');
      return null;
    }
    if (rec.managedBy === 'config') {
      sendError(res, 409, 'CONFIG_MANAGED', 'this provider is managed by instance.json — edit the file and redeploy');
      return null;
    }
    return rec;
  };

  const providerSetupActor = async (req: IncomingMessage, action: string) => {
    const user = await memberOf(req);
    return user && evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, action, ['*'], await store.listGrants()) ? user : null;
  };
  registerProviderSetupRoutes(router, { requireAction, store, baseUrl: config.instance.baseUrl, credentialSecret: secrets.credential,
    fetchImpl: providerFetch, ready: providersReady, invalidate: id => federation.invalidate(id), audit,
    owner: req => providerSetupActor(req, 'catalog.provider.credential'), manager: req => providerSetupActor(req, 'catalog.provider.manage'),
  });

  router.add('GET', '/api/v1/catalog/providers/:id', async (req, res, ctx) => {
    if (!(await requireAction(req, res, 'catalog.provider.read'))) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    sendJson(res, 200, providerWire(rec));
  });

  router.add('PUT', '/api/v1/catalog/providers/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.manage');
    if (!user) return;
    const rec = await dbManagedProvider(res, ctx.params.id as string);
    if (!rec) return;
    const body = (await readJson(req)) as Record<string, unknown> | null;
    const cfg = readProviderConfigBody(body);
    if ('error' in cfg) return sendError(res, 400, 'INVALID_INPUT', cfg.error);
    const next: ProviderRecord = {
      ...rec,
      ...(cfg.label ? { label: cfg.label } : {}),
      ...(cfg.options ? { options: cfg.options } : {}),
      ...(cfg.mapping ? { mapping: cfg.mapping } : {}),
      ...(cfg.exposure ? { exposure: cfg.exposure } : {}),
      ...(cfg.sync ? { sync: cfg.sync } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (body?.setupVersion !== undefined) {
      if (rec.enabled) return sendError(res, 409, 'PROVIDER_ENABLED', 'Disable the source before changing guided settings.');
      const problem = body.setupVersion !== 1 ? 'unsupported setup version' : validateGuidedProvider(next);
      if (problem) return sendError(res, 400, 'INVALID_INPUT', problem);
    }
    await store.putProvider(next);
    federation.invalidate(rec.id); // mapping/exposure changes re-map on next compose
    await audit(`user:${user.id}`, 'catalog.provider.update', `provider:${rec.id}`, {
      before: { label: rec.label, options: rec.options, mapping: rec.mapping, exposure: rec.exposure, sync: rec.sync },
      after: { label: next.label, options: next.options, mapping: next.mapping, exposure: next.exposure, sync: next.sync },
    });
    sendJson(res, 200, providerWire(next));
  });

  router.add('DELETE', '/api/v1/catalog/providers/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.manage');
    if (!user) return;
    const rec = await dbManagedProvider(res, ctx.params.id as string);
    if (!rec) return;
    if (rec.enabled) return sendError(res, 409, 'PROVIDER_ENABLED', 'disable the provider before deleting it');
    await store.deleteProvider(rec.id);
    federation.invalidate(rec.id);
    await audit(`user:${user.id}`, 'catalog.provider.delete', `provider:${rec.id}`, { kind: rec.kind });
    sendJson(res, 200, { ok: true });
  });

  // Write-only credential path (plans/17 §5): seal → verify health → swap.
  // The plaintext is never stored, logged, audited, or returned - the response
  // carries only the fingerprint and the health result.
  router.add('PUT', '/api/v1/catalog/providers/:id/credential', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.credential');
    if (!user) return;
    const rec = await dbManagedProvider(res, ctx.params.id as string);
    if (!rec) return;
    const body = (await readJson(req)) as { secret?: string; expiresAt?: unknown } | null;
    if (typeof body?.secret !== 'string' || body.secret.length < 8) {
      return sendError(res, 400, 'INVALID_INPUT', 'secret required (min 8 chars)');
    }
    // Operator-stated expiry (plans/36 §2): the vendor's schedule, optional.
    let expiresAt: string | undefined;
    if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
      const t = Date.parse(String(body.expiresAt));
      if (!Number.isFinite(t)) return sendError(res, 400, 'INVALID_INPUT', 'expiresAt must be a date (e.g. 2026-12-01)');
      expiresAt = new Date(t).toISOString();
    }
    if (!secrets.credential) {
      return sendError(res, 409, 'CREDENTIAL_SECRET_MISSING', 'set LW_CREDENTIAL_SECRET before storing provider credentials');
    }
    let health: { ok: boolean; detail?: string };
    try {
      health = await createProvider(rec, body.secret, { fetchImpl: providerFetch }).healthCheck();
    } catch (err) {
      health = { ok: false, detail: (err as Error).message };
    }
    if (!health.ok) {
      return sendError(res, 409, 'PROVIDER_UNHEALTHY', `credential rejected by health check: ${health.detail ?? 'unknown'}`);
    }
    const fingerprint = secretFingerprint(body.secret);
    await store.putProviderCredential(rec.id, {
      ciphertext: sealSecret(body.secret, secrets.credential, credentialContext(rec.id)),
      fingerprint,
      updatedAt: new Date().toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
    });
    federation.invalidate(rec.id);
    invalidateAccessTokens(rec.id); // OAuth kinds: cached access tokens die with the rotated grant
    await audit(`user:${user.id}`, 'catalog.provider.credential', `provider:${rec.id}`, {
      fingerprint, rotatedFrom: rec.credentialFingerprint ?? null, ...(expiresAt ? { expiresAt } : {}),
    });
    sendJson(res, 200, { fingerprint, health }, { 'cache-control': 'no-store' });
  });

  router.add('DELETE', '/api/v1/catalog/providers/:id/credential', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.credential');
    if (!user) return;
    const rec = await dbManagedProvider(res, ctx.params.id as string);
    if (!rec) return;
    await store.putProviderCredential(rec.id, null);
    // A credential-less provider can't serve - force the kill switch off too.
    if (rec.enabled) await store.putProvider({ ...rec, enabled: false, updatedAt: new Date().toISOString() });
    federation.invalidate(rec.id);
    invalidateAccessTokens(rec.id);
    await audit(`user:${user.id}`, 'catalog.provider.credential', `provider:${rec.id}`, {
      cleared: true, rotatedFrom: rec.credentialFingerprint ?? null, forcedDisable: rec.enabled,
    });
    sendJson(res, 200, { ok: true, disabled: true });
  });

  router.add('POST', '/api/v1/catalog/providers/:id/enable', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.credential');
    if (!user) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    if (rec.managedBy === 'config') return sendError(res, 409, 'CONFIG_MANAGED', 'set enabled in instance.json for config-managed providers');
    const body = (await readJson(req)) as { setupRevision?: unknown } | null;
    if (body?.setupRevision !== undefined && (typeof body.setupRevision !== 'string' || body.setupRevision !== providerSetupRevision(rec))) return sendError(res, 409, 'SETUP_CHANGED', 'Source settings or credential changed. Test the saved source again before enabling.');
    let health: { ok: boolean; detail?: string };
    try {
      health = await federation.instantiate(rec).healthCheck();
    } catch (err) {
      health = { ok: false, detail: (err as Error).message };
    }
    if (!health.ok) return sendError(res, 409, 'PROVIDER_UNHEALTHY', `cannot enable: ${health.detail ?? 'health check failed'}`);
    let toEnable = rec;
    if (body?.setupRevision !== undefined) {
      const current = await store.getProvider(rec.id);
      if (!current || providerSetupRevision(current) !== body.setupRevision) return sendError(res, 409, 'SETUP_CHANGED', 'Source changed during the health check. Test it again.');
      if (!(await providerSetupActor(req, 'catalog.provider.credential'))) return sendError(res, 403, 'FORBIDDEN', 'Your permission changed during activation.');
      toEnable = current;
    }
    await store.putProvider({ ...toEnable, enabled: true, updatedAt: new Date().toISOString() });
    await audit(`user:${user.id}`, 'catalog.provider.enable', `provider:${rec.id}`);
    sendJson(res, 200, { ok: true, enabled: true });
  });

  router.add('POST', '/api/v1/catalog/providers/:id/disable', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.credential');
    if (!user) return;
    const rec = await dbManagedProvider(res, ctx.params.id as string);
    if (!rec) return;
    await store.putProvider({ ...rec, enabled: false, updatedAt: new Date().toISOString() });
    federation.invalidate(rec.id); // fragment drops from the feed immediately
    await audit(`user:${user.id}`, 'catalog.provider.disable', `provider:${rec.id}`);
    sendJson(res, 200, { ok: true, enabled: false });
  });

  router.add('POST', '/api/v1/catalog/providers/:id/sync', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.manage');
    if (!user) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    await audit(`user:${user.id}`, 'catalog.provider.sync', `provider:${rec.id}`);
    try {
      const fragment = await federation.sync(rec);
      // skipped/notes ride the result rather than the log (plans/33 §5): a sync
      // that mapped none of what it read must say so where the operator looks.
      sendJson(res, 200, {
        ok: true, assetCount: fragment.assets.length, syncedAt: fragment.syncedAt, hash: fragment.hash,
        ...(fragment.skipped ? { skipped: fragment.skipped } : {}),
        ...(fragment.notes?.length ? { notes: fragment.notes } : {}),
        ...(fragment.truncated ? { truncated: true } : {}),
      });
    } catch (err) {
      sendError(res, 502, 'PROVIDER_UNAVAILABLE', `sync failed: ${(err as Error).message}`);
    }
  });

  // The exit (plans/27 §5): materialize a provider's bytes into the instance's
  // own BlobStore. Admin governance (catalog.provider.manage); the provider stays
  // enabled - this only mints instance-owned copies. Body: {remoteId?} for one
  // asset, {section?} for a folder, else the whole provider.
  router.add('POST', '/api/v1/catalog/providers/:id/materialize', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.manage');
    if (!user) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    const body = (await readJson(req)) as { remoteId?: string; section?: string } | null;
    const filter = { ...(body?.remoteId ? { remoteId: body.remoteId } : {}), ...(body?.section ? { section: body.section } : {}) };
    try {
      const { results, skipped, errors } = await materializeProvider({ store, blobs, federation }, rec, filter);
      // New instance-owned bytes exist, so the render cache key's instance half
      // moves with them (plans/31 §6) - the same ripple a new version causes.
      if (results.length) bustInstanceCatalog();
      const embedded = results.filter((r) => r.credential === 'embedded').length;
      // Always audit what succeeded, even on a partial run - the copies persist
      // (idempotent, a re-run resumes), so they must leave a trail.
      await audit(`user:${user.id}`, 'catalog.provider.materialize', `provider:${rec.id}`, { count: results.length, skipped, credentialsFound: embedded, failed: errors.length });
      sendJson(res, 200, { ok: errors.length === 0, materialized: results.length, skipped, credentialsFound: embedded, assets: results, ...(errors.length ? { errors } : {}) }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendError(res, 502, 'MATERIALIZE_FAILED', (err as Error).message);
    }
  });

  // Search-and-import (plans/30 §3.1): snapshot ONE provider asset into inst/* - the
  // curation gate for sources like Penpot whose media lives only in search, never in
  // the auto-federated feed. Uses the driver's getAsset seam (single-asset fetch by
  // remoteId) and falls back to a listAssets scan for providers that don't implement
  // it. Admin-gated like materialize; the result is a pin - the owner-gated cutover
  // still owns it fully later.
  router.add('POST', '/api/v1/catalog/providers/:id/import', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.manage');
    if (!user) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    const body = (await readJson(req)) as { remoteId?: string } | null;
    const remoteId = body?.remoteId;
    if (typeof remoteId !== 'string' || !remoteId) return sendError(res, 400, 'INVALID_INPUT', 'remoteId required');
    const deps = { store, blobs, federation };
    try {
      const provider = federation.instantiate(rec);
      let result: Awaited<ReturnType<typeof materializeAsset>>;
      if (provider.getAsset) {
        const asset = await provider.getAsset(remoteId);
        if (!asset) return sendError(res, 404, 'NOT_FOUND', 'no such asset on the provider');
        result = await materializeAsset(deps, rec, asset);
      } else {
        const { results } = await materializeProvider(deps, rec, { remoteId });
        if (!results.length) return sendError(res, 404, 'NOT_FOUND', 'asset not found in the provider feed');
        result = results[0]!;
      }
      bustInstanceCatalog(); // one more instance-owned asset (plans/31 §6)
      await audit(`user:${user.id}`, 'catalog.provider.import', `provider:${rec.id}`, { remoteId, inst: result.id, credential: result.credential });
      sendJson(res, 200, { ok: true, imported: result }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendError(res, 502, 'IMPORT_FAILED', (err as Error).message);
    }
  });

  // Cutover: move identities ext/* → inst/*, migrate lifecycle/holds/credentials/
  // grants, alias old URLs, then disable the provider. Owner-gated because it
  // flips the kill switch (catalog.provider.credential, like enable/disable).
  router.add('POST', '/api/v1/catalog/providers/:id/cutover', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.credential');
    if (!user) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    if (federation.instantiate(rec).capabilities.originals === false) return sendError(res, 422, 'ORIGINALS_UNAVAILABLE', 'This source provides renditions only; protected originals are required for DAM cutover.');
    const { migrated } = await cutoverProvider({ store, blobs, federation }, rec);
    if (migrated) bustInstanceCatalog(); // identities moved into inst/* (plans/31 §6)
    // A db-managed provider is disabled here (its job is done). A config-managed
    // one can only be turned off in instance.json, but that's fine: its ext
    // entries are shadowed by the instance copies and old URLs alias - so it
    // does no harm enabled, and the operator removes the config entry when ready.
    if (rec.managedBy !== 'config') {
      await store.putProvider({ ...rec, enabled: false, updatedAt: new Date().toISOString() });
    }
    federation.invalidate(rec.id);
    const enabled = rec.managedBy === 'config' ? rec.enabled : false;
    await audit(`user:${user.id}`, 'catalog.provider.cutover', `provider:${rec.id}`, { migrated, disabled: !enabled });
    sendJson(res, 200, { ok: true, migrated, enabled, configManaged: rec.managedBy === 'config' });
  });

  // The drift report (plans/33 §2b): which materialized copies have fallen
  // behind their source - the cadence check during a staged exit. Read-only and
  // gated like the other provider reads: it stores nothing, materializes
  // nothing, and names the remedy rather than running it. The comparison needs
  // TODAY's upstream state, so it builds a fragment live instead of reading the
  // cached one (which can be a TTL stale, and is absent entirely for a provider
  // that cutover already disabled).
  router.add('GET', '/api/v1/catalog/providers/:id/drift', async (req, res, ctx) => {
    if (!(await requireAction(req, res, 'catalog.provider.read'))) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    try {
      const fragment = await buildFragment(rec, federation.instantiate(rec), Date.now, { maxAssets: serving.maxProviderAssets });
      const report = providerDrift(rec.id, fragment.assets, await store.listInstanceAssets());
      sendJson(res, 200, report, { 'cache-control': 'no-store' });
    } catch (err) {
      sendError(res, 502, 'PROVIDER_UNAVAILABLE', `drift check failed: ${(err as Error).message}`);
    }
  });

  // Publish out (plans/27 §10): push a lolly-generated export INTO a destination
  // provider (Optimizely CMP). Owner-grantable (catalog.provider.publish), narrow
  // by construction - the export must carry lolly's C2PA export assertion, so a
  // federated or pack asset can never be pushed out. The bytes ride the raw body;
  // name/format are query params. Audited per publish with the export's
  // provenance chain, so lolly-made media stays attributable downstream.
  router.add('POST', '/api/v1/catalog/providers/:id/publish', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.provider.publish');
    if (!user) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    if (!rec.enabled) return sendError(res, 410, 'PROVIDER_DISABLED', 'this provider is disabled');
    const provider = federation.instantiate(rec);
    if (!provider.capabilities.publish || !provider.publishAsset) {
      return sendError(res, 409, 'PUBLISH_UNSUPPORTED', 'this provider does not accept published exports');
    }
    const name = ctx.url.searchParams.get('name');
    const format = ctx.url.searchParams.get('format');
    if (!name || !format || !/^[a-z0-9]+$/i.test(format)) return sendError(res, 400, 'INVALID_INPUT', 'name and format query params required');
    let bytes: Buffer;
    try {
      bytes = await readRaw(req, PROVIDER_PUBLISH_BYTES);
    } catch {
      return sendError(res, 413, 'PAYLOAD_TOO_LARGE', `export exceeds the ${PROVIDER_PUBLISH_BYTES / (1024 * 1024)} MiB publish cap`);
    }
    if (!bytes.length) return sendError(res, 400, 'INVALID_INPUT', 'empty export body');
    const gate = await verifyLollyExport(bytes, format);
    if (!gate.ok) return sendError(res, 422, 'NOT_LOLLY_EXPORT', gate.detail ?? 'only lolly exports may be published');
    const provenance = extractProvenance(bytes, format);
    try {
      const contentType = req.headers['content-type'] ?? 'application/octet-stream';
      // `bytes` is already a Buffer (a Uint8Array) - pass it through, don't re-copy.
      const result = await provider.publishAsset({ bytes, name, format, contentType });
      await audit(`user:${user.id}`, 'catalog.provider.publish', `provider:${rec.id}`, {
        remoteId: result.remoteId, name, format, size: bytes.length,
        provenance: provenance?.ingredients.map((i) => i.assetId) ?? [],
      });
      sendJson(res, 200, { ok: true, remoteId: result.remoteId, ...(result.url ? { url: result.url } : {}) }, { 'cache-control': 'no-store' });
    } catch (err) {
      sendError(res, 502, 'PUBLISH_FAILED', (err as Error).message);
    }
  });

  router.add('GET', '/api/v1/catalog/providers/:id/health', async (req, res, ctx) => {
    if (!(await requireAction(req, res, 'catalog.provider.read'))) return;
    await providersReady;
    const rec = await store.getProvider(ctx.params.id as string);
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    try {
      sendJson(res, 200, await federation.instantiate(rec).healthCheck());
    } catch (err) {
      sendJson(res, 200, { ok: false, detail: (err as Error).message });
    }
  });

  router.add('POST', '/api/v1/catalog/publication/accept', async (req, res) => {
    const actor = await requireAction(req, res, 'instance.config');
    if (!actor) return;
    const rawBody = await readJson(req);
    if (rawBody !== null && (typeof rawBody !== 'object' || Array.isArray(rawBody))) {
      return sendError(res, 400, 'INVALID_INPUT', 'expected an object body');
    }
    const body = (rawBody ?? {}) as Record<string, unknown>;
    if (body.reset !== undefined && typeof body.reset !== 'boolean') {
      return sendError(res, 400, 'INVALID_INPUT', 'reset must be a boolean');
    }
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
      return sendError(res, 400, 'INVALID_INPUT', 'dryRun must be a boolean');
    }
    let reason: string | undefined;
    if (body.reason !== undefined) {
      if (typeof body.reason !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'reason must be a string');
      try { reason = checkAcceptReason(body.reason); }
      catch (err) { return sendError(res, 400, 'INVALID_INPUT', (err as Error).message); }
    }
    const reset = body.reset === true;
    const dryRun = body.dryRun === true;
    const result = await catalogDelivery.accept({ reset, dryRun });
    let auditSeq: number | undefined;
    if (!dryRun) {
      await refreshCatalogPreparation();
      const event = await audit(`user:${actor.id}`, 'catalog.publication.accept', `catalog:generation:${result.publication.generation}`, {
        reset,
        seq: result.seq,
        generation: result.publication.generation,
        digest: result.publication.digest,
        previous: result.previous,
        ...(reason ? { reason } : {}),
      });
      auditSeq = event.seq;
    }
    sendJson(res, 200, {
      ok: true,
      dryRun,
      reset,
      seq: result.seq,
      publication: result.publication,
      previous: result.previous,
      ...(auditSeq !== undefined ? { auditSeq } : {}),
    }, { 'cache-control': 'private, no-store' });
  });

  // ── catalog search (plans/17 §9): composed index + live provider fan-out ──
  router.add('GET', '/api/v1/catalog/sources', async (req, res) => {
    const user = await requireAction(req, res, 'catalog.read'); if (!user) return;
    await providersReady;
    const fragments = await federation.fragments({ background: true });
    // The memoised feed already holds what this caller is served, lifecycle
    // applied; the provider rows are read without their large fragments.
    const visible = (await servedIndex.forCaller({ groups: user.groups, background: true })).index;
    const sources = visibleSourceStatuses(await store.listProviders({ includeFragment: false }), fragments, user.groups, new Set((visible.assets ?? []).map(a => a.id)), providerVisibleTo);
    const canManage = evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'catalog.provider.manage', ['*'], await store.listGrants());
    sendJson(res, 200, { sources, canManage, scope: user.id }, { 'cache-control': 'private, no-store' });
  });
  router.add('POST', '/api/v1/catalog/file-preview', async (req, res) => {
    if (!(await requireAction(req, res, 'catalog.read'))) return;
    if (!renderWorker) return sendError(res, 501, 'PREVIEW_UNAVAILABLE', 'This instance has no preview service.');
    const controller = new AbortController(); const disconnected = () => { if (!res.writableFinished) controller.abort(); }; res.once('close', disconnected);
    try {
      const bytes = await readRaw(req, PREVIEW_INPUT_LIMIT);
      const output = await createFilePreview(renderWorker, bytes, controller.signal);
      if (!(await requireAction(req, res, 'catalog.read'))) return;
      res.writeHead(200, { 'content-type': 'application/pdf', ...INERT_BYTES, 'cache-control': 'private, no-store', 'content-length': String(output.length) }); res.end(output);
    } catch (error) { const status = error instanceof WorkerError ? error.status : 422; sendError(res, status, 'PREVIEW_FAILED', 'This file could not be converted within the preview limits.'); }
    finally { res.removeListener('close', disconnected); }
  });

  /** The licence gate for a partner's live search results, or null when none applies (plans/82 M4). */
  const liveSearchGate = async (user: UserRecord): Promise<((entry: AssetIndexEntry) => boolean) | null> => {
    if ((await partnerRightsReady).mode !== 'gate' || !isProgrammeScoped(user.groups, user.role)) return null;
    const [engine, marks, licences, choices, pins] = await Promise.all([loadRightsEngine(), store.listAssetRightsMarks(), store.listAssetLicences(), store.listRightsChoices(), pinsNow()]);
    const keep = licenceGate(engine, new Set(partnerGroupsOf(user.groups)), choices, pins);
    return (entry) => keep(composeRightsRecords(engine, [entry], marks, licences)[0]!);
  };

  router.add('GET', '/api/v1/catalog/search', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.read');
    if (!user) return;
    const q = (ctx.url.searchParams.get('q') ?? '').trim().toLowerCase();
    if (!q) return sendError(res, 400, 'INVALID_INPUT', 'q required');
    if (q.length > 300) return sendError(res, 400, 'INVALID_INPUT', 'q is longer than 300 characters');
    for (const key of ['tag', 'type', 'types', 'section', 'collection', 'taxonomyKind', 'taxonomyId', 'cursor']) {
      if (ctx.url.searchParams.has(key)) return sendError(res, 400, 'UNSUPPORTED_FILTER', 'Live search supports only text and source. Use indexed browse for exact filters.');
    }
    const scope = ctx.url.searchParams.get('scope');
    if (scope && scope !== 'shared') return sendError(res, 400, 'INVALID_INPUT', 'scope must be shared when supplied');
    const source = ctx.url.searchParams.get('source')?.trim();
    if (source && source.length > 300) return sendError(res, 400, 'INVALID_INPUT', 'source is longer than 300 characters');
    const limit = Math.min(Math.max(Number(ctx.url.searchParams.get('limit') ?? 50) || 50, 1), 200);
    await providersReady;

    // Local pass: the caller's memoised feed (pack index + synced fragments +
    // instance assets, lifecycle-applied; catalog/served-index.ts). A pack with
    // no index still composes, so federated-only instances still search.
    const lifecycleRows = await store.listLifecycle();
    const lifecycleById = new Map(lifecycleRows.map((r) => [r.assetId, r]));
    // The overlay is loaded here too: the feed carries its fields and
    // supersession, and the haystack below folds its OCR text (which is kept
    // OFF the feed) in beside them (plans/31 section 7).
    const metas = await store.listAssetMeta();
    const metaById = new Map(metas.map((m) => [m.assetId, m]));
    const composed = (await servedIndex.forCaller({ groups: user.groups })).index;
    // A partner programme member gets live results only for what their feed holds
    // (plans/82 M1): a provider asset sync left out (past sync.maxAssets, say) is
    // not theirs, so its name, tags and files never reach them through search.
    const feedIds = isProgrammeScoped(user.groups, user.role) ? new Set((composed.assets ?? []).map((entry) => entry.id)) : null;
    // The haystack folds the org's own field values (plans/31 section 4) and
    // the asset's on-device OCR text (section 7) alongside id, name, description
    // and tags: a value an org files an asset under, or a word printed on the
    // asset itself, is a value they will look it up by. The OCR text comes off
    // the overlay by id rather than off the entry, because it is deliberately
    // not carried on the feed.
    const matches = (e: AssetIndexEntry): boolean =>
      [e.id, e.name, e.description, ...(Array.isArray(e.tags) ? e.tags : []), ...fieldHaystack({ fields: e.fields }), ...extractedHaystack(metaById.get(e.id), e)]
        .some((v) => typeof v === 'string' && v.toLowerCase().includes(q));
    const results = new Map<string, unknown>();
    for (const e of composed.assets ?? []) {
      if ((scope !== 'shared' || e.provider || e.id.startsWith(INST_PREFIX)) && (!source || (e.provider ?? (e.id.startsWith(INST_PREFIX) ? 'instance' : 'pack')) === source) && matches(e)) results.set(e.id, e);
      if (results.size >= limit) break;
    }

    // Live pass: providers that search server-side may know assets the synced
    // fragment hasn't picked up yet. Bounded per provider; failures reported,
    // never fatal.
    const missed: string[] = [];
    const candidates = (await store.listProviders({ includeFragment: false })).filter((rec) => rec.enabled && (!source || rec.id === source));
    const reaches = new Map(await Promise.all(candidates.map(async (rec) => [rec.id, await providerReach(rec, user.groups)] as const)));
    const live = candidates.filter((rec) => reaches.get(rec.id));
    // Live results lose hidden tags the same way the feed's entries do.
    const tagRules = await loadTagRules(store);
    // And for a partner with the licence gate on, the gate the feed applies
    // (plans/82 M4), over the entry with its marks and licence records composed.
    const liveGate = await liveSearchGate(user);
    await Promise.all(live.map(async (rec) => {
      try {
        const provider = federation.instantiate(rec);
        if (!provider.capabilities.search || !provider.searchAssets) return;
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000));
        const found = await Promise.race([provider.searchAssets(q, limit), timeout]);
        for (const a of found) {
          // Live results pass the SAME gates as synced fragments: the admin's
          // exposure slice, then this instance's lifecycle overlays.
          if (!passesExposure(rec, a)) continue;
          // A partner given only some folders of this provider gets results from those folders only.
          if (!reachesAsset(reaches.get(rec.id) ?? null, a)) continue;
          const entry = hideEntryTags(mapProviderAsset(rec, a), tagRules);
          if (feedIds && !feedIds.has(entry.id)) continue;
          if (liveGate && !liveGate(entry)) continue;
          const row = lifecycleById.get(entry.id);
          const { state, upstreamExpired } = combinedState(row, entryWindow(entry), Date.now());
          if (state === 'revoked' || state === 'scheduled' || (state === 'expired' && (upstreamExpired || row?.onExpiry !== 'warn'))) continue;
          if (!results.has(entry.id) && results.size < limit) results.set(entry.id, entry);
        }
      } catch {
        missed.push(rec.id);
      }
    }));
    sendJson(res, 200, {
      q, results: [...results.values()], complete: false, countsScope: 'candidates', limit, capabilities: { liveFilters: ['q', 'source', 'scope'] }, ...(missed.length ? { providersUnavailable: missed } : {}),
    }, { 'cache-control': 'private, max-age=30' });
  });
}
