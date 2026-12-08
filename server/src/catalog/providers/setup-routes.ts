import type { IncomingMessage, ServerResponse } from 'node:http';
import { type createRouter, readJson, sendError, sendJson } from '../../api/router.ts';
import type { UserRecord } from '../../store/types.ts';
import { mapProviderAsset, passesExposure } from '../federation.ts';
import { createProvider } from './registry.ts';
import { providerOAuthInfo, registerProviderOAuth } from './setup-oauth.ts';
import { previewGuidedProvider } from './setup-preview.ts';
import { PROVIDER_SETUPS, validateGuidedProvider } from './setup.ts';
import { noDetailShapeLine, noShapeLine, renderShapeReport, type ProviderShapeReport } from './shape.ts';
import { PROVIDER_KINDS, type ProviderKind, type ProviderRecord } from './types.ts';

// Wire shape: never the ciphertext, never the fragment body - config, a
// credential fingerprint, and slim runtime state.
export const providerWire = (rec: ProviderRecord) => ({
  id: rec.id, kind: rec.kind, label: rec.label, managedBy: rec.managedBy, enabled: rec.enabled,
  options: rec.options, mapping: rec.mapping, exposure: rec.exposure, sync: rec.sync,
  guidedSetupAvailable: rec.managedBy === 'db' && !validateGuidedProvider(rec),
  credential: rec.credentialFingerprint
    ? {
        fingerprint: rec.credentialFingerprint,
        updatedAt: rec.credentialUpdatedAt ?? null,
        expiresAt: rec.credentialExpiresAt ?? null,
        // Days until the operator-stated expiry (negative = past it); null
        // when no date was stated - unknown is unknown, never zero.
        expiresInDays: rec.credentialExpiresAt
          ? Math.floor((new Date(rec.credentialExpiresAt).getTime() - Date.now()) / 86_400_000)
          : null,
      }
    : null,
  createdAt: rec.createdAt, updatedAt: rec.updatedAt,
  state: {
    lastSyncAt: rec.state.lastSyncAt ?? null,
    lastError: rec.state.lastError ?? null,
    assetCount: rec.state.assetCount,
    // A sync that stopped at a cap says so wherever the operator looks.
    ...(rec.state.fragment?.truncated ? { truncated: true } : {}),
    ...(rec.state.fragment?.notes?.length ? { notes: rec.state.fragment.notes } : {}),
  },
});

export const readProviderConfigBody = (body: Record<string, unknown> | null): Partial<ProviderRecord> | { error: string } => {
  if (!body) return { error: 'body required' };
  const out: Partial<ProviderRecord> = {};
  if (body.kind !== undefined) {
    if (!PROVIDER_KINDS.includes(body.kind as ProviderKind)) return { error: `kind must be one of ${PROVIDER_KINDS.join('|')}` };
    out.kind = body.kind as ProviderKind;
  }
  if (body.label !== undefined) {
    if (typeof body.label !== 'string' || !body.label.trim()) return { error: 'label must be a non-empty string' };
    out.label = body.label.slice(0, 200);
  }
  for (const key of ['options', 'mapping', 'exposure', 'sync'] as const) {
    const v = body[key];
    if (v === undefined) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: `${key} must be an object` };
    (out as Record<string, unknown>)[key] = v;
  }
  const maxAssets = (out.sync as Record<string, unknown> | undefined)?.maxAssets;
  if (maxAssets !== undefined && (typeof maxAssets !== 'number' || !Number.isInteger(maxAssets) || maxAssets < 1 || maxAssets > 10_000_000)) {
    return { error: 'sync.maxAssets must be a whole number, 1-10000000' };
  }
  return out;
};

