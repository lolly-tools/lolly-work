/** Health checks and metrics. */
import { auditHead } from '../../audit/head.ts';
import type { BlobStore } from '../../blobs/types.ts';
import type { InstanceConfig, Secrets } from '../../config/instance.ts';
import { docsBaseFor } from '../../lib/docs-links.ts';
import type { Logger } from '../../observability/log.ts';
import { type GaugeLine, type Metrics, blobUsageLines, metricsGate } from '../../observability/metrics.ts';
import type { Otel } from '../../observability/otel.ts';
import type { RateLimiter } from '../../observability/rate-limit.ts';
import { RENDER_POOLS, type RenderPool, createToolPoolReader } from '../../render/pools.ts';
import type { LeaseBroker } from '../../render/worker-leases.ts';
import { productionMode } from '../../setup/checks.ts';
import type { Store } from '../../store/types.ts';
import { createRouter, sendError, sendJson } from '../router.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface HealthRoutesWiring {
  readonly router: ReturnType<typeof createRouter>;
  readonly config: InstanceConfig;
  readonly store: Store;
  readonly leaseBroker: LeaseBroker | undefined;
  readonly auditIntact: () => Promise<boolean>;
  readonly limiter: RateLimiter;
  readonly auditMacKey: string;
  readonly blobs: BlobStore;
  readonly log: Logger;
  readonly otel: Otel;
  readonly metrics: Metrics;
  readonly secrets: Secrets;
}

