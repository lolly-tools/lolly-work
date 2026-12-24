/** Outbound delivery destinations, the hosted asset-provider rung and the edge (CDN) providers. */
import { type AuditEvent, deriveAuditMacKey } from '../../audit/chain.ts';
import { readBlobBody } from '../../blobs/types.ts';
import type { BrandService, BrandSnapshot } from '../../brand/service.ts';
import { type Federation, mapProviderAsset, passesExposure } from '../../catalog/federation.ts';
import { combinedState, entryWindow } from '../../catalog/lifecycle.ts';
import {
  type HostedAssetResult, type HostedProviderRef, createHostedAssetResolver, optimizeHostedAsset,
} from '../../catalog/providers/asset-resolver.ts';
import { createProviderFetch } from '../../catalog/providers/egress.ts';
import { type CatalogProvider, type ProviderAssetRef, type ProviderRecord, extAssetId } from '../../catalog/providers/types.ts';
import type { PartnerRightsState } from '../../catalog/rights-mode.ts';
import type { InstanceConfig, Secrets } from '../../config/instance.ts';
import type { ConfigDataSource } from '../../data-sources/types.ts';
import type { ConfigDeliveryDestination } from '../../delivery/types.ts';
import { EDGE_DEFAULTS, edgeTagHeaders, publicOnlyHosts } from '../../edge/config.ts';
import { EdgePurgeOutbox, type EdgePurgeRequest } from '../../edge/outbox.ts';
import { createEdgeAdapter, envEdgeCredentials, resolveEdgeCredential } from '../../edge/registry.ts';
import { safeReturnTo } from '../../iam/return-to.ts';
import { sha256Hex } from '../../lib/crypto.ts';
import { createLinkPasswordAttempts } from '../../links/password-attempts.ts';
import { createLogger } from '../../observability/log.ts';
import type { Otel } from '../../observability/otel.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import { roleFromGroups } from '../../rbac/evaluate.ts';
import { type SetupReport, assessSetup, productionMode } from '../../setup/checks.ts';
import type { Store } from '../../store/types.ts';
import type { AppDeps } from '../app.ts';
import { createRouter, sendJson } from '../router.ts';
import { safeTags, type ProviderReach } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface DeliveryAndEdgeWiring {
  readonly config: InstanceConfig;
  readonly deps: AppDeps;
  readonly providersReady: Promise<void>;
  readonly store: Store;
  readonly providerReach: (rec: ProviderRecord, groups: string[]) => Promise<ProviderReach>;
  readonly federation: Federation;
  readonly reachesAsset: (reach: ProviderReach, asset: { folder?: string; }) => boolean;
  readonly providerFetch: ReturnType<typeof createProviderFetch>;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly secrets: Secrets;
  readonly otel: Otel;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly brand: BrandService;
  readonly router: ReturnType<typeof createRouter>;
  readonly feedHolds: (groups: string[], rawId: string) => Promise<boolean>;
  onBrandCommitted: (prior: BrandSnapshot) => void;
  readonly catalogCheck: 'preparing' | 'ok' | 'failed';
  readonly partnerRightsKnown: PartnerRightsState | null;
}