export function registerProviderSetupRoutes(router: ReturnType<typeof createRouter>, deps: Parameters<typeof registerProviderOAuth>[1] & {
  requireAction(req: IncomingMessage, res: ServerResponse, action: string): Promise<UserRecord | null>;
}) {
  const { store, baseUrl, credentialSecret, ready: providersReady, fetchImpl: providerFetch, requireAction, audit } = deps;
  router.add('GET', '/api/v1/catalog/providers', async (req, res) => {
    if (!(await requireAction(req, res, 'catalog.provider.read'))) return;
    await providersReady;
    sendJson(res, 200, { providers: (await store.listProviders()).map(providerWire) });
  });

  router.add('GET', '/api/v1/catalog/providers/setup', async (req, res) => {
    if (!(await requireAction(req, res, 'catalog.provider.read'))) return;
    sendJson(res, 200, { version: 1, providers: PROVIDER_SETUPS, credentialStorageAvailable: Boolean(credentialSecret), oauth: providerOAuthInfo(baseUrl) }, { 'cache-control': 'no-store' });
  });

  registerProviderOAuth(router, deps);

  router.add('POST', '/api/v1/catalog/providers', async (req, res) => {
    const user = await requireAction(req, res, 'catalog.provider.manage');
    if (!user) return;
    const body = (await readJson(req)) as Record<string, unknown> | null;
    const id = body?.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      return sendError(res, 400, 'INVALID_INPUT', 'id must be a lowercase slug');
    }
    const cfg = readProviderConfigBody(body);
    if ('error' in cfg) return sendError(res, 400, 'INVALID_INPUT', cfg.error);
    if (!cfg.kind || !cfg.label) return sendError(res, 400, 'INVALID_INPUT', 'kind and label required');
    if (body?.setupVersion !== undefined) {
      const problem = body.setupVersion !== 1 ? 'unsupported setup version' : validateGuidedProvider(cfg);
      if (problem) return sendError(res, 400, 'INVALID_INPUT', problem);
    }
    await providersReady;
    if (await store.getProvider(id)) return sendError(res, 409, 'CONFLICT', 'a provider with this id already exists');
    const now = new Date().toISOString();
    const rec: ProviderRecord = {
      id, kind: cfg.kind, label: cfg.label, managedBy: 'db',
      enabled: false, // always born disabled; enabling is its own audited action
      options: cfg.options ?? {}, mapping: cfg.mapping ?? {}, exposure: cfg.exposure ?? {}, sync: cfg.sync ?? {},
      createdBy: user.id, createdAt: now, updatedAt: now,
      state: { assetCount: 0 },
    };
    await store.putProvider(rec);
    await audit(`user:${user.id}`, 'catalog.provider.create', `provider:${id}`, { kind: rec.kind, label: rec.label });
    sendJson(res, 201, providerWire(rec));
  });

  // Dry-run for the console's add wizard: health + a mapped sample, nothing
  // persisted. Registered before the :id routes so 'preview' never binds as an id.
  router.add('POST', '/api/v1/catalog/providers/preview', async (req, res) => {
    const user = await requireAction(req, res, 'catalog.provider.manage');
    if (!user) return;
    const body = (await readJson(req)) as Record<string, unknown> | null;
    const cfg = readProviderConfigBody(body);
    if ('error' in cfg) return sendError(res, 400, 'INVALID_INPUT', cfg.error);
    if (!cfg.kind) return sendError(res, 400, 'INVALID_INPUT', 'kind required');
    if (body?.setupVersion !== undefined) {
      const problem = body.setupVersion !== 1 ? 'unsupported setup version' : validateGuidedProvider(cfg);
      if (problem) return sendError(res, 400, 'INVALID_INPUT', problem);
    }
    const secret = typeof body?.secret === 'string' ? body.secret : undefined;
    const now = new Date().toISOString();
    const rec: ProviderRecord = {
      id: 'preview', kind: cfg.kind, label: 'preview', managedBy: 'db', enabled: false,
      options: cfg.options ?? {}, mapping: cfg.mapping ?? {}, exposure: cfg.exposure ?? {}, sync: {},
      createdAt: now, updatedAt: now, state: { assetCount: 0 },
    };
    await audit(`user:${user.id}`, 'catalog.provider.preview', `provider-kind:${cfg.kind}`);
    if (body?.setupVersion === 1 && body.shape !== true) {
      return sendJson(res, 200, await previewGuidedProvider(rec, secret, providerFetch), { 'cache-control': 'no-store' });
    }
    // --shape (plans/33 §3): the live-verify multiplier. Structure only - key
    // names and value types, never a value - so it answers "what is this field
    // actually called upstream" in one call. Rendered here rather than in the
    // CLI so every surface prints the same text.
    //
    // Shape mode is exclusive: no sample is listed and none is returned, so the
    // whole response is sendable to a driver author by construction. The two
    // modes answer different questions - without it, what would federate; with
    // it, what the tenant's records look like.
    const wantShape = body?.shape === true;
    // With a remoteId, the report on the OTHER call as well: the per-asset
    // detail response the byte path reads, whose wrapper and download-link keys
    // no list page can answer - and those decide whether the exit works.
    const detailId = typeof body?.remoteId === 'string' && body.remoteId ? body.remoteId : undefined;
    try {
      const provider = createProvider(rec, secret, { fetchImpl: providerFetch });
      const health = await provider.healthCheck();
      let shape: ProviderShapeReport | null = null;
      let shapeText: string[] | undefined;
      let detailShape: ProviderShapeReport | null = null;
      let detailShapeText: string[] | undefined;
      if (wantShape && health.ok) {
        if (provider.sampleShape) {
          try {
            shape = await provider.sampleShape();
            shapeText = renderShapeReport(shape);
          } catch (err) {
            shapeText = [`shape report failed: ${(err as Error).message}`];
          }
        } else {
          shapeText = [noShapeLine(cfg.kind)];
        }
        if (detailId) {
          if (provider.detailShape) {
            try {
              detailShape = await provider.detailShape(detailId);
              detailShapeText = renderShapeReport(detailShape);
            } catch (err) {
              detailShapeText = [`detail shape report failed: ${(err as Error).message}`];
            }
          } else {
            detailShapeText = [provider.sampleShape ? noDetailShapeLine(cfg.kind) : noShapeLine(cfg.kind)];
          }
        }
      }
      if (wantShape) {
        return sendJson(res, 200, {
          health, shape, ...(shapeText ? { shapeText } : {}),
          ...(detailId ? { detailShape, ...(detailShapeText ? { detailShapeText } : {}) } : {}),
        }, { 'cache-control': 'no-store' });
      }
      if (!health.ok) return sendJson(res, 200, { health, sample: [] });
      try {
        const page = await provider.listAssets();
        // The sample passes the SAME exposure gate a real sync applies
        // (buildFragment): a dry run that showed assets federation would refuse
        // is worse than no dry run, because the operator enables on the
        // strength of it. What the slice removed is counted, so an empty sample
        // names its own cause instead of reading as an empty tenant.
        const kept = page.assets.filter((a) => passesExposure(rec, a));
        const excludedByExposure = page.assets.length - kept.length;
        const sample = kept.slice(0, 10).map((a) => mapProviderAsset(rec, a));
        return sendJson(res, 200, {
          health, sample, sampleTotal: kept.length,
          ...(excludedByExposure ? { excludedByExposure } : {}),
          ...(page.skipped ? { skipped: page.skipped } : {}),
          ...(page.notes?.length ? { notes: page.notes } : {}),
        }, { 'cache-control': 'no-store' });
      } catch (err) {
        // A listing that breaks on a live-verify guess is a failure, not an
        // empty tenant: the message names the constant, and `--shape` reports
        // the structure that answers it.
        return sendJson(res, 200, { health, sample: [], sampleError: (err as Error).message }, { 'cache-control': 'no-store' });
      }
    } catch (err) {
      const health = { ok: false, detail: (err as Error).message };
      return sendJson(res, 200, wantShape ? { health, shape: null } : { health, sample: [] }, { 'cache-control': 'no-store' });
    }
  });
}