export function registerHealthRoutes(wiring: HealthRoutesWiring) {
  const { router, config, store, leaseBroker, auditIntact, limiter, auditMacKey, blobs, log, otel, metrics, secrets } = wiring;
  // ── health + metrics ──────────────────────────────────────────────────────
  router.add('GET', '/healthz', (_req, res) => {
    sendJson(res, 200, {
      ok: true, name: config.instance.name, accessMode: config.policy.defaultAccessMode,
      ...(config.instance.appUrl ? { appUrl: config.instance.appUrl } : {}),
      docsBase: docsBaseFor(config.instance),
    });
  });

  // Queue depth counts renders waiting for their pool's capacity: queued in the
  // database (including those waiting out a retry delay) and, under pull
  // dispatch, jobs waiting here for a worker to lease them. A render whose job
  // waits for a worker is running in the database, so nothing counts twice.
  // Oldest wait is the longest any of them has been claimable and unclaimed.
  const toolPool = createToolPoolReader({ pack: config.instance.pack, allowHooksInFastPath: config.render.allowHooksInFastPath });
  const renderQueueGauges = async (): Promise<GaugeLine[]> => {
    const depth = new Map<RenderPool, number>(RENDER_POOLS.map((pool) => [pool, 0]));
    const oldest = new Map<RenderPool, number>(RENDER_POOLS.map((pool) => [pool, 0]));
    const t = Date.now();
    for (const entry of await store.renderQueue()) {
      const pool = await toolPool(entry.toolId);
      depth.set(pool, depth.get(pool)! + entry.queued);
      if (entry.oldestClaimableAt) oldest.set(pool, Math.max(oldest.get(pool)!, Math.max(0, (t - Date.parse(entry.oldestClaimableAt)) / 1000)));
    }
    const leases = leaseBroker?.stats() ?? [];
    for (const s of leases) {
      depth.set(s.pool, depth.get(s.pool)! + s.waiting);
      oldest.set(s.pool, Math.max(oldest.get(s.pool)!, s.oldestWaitSeconds));
    }
    const lines: GaugeLine[] = [];
    for (const pool of RENDER_POOLS) {
      lines.push({ name: 'lw_render_queue_depth', help: 'Renders waiting for their pool\'s capacity: queued in the database, plus jobs waiting for a worker lease under pull dispatch.', type: 'gauge', labels: { pool }, value: depth.get(pool)! });
      lines.push({ name: 'lw_render_oldest_wait_seconds', help: 'Seconds the oldest claimable render or unleased worker job has waited, by pool.', type: 'gauge', labels: { pool }, value: oldest.get(pool)! });
    }
    // Present only under pull dispatch, where workers hold leases.
    if (leaseBroker) {
      for (const pool of RENDER_POOLS) {
        const s = leases.find((entry) => entry.pool === pool);
        lines.push({ name: 'lw_render_leases_active', help: 'Worker jobs a render worker holds a lease on, by pool.', type: 'gauge', labels: { pool }, value: s?.leased ?? 0 });
        lines.push({ name: 'lw_render_workers_waiting', help: 'Render worker slots waiting for a job (open lease requests), by pool.', type: 'gauge', labels: { pool }, value: s?.idleWorkers ?? 0 });
      }
    }
    return lines;
  };

  // The gauges are collected when they are read: by a Prometheus scrape of
  // /metrics, and by the OTLP metric export on its interval. One function, so
  // both carry the same series.
  const collectGauges = async (): Promise<GaugeLine[]> => {
    const gauges: GaugeLine[] = [
      { name: 'lw_audit_chain_intact', help: 'Audit hash-chain verifies end to end (1) or is broken (0).', type: 'gauge', value: (await auditIntact()) ? 1 : 0 },
      { name: 'lw_process_uptime_seconds', help: 'Process uptime in seconds.', type: 'gauge', value: process.uptime() },
      { name: 'lw_process_resident_memory_bytes', help: 'Resident set size in bytes.', type: 'gauge', value: process.memoryUsage().rss },
      { name: 'lw_rate_limit_buckets', help: 'Live per-IP rate-limit buckets in memory.', type: 'gauge', value: limiter.size() },
    ];
    // SIEM delivery lag (plans/35 wave 2): head seq minus confirmed cursor.
    // Emitted only when forwarding is configured, so an alert on it means
    // something and the gauge's very existence documents the wiring.
    if (config.siem.url) {
      const [head, cursor] = await Promise.all([auditHead(store, auditMacKey), store.getSiemCursor()]);
      gauges.push({ name: 'lw_siem_lag', help: 'Audit events not yet confirmed by the SIEM receiver.', type: 'gauge', value: Math.max(0, head.seq - cursor) });
    }
    // Blob reads and stored bytes (plan 80 section 10): the offload trigger's
    // figures. A failed usage query leaves the lines out rather than the scrape.
    const usage = await blobs.usage?.().catch((err: Error) => { log('warn', 'blob usage unavailable', { error: err.message }); return undefined; });
    if (usage) gauges.push(...blobUsageLines(usage));
    for (const p of await store.listProviders({ includeFragment: false })) {
      gauges.push({ name: 'lw_provider_enabled', help: 'Catalog provider enabled (1) or disabled (0).', type: 'gauge', labels: { provider: p.id, kind: p.kind }, value: p.enabled ? 1 : 0 });
      gauges.push({ name: 'lw_provider_assets', help: 'Assets last synced from a catalog provider.', type: 'gauge', labels: { provider: p.id }, value: p.state?.assetCount ?? 0 });
      gauges.push({ name: 'lw_provider_last_error', help: 'Provider last sync recorded an error (1) or not (0).', type: 'gauge', labels: { provider: p.id }, value: p.state?.lastError ? 1 : 0 });
      if (p.credentialExpiresAt) {
        gauges.push({ name: 'lw_provider_credential_expiry_days', help: 'Days until the operator-stated credential expiry (negative = past it).', type: 'gauge', labels: { provider: p.id }, value: Math.floor((new Date(p.credentialExpiresAt).getTime() - Date.now()) / 86_400_000) });
      }
    }
    // Render queue signals (plan 324 M3), per pool, for an autoscaler or an alert.
    gauges.push(...await renderQueueGauges().catch((err: Error) => { log('warn', 'render queue signals unavailable', { error: err.message }); return []; }));
    // OTLP delivery counts, present only while export is on.
    gauges.push(...otel.selfMetrics());
    return gauges;
  };
  otel.setMetricSource(async () => [...metrics.snapshot(), ...await collectGauges()]);

  // Prometheus scrape endpoint (registered before auth so it can't be shadowed).
  // Loopback-only unless LW_METRICS_TOKEN is set. Gauges are collected at scrape.
  router.add('GET', '/metrics', async (req, res) => {
    const gate = metricsGate(req, secrets.metricsToken, productionMode(config) || config.proxyAuth.enabled || config.rateLimit.trustedProxyHops > 0);
    if (gate === 'not-found') return sendError(res, 404, 'NOT_FOUND', 'no route for GET /metrics');
    if (gate === 'unauthorized') return sendError(res, 401, 'UNAUTHORIZED', 'metrics require a bearer token');
    const gauges = await collectGauges();
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
    res.end(metrics.renderText(gauges));
  });
}