export function setUpDeliveryAndEdge(wiring: DeliveryAndEdgeWiring) {
  const { config, deps, providersReady, store, providerReach, federation, reachesAsset, providerFetch, fetchImpl, secrets, otel, audit, brand, router } = wiring;

  // ── outbound delivery destinations ──────────────────────────────────────
  // Fixed, config-managed targets only in v1. This is intentionally a second
  // registry rather than a writable arm on catalog providers: catalog is
  // inbound federation; these credentials authorize outbound bytes.
  const deliveryDestinations = new Map<string, ConfigDeliveryDestination>(
    config.delivery.destinations.map((destination) => [destination.id, destination]),
  );
  const deliverySecrets = deps.destinationSecrets ?? new Map(
    config.delivery.destinations.flatMap((destination) => {
      const value = process.env[destination.credentialRef];
      return value ? [[destination.id, value] as const] : [];
    }),
  );
  const dataSourcesById = new Map<string, ConfigDataSource>(
    (config.dataSources ?? []).map((ds) => [ds.id, ds]),
  );
  const dataSourceSecrets = deps.dataSourceSecrets ?? new Map(
    (config.dataSources ?? []).flatMap((ds) => {
      const value = process.env[ds.credentialRef];
      return value ? [[ds.id, value] as const] : [];
    }),
  );
  const appNow = () => (deps.now ? deps.now() : new Date());

  // ── hosted asset-provider rung (plans/39 §6) ─────────────────────────────
  // cms://<provider-id>/<remote-id> is resolved by the SAME driver and stored
  // credential as catalog federation. The caller's groups are part of the
  // resolver instance, so a direct provider ref cannot bypass provider exposure.
  const hostedAssetMaxBytes = 64 * 1024 * 1024;
  const configuredAssetOrigins = config.catalogProviders.flatMap((provider) =>
    Object.values(provider.options ?? {}).filter((value): value is string => typeof value === 'string' && /^https:\/\//i.test(value)));
  const findProviderAsset = async (provider: CatalogProvider, remoteId: string): Promise<ProviderAssetRef | null> => {
    if (provider.getAsset) return provider.getAsset(remoteId);
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const batch = await provider.listAssets(cursor);
      const found = batch.assets.find((asset) => asset.remoteId === remoteId);
      if (found) return found;
      if (!batch.next) break;
      cursor = batch.next;
    }
    return null;
  };
  const cmsBytes = (groups: string[]) => async (ref: HostedProviderRef): Promise<{ bytes: Uint8Array; mime: string; id?: string } | null> => {
    await providersReady;
    const rec = await store.getProvider(ref.scope, { includeFragment: false });
    const reach = rec?.enabled ? await providerReach(rec, groups) : null;
    if (!rec || !reach) return null;
    if (!ref.path) throw new Error('cms provider refs require a remote asset id');
    // A partner programme member reaches exactly what their feed holds, as on
    // /catalog/ext: a remote id the feed leaves out (past sync.maxAssets, say) is
    // not theirs, whichever verb names it (plans/82 M1). Asked before the provider is.
    if (isProgrammeScoped(groups, roleFromGroups(groups, config.idp.roleGroups)) && !(await wiring.feedHolds(groups, extAssetId(rec.id, ref.path)))) return null;
    const provider = federation.instantiate(rec);
    const asset = await findProviderAsset(provider, ref.path);
    if (!asset || !passesExposure(rec, asset) || !reachesAsset(reach, asset)) return null;
    const local = await store.getLifecycle(extAssetId(rec.id, asset.remoteId));
    const { state, upstreamExpired } = combinedState(local ?? undefined, entryWindow(mapProviderAsset(rec, asset)), Date.now());
    if (state === 'revoked' || state === 'scheduled' || (state === 'expired' && (upstreamExpired || local?.onExpiry !== 'warn'))) {
      throw new Error(`cms asset is ${state}`);
    }
    const requestedSource = ref.query.sourceFormat ?? ref.query.format;
    const format = asset.formats.find((candidate) => candidate.format === requestedSource) ?? asset.formats[0];
    if (!format) throw new Error('cms asset has no resolvable format');
    const resolved = await provider.resolveBlob(asset.remoteId, format.remoteRef);
    if (resolved.kind === 'stream') {
      if (resolved.size !== undefined && resolved.size > hostedAssetMaxBytes) throw new Error('cms asset exceeds the byte limit');
      return { bytes: new Uint8Array(await readBlobBody(resolved.body, hostedAssetMaxBytes)), mime: resolved.contentType, id: extAssetId(rec.id, asset.remoteId) };
    }
    const response = await providerFetch(resolved.url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (!response.ok || !response.body) throw new Error(`cms asset fetch failed (${response.status})`);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > hostedAssetMaxBytes) throw new Error('cms asset exceeds the byte limit');
    return {
      bytes: new Uint8Array(await readBlobBody(response.body, hostedAssetMaxBytes)),
      mime: response.headers.get('content-type')?.split(';')[0] ?? `image/${format.format.replace('jpg', 'jpeg')}`,
      id: extAssetId(rec.id, asset.remoteId),
    };
  };
  const hostedResolvers = new Map<string, (ref: HostedProviderRef) => Promise<HostedAssetResult | null>>();
  const hostedAssetResolverFor = (groups: string[]): ((ref: HostedProviderRef) => Promise<HostedAssetResult | null>) => {
    const key = [...new Set(groups)].sort().join('\u0000');
    let resolver = hostedResolvers.get(key);
    if (!resolver) {
      resolver = createHostedAssetResolver({
        // Provider configuration is the net:// egress allowlist. Arbitrary
        // caller origins never enter it; each URL was installed by an operator.
        allowedOrigins: configuredAssetOrigins,
        fetchImpl,
        maxBytes: hostedAssetMaxBytes,
        cms: cmsBytes(groups),
        optimize: optimizeHostedAsset,
      });
      hostedResolvers.set(key, resolver);
    }
    return resolver;
  };

  const returnToSafe = (raw: string | null): string => safeReturnTo(raw, config.instance.baseUrl);
  // Keyed audit MAC (audit/chain.ts): the store signs rows with it, every
  // verification here checks with it. Derived, never stored.
  const auditMacKey = deriveAuditMacKey(secrets.session);
  const log = createLogger(process.env, undefined, otel.signals.logs ? otel.log : undefined);
  const linkPasswordAttempts = createLinkPasswordAttempts();

  // ── edge (CDN) providers (plan 80 section 8; wave 1 is public classes only) ──
  // config/instance.ts already refused any provider the jurisdiction rule does
  // not allow. Credentials come from each provider's credentialRef variable,
  // read once here, or from a sealed row opened only when a call needs it.
  const edgeConfig = config.edge ?? EDGE_DEFAULTS;
  const edgeEnv = deps.edgeSecrets ?? envEdgeCredentials(edgeConfig.providers);
  const edgeDelivery = edgeConfig.providers.length ? {
    tagHeaders: edgeTagHeaders(edgeConfig),
    instanceTag: safeTags([['o', sha256Hex(config.instance.baseUrl).slice(0, 16)]])[0]!,
    publicOnlyHosts: publicOnlyHosts(edgeConfig),
  } : undefined;
  const edgeCredentialSource = { env: edgeEnv, sealed: (id: string) => store.getEdgeCredential(id), ...(secrets.credential ? { masterSecret: secrets.credential } : {}) };
  const edgeAdapterFor = async (provider: (typeof edgeConfig.providers)[number]) => {
    const credential = await resolveEdgeCredential(provider, edgeCredentialSource);
    return credential ? createEdgeAdapter(provider, credential, deps.edgeFetch ?? fetchImpl) : null;
  };
  const edgeOutbox = new EdgePurgeOutbox(store, {
    providers: edgeConfig.providers,
    adapterFor: edgeAdapterFor,
    onSettled: async (row, result) => {
      await audit('system:edge', result.state === 'done' ? 'edge.purge.done' : 'edge.purge.failed', `edge-provider:${row.providerId}`, {
        purge: row.id, kind: row.kind, items: row.items.length, reason: row.reason, attempts: row.attempt, ...(result.error ? { error: result.error } : {}),
      });
    },
  });
  /** Queue a purge for every configured provider. Never awaited by the change that asked for it. */
  const queueEdgePurge = (request: EdgePurgeRequest): void => {
    if (!edgeOutbox.configured) return;
    void edgeOutbox.enqueue(request).catch((error: Error) => log('warn', 'edge purge could not be queued', { reason: request.reason, error: error.message }));
  };
  wiring.onBrandCommitted = (prior) => {
    if (!edgeOutbox.configured) return;
    void (async () => {
      const after = await brand.snapshot();
      const tags: Array<['b' | 'h', string]> = [];
      // Revision-addressed brand files of the old revision, and the hashed pack it offered.
      if (after.revision !== prior.revision) tags.push(['b', sha256Hex(prior.revision).slice(0, 16)]);
      // The pack offered before and after: a live edit can swap it for one with the edit in it.
      const packHash = (snap: BrandSnapshot) => /^brand-download\/([0-9a-f]{64})\.lolly$/.exec(brand.offeredDownload(snap)?.blobId ?? '')?.[1];
      const before = packHash(prior), now = packHash(after);
      if (before && before !== now) tags.push(['h', before.slice(0, 16)]);
      if (tags.length) queueEdgePurge({ tags: safeTags(tags), reason: 'brand.change' });
    })().catch((error: Error) => log('warn', 'edge purge after a brand change could not be queued', { error: error.message }));
  };
  if (edgeOutbox.configured) deps.onEdgeOutbox?.(edgeOutbox);

  let setupMemo: { revision: string; expires: number; report: Promise<SetupReport> } | undefined;
  const setupReport = async () => {
    const snapshot = await brand.snapshot();
    const revision = `${productionMode(config) ? 'production' : 'evaluation'}:${snapshot.revision}`;
    if (!setupMemo || setupMemo.revision !== revision || setupMemo.expires <= Date.now()) {
      setupMemo = { revision, expires: Date.now() + 60_000,
        report: assessSetup(config, secrets, store.storageKind === 'postgres') };
      const current = setupMemo;
      void current.report.catch(() => { if (setupMemo === current) setupMemo = undefined; });
    }
    return setupMemo.report;
  };

  // Readiness, distinct from liveness: a pod whose store cannot answer must
  // leave the Service until it can. Unauthenticated and cheap (`select 1`).
  // `checks` gives each condition as a fixed word, never an error message,
  // so an operator sees which one holds readiness back without signing in.
  router.add('GET', '/readyz', async (_req, res) => {
    const storeOk = await store.ping().catch(() => false);
    const checks: Record<string, string> = { store: storeOk ? 'ok' : 'unreachable' };
    if (productionMode(config)) {
      checks.migrations = !storeOk ? 'unknown'
        : await store.pendingMigrations().then(pending => pending.length === 0 ? 'ok' : 'pending').catch(() => 'unknown');
      checks.setup = checks.migrations !== 'ok' ? 'unknown'
        : await setupReport().then(report => report.ready ? 'ok' : 'incomplete').catch(() => 'unknown');
    }
    checks.catalog = wiring.catalogCheck;
    checks.licenceGate = wiring.partnerRightsKnown ? 'ok' : 'deciding';
    const ok = Object.values(checks).every(value => value === 'ok');
    sendJson(res, ok ? 200 : 503, { ok, store: store.storageKind, checks });
  });
  return { auditMacKey, log, returnToSafe, hostedAssetResolverFor, linkPasswordAttempts, deliverySecrets, appNow, deliveryDestinations, dataSourcesById, dataSourceSecrets, setupReport, queueEdgePurge, configuredAssetOrigins, edgeConfig, edgeDelivery, edgeOutbox, edgeAdapterFor, edgeEnv };
}
