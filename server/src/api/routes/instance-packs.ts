/** Instance-pack hosting. */
import { cachePolicy } from '@lolly-tools/core/delivery-v1';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { type AuditEvent, verifyChain } from '../../audit/chain.ts';
import type { AuditFilter } from '../../audit/filter.ts';
import { auditHead } from '../../audit/head.ts';
import { registerTeamAuditRoutes } from '../../audit/routes.ts';
import { createWorkerProbe } from '../../automation/discovery.ts';
import { queryFromInputs } from '../../automation/verbs.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { BrandError, type BrandService } from '../../brand/service.ts';
import { type InstancePackMeta, PACK_MAX_BYTES } from '../../catalog/instance-pack.ts';
import type { PartnerRightsState } from '../../catalog/rights-mode.ts';
import { loadRightsEngine } from '../../catalog/rights.ts';
import { type ServedIndexer, licenceGate } from '../../catalog/served-index.ts';
import { MAX_LABEL_CHARS } from '../../collab/invites.ts';
import type { RoomSnapshot } from '../../collab/rooms.ts';
import { type InstanceConfig, type Secrets, sessionKeys } from '../../config/instance.ts';
import type { ConfigDeliveryDestination } from '../../delivery/types.ts';
import type { EdgePurgeRequest } from '../../edge/outbox.ts';
import { resolveMember } from '../../iam/member.ts';
import { linksThatWouldLose } from '../../programmes/rights-routes.ts';
import type { PinLookup } from '../../programmes/rights.ts';
import { PARTNER_GROUP, isProgrammeScoped, programmeGroup } from '../../programmes/types.ts';
import type { Role } from '../../rbac/evaluate.ts';
import type { RenderCapabilities } from '../../render/capabilities.ts';
import { type RenderDeps, type RenderOutput, type RenderRequest, invalidateRenderByTool } from '../../render/pipeline.ts';
import type { WorkerConfig } from '../../render/worker-client.ts';
import { podAdmissionCheck } from '../../setup/admission-report.ts';
import { type SetupReport, partnerRightsCheck } from '../../setup/checks.ts';
import { registerOperatorConfidenceRoutes } from '../../setup/operator-confidence.ts';
import { registerSetupRoutes } from '../../setup/routes.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { summarize } from '../../telemetry/ingest.ts';
import type { AppDeps } from '../app.ts';
import { matchesEtag } from '../file-delivery.ts';
import { type Handler, createRouter, readRaw, sendError, sendJson, setDeliveryClass, setDeliveryTags } from '../router.ts';
import { allowCrossOriginRead, packageVersion, pinnedEngineVersion, safeTags, sendReadPreflight } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface InstancePackRoutesWiring {
  readonly brand: BrandService;
  readonly router: ReturnType<typeof createRouter>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly store: Store;
  readonly config: InstanceConfig;
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly blobs: BlobStore;
  readonly partnerRightsReady: Promise<PartnerRightsState>;
  readonly providersReady: Promise<void>;
  readonly servedIndex: ServedIndexer;
  readonly setupReport: () => Promise<SetupReport>;
  readonly deploymentConfig: InstanceConfig;
  readonly secrets: Secrets;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly renderCaps: RenderCapabilities;
  readonly renderWorker: WorkerConfig | undefined;
  readonly deps: AppDeps;
  readonly deliveryDestinations: Map<string, ConfigDeliveryDestination>;
  readonly auditMacKey: string;
  readonly appNow: () => Date;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly renderTool: (deps: RenderDeps, req: RenderRequest, submitter?: UserRecord | null | undefined) => Promise<RenderOutput>;
  readonly instanceCatalogVersion: () => Promise<string>;
  readonly queueEdgePurge: (request: EdgePurgeRequest) => void;
  readonly listCollabRooms: (() => RoomSnapshot[]) | undefined;
  readonly auditVerdict: () => Promise<ReturnType<typeof verifyChain>>;
  readonly pinsNow: () => Promise<PinLookup>;
  readonly readToolManifestInputs: (toolId: string) => Promise<Array<Record<string, unknown>> | null>;
}

export function registerInstancePackRoutes(wiring: InstancePackRoutesWiring) {
  const { brand, router, requireAction, store, config, sessionVerify, blobs, partnerRightsReady, providersReady, servedIndex, setupReport, deploymentConfig, secrets, fetchImpl, audit, renderCaps, renderWorker, deps, deliveryDestinations, auditMacKey, appNow, memberOf, serviceAccountOf, renderTool, instanceCatalogVersion, queueEdgePurge, listCollabRooms, auditVerdict } = wiring;

  // ── instance-pack hosting (plans/34 wave 2) ───────────────────────────────
  // The control plane SERVES the signed `.lolly` pack; it never builds one -
  // the format belongs to the OSS builder (see catalog/instance-pack.ts). The
  // upload gate holds one line: a hosted pack must point at THIS deployment.
  // Boot-seeded connect pack (plans/36 ship work): a config-named `.lolly`
  // hosted lazily on first read, so a read-only or ephemeral deploy (the
  // Vercel demo) offers the download without an owner ever running the PUT.
  // An uploaded pack always wins (the seed only fills an empty store), and a
  // file naming a different instance base is refused loudly, exactly as the
  // upload would refuse it.
  const ensureConnectPack = async (): Promise<void> => {
    await brand.ensureDownload().catch(error => console.error('Connect download unavailable:', (error as Error).message));
  };
  const offeredPack = async () => {
    await ensureConnectPack();
    const snap = await brand.snapshot();
    const request = brand.current();
    return (!request || request.source.id === snap.source.id && request.source.revision === snap.source.revision)
      ? brand.offeredDownload(snap) : null;
  };
  const readPackMeta = async (): Promise<InstancePackMeta | null> => (await offeredPack())?.meta ?? null;

  router.add('GET', '/api/v1/instance-pack', async (req, res) => {
    if (!(await requireAction(req, res, 'fleet.view'))) return;
    sendJson(res, 200, { pack: await readPackMeta() });
  });

  router.add('PUT', '/api/v1/instance-pack', async (req, res) => {
    const actor = await requireAction(req, res, 'instance.config');
    if (!actor) return;
    let bytes: Buffer;
    try {
      bytes = await readRaw(req, PACK_MAX_BYTES);
    } catch {
      return sendError(res, 413, 'PAYLOAD_TOO_LARGE', `a pack is at most ${PACK_MAX_BYTES} bytes (the OSS builder's own budget)`);
    }
    if (store.brandPersistence !== 'durable' && !config.dev.enabled) return sendError(res, 409, 'READ_ONLY', 'Durable storage is required to change the connect download.');
    try {
      const meta = await brand.publishDownload(bytes, `user:${actor.id}`, await brand.snapshot());
      sendJson(res, 200, { pack: meta });
    } catch (error) {
      if (error instanceof BrandError) throw error;
      sendError(res, 400, 'INVALID_PACK', (error as Error).message);
    }
  });

  router.add('DELETE', '/api/v1/instance-pack', async (req, res) => {
    const actor = await requireAction(req, res, 'instance.config');
    if (!actor) return;
    const change = { action: 'stop-download' as const, sourceId: 'download' };
    const review = await brand.preview(actor, change);
    sendJson(res, 200, await brand.apply(actor, change, review.revision, review.reviewToken));
  });

  const servePack: Handler = async (req, res, ctx) => {
    // Gating follows defaultAccessMode (plans/34 §7b, resolved): an open
    // instance serves the pack publicly; anything else asks for a member
    // session. The pack holds no secrets, but it does hold the brand.
    //
    // Cross-origin reads follow that same gate (OSS plans/186 section 3.6). An
    // open instance is readable from anywhere and exposes the ETag, since the
    // client compares tags to decide whether to download again. A gated one
    // sends no CORS headers at all: a page on another origin cannot present the
    // session cookie, and a wildcard with credentials is refused by browsers
    // anyway, so the honest answer there is to sign in on the instance and
    // export the pack, or use the desktop app.
    if (config.policy.defaultAccessMode === 'open') allowCrossOriginRead(res, 'ETag');
    const me = req.headers.cookie ? await resolveMember(store, req.headers.cookie, sessionVerify) : null;
    if (config.policy.defaultAccessMode !== 'open' && !me) return sendError(res, 401, 'UNAUTHORIZED', 'sign in to download the instance pack');
    // The pack is the whole hosted brand (its catalog, filenames and checksums), and
    // a partner programme member reads only what their feed holds (plans/82 M1), so
    // they are refused here, before the tag is read or any 304 or HEAD answers.
    if (me && isProgrammeScoped(me.groups, me.role)) return sendError(res, 403, 'FORBIDDEN', 'the instance pack is not part of a partner programme');
    await ensureConnectPack();
    // The stored checksum IS the pack's cache identity - the same value the
    // meta route reports, since both come from the write's own stat. A client
    // that already holds these bytes revalidates for the price of one header
    // instead of pulling megabytes again, and re-hosting a pack changes the
    // tag by itself. `no-cache` rather than `no-store`: a browser may keep the
    // copy, it just may not serve it without asking us first. The tag is read
    // AFTER the access gate above, so a gated instance never leaks it.
    const offer = await offeredPack();
    const head = offer?.blobId ? await blobs.head(offer.blobId) : null;
    if (!head) return sendError(res, 404, 'NOT_FOUND', 'no instance pack is hosted here');
    const checksum = /^brand-download\/([0-9a-f]{64})\.lolly$/.exec(offer?.blobId ?? '')?.[1] ?? offer?.meta?.checksum ?? head.checksum;
    const requested = ctx.params.file;
    if (requested && requested !== `pack.${checksum.slice(0, 16)}.lolly`) return sendError(res, 404, 'NOT_FOUND', 'No current pack at this checksum.');
    const immutable = !!requested && config.policy.defaultAccessMode === 'open';
    setDeliveryClass(res, immutable ? 'public-immutable' : 'instance-private');
    const policy = cachePolicy(immutable ? 'public-immutable' : 'instance-private'), etag = `"${checksum}"`;
    const headers = { etag, 'cache-control': policy.cacheControl, 'x-content-type-options': 'nosniff',
      ...(offer?.meta?.uploadedAt ? { 'last-modified': new Date(offer.meta.uploadedAt).toUTCString() } : {}),
    };
    // h_ names these bytes, so re-hosting the pack can evict the old copy; the
    // router adds the instance tag (o_) and sends tags only on public answers.
    if (immutable) setDeliveryTags(res, safeTags([['h', checksum.slice(0, 16)]]));
    if (matchesEtag(req.headers['if-none-match'], etag)) { res.writeHead(304, headers); res.end(); return; }
    if (req.method === 'HEAD') { res.writeHead(200, { ...headers, 'content-type': 'application/octet-stream', 'content-length': String(head.size) }); res.end(); return; }
    const blob = offer?.blobId ? await blobs.get(offer.blobId) : null;
    if (!blob) return sendError(res, 404, 'NOT_FOUND', 'no instance pack is hosted here');
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${config.instance.name.replace(/[^A-Za-z0-9._ -]/g, '').replace(/\s+/g, ' ').trim() || 'instance'}.lolly"`,
      'content-length': String(blob.stat.size),
      ...headers,
      'x-content-type-options': 'nosniff',
    });
    Readable.fromWeb(blob.body as import('node:stream/web').ReadableStream<Uint8Array>).pipe(res);
  };
  for (const method of ['GET', 'HEAD']) {
    router.add(method, '/connect/pack.lolly', servePack, { delivery: 'instance-private' });
    router.add(method, '/connect/:file', servePack, { delivery: 'instance-private' });
  }

  // The preflight a browser sends before a cross-origin `If-None-Match` GET of
  // the pack. Open instances only, matching the gate on the download itself: a
  // gated instance answers with no CORS headers, which is how the browser
  // learns the cross-origin path is closed here.
  router.add('OPTIONS', '/connect/pack.lolly', (_req, res) => {
    if (config.policy.defaultAccessMode !== 'open') {
      res.writeHead(204);
      res.end();
      return;
    }
    sendReadPreflight(res);
  });

  // Schema readiness - pending migrations on the live store. Owner-gated
  // (instance.config) since it's an infra/operations signal for `lw migrate
  // --check` and monitoring. Memory store always reports current.
  router.add('GET', '/api/v1/system/migrations', async (req, res) => {
    if (!(await requireAction(req, res, 'instance.config'))) return;
    const pending = await store.pendingMigrations();
    sendJson(res, 200, { pending, current: pending.length === 0 });
  });

  /** The licence gate's setup line (plans/82 M4): the mode, why, and in report mode what the gate would hold back. */
  const licenceGateSetupCheck = async () => {
    const state = await partnerRightsReady;
    if (state.mode === 'gate') return partnerRightsCheck(state, { programmes: [], linksLosing: 0 });
    try {
      await providersReady;
      const engine = await loadRightsEngine();
      const [programmes, companies, choices, pins] = await Promise.all([store.listProgrammes(), store.listCompanies(), store.listRightsChoices(), wiring.pinsNow()]);
      const counts = [];
      for (const programme of programmes) {
        const groups = [programmeGroup(programme.id), ...companies.filter((c) => c.programmeId === programme.id).map((c) => `company-${c.id}`)];
        const keep = licenceGate(engine, new Set(groups), choices, pins);
        const assets = (await servedIndex.forCaller({ groups: [...groups, PARTNER_GROUP], ungated: true })).index.assets ?? [];
        counts.push({ name: programme.name, held: assets.filter((entry) => !keep(entry)).length });
      }
      const links = await linksThatWouldLose(engine, store, async (groups) => (await servedIndex.forCaller({ groups, ungated: true })).index, Date.now());
      return partnerRightsCheck(state, { programmes: counts, linksLosing: links.count });
    } catch {
      return { id: 'partner-rights', status: 'not-tested' as const, message: `${state.line} The counts could not be read now.` };
    }
  };

  router.add('GET', '/api/v1/system/setup', async (req, res) => {
    if (!(await requireAction(req, res, 'instance.config'))) return;
    const report = await setupReport();
    const [reachable, pending] = await Promise.all([store.ping().catch(() => false), store.pendingMigrations().catch(() => null)]);
    const podAdmission = podAdmissionCheck();
    const checks = [...report.checks,
      await licenceGateSetupCheck(),
      ...(podAdmission ? [podAdmission] : []),
      { id: 'database-live', status: reachable ? 'pass' : 'fail', message: reachable ? 'The store answered this check.' : 'The store cannot answer. Check database availability.' },
      { id: 'schema', status: pending === null || pending.length ? 'fail' : 'pass', message: pending === null
        ? 'The schema check is unavailable. Check database availability.' : pending.length ? 'Apply pending migrations before acceptance.' : 'No pending migrations.' },
    ];
    sendJson(res, 200, { ...report, checkedAt: new Date().toISOString(), ready: !checks.some(check => check.status === 'fail'), checks }, { 'cache-control': 'no-store' });
  });

  registerSetupRoutes(router, { config: deploymentConfig, store, secrets, fetchImpl, audit,
    owner: (req, res) => requireAction(req, res, 'instance.config') });

  registerOperatorConfidenceRoutes(router, {
    config,
    store,
    blobs,
    secrets,
    setupReport,
    renderCaps,
    ...(renderWorker ? { workerState: createWorkerProbe(renderWorker, fetchImpl) } : {}),
    renderQueueEnabled: Boolean(deps.onRenderRunner),
    deliveryQueueEnabled: Boolean(deps.onDeliveryScheduler),
    deliveryDestinations,
    workVersion: deps.workVersion ?? packageVersion(),
    engineVersion: pinnedEngineVersion(),
    auditMacKey,
    now: appNow,
    env: deps.updatesEnv ?? process.env,
    options: deps.operatorConfidence,
    currentUser: async (req) => (await memberOf(req)) ?? (await serviceAccountOf(req)),
    requireAction,
    audit,
    renderToolForCheck: async (user, toolId, format, inputs) => {
      const out = await renderTool(
        { config, instanceCatalogVersion, worker: renderWorker, signer: null },
        {
          toolId,
          format,
          query: inputs && Object.keys(inputs).length ? queryFromInputs(inputs) : '',
          principal: { groups: user.groups, role: user.role as Role },
          profile: {},
          overlays: await store.listOverlays(),
        },
        user,
      );
      return { bytes: out.bytes, contentType: out.mime };
    },
    readToolDeclaredInputs: async (toolId) => {
      const declared = await wiring.readToolManifestInputs(toolId);
      return declared ? declared.map((i) => String(i.id)) : null;
    },
    invalidateToolPolicy: (toolId) => {
      invalidateRenderByTool(toolId);
      queueEdgePurge({ tags: safeTags([['t', toolId]]), paths: [`/catalog/og/${toolId}.png`], reason: 'policy.overlay.edit' });
    },
  });

  router.add('GET', '/api/v1/telemetry/summary', async (req, res) => {
    if (!(await requireAction(req, res, 'telemetry.view'))) return;
    sendJson(res, 200, summarize(await store.listEvents()));
  });

  // Live collab rooms - the admin console's Rooms panel (OSS plans/100 §7,
  // lolly-work plans/14 §6). Gated the same as `/api/v1/stats/overview` below:
  // `telemetry.view` is this instance's "console dashboard read" tier, reused
  // there for non-telemetry stats for the same reason - this is another
  // Overview-style read, not a distinct capability worth its own grant.
  // `listCollabRooms` is the room registry's OWN copy (rooms.ts
  // `RoomRegistry.list`/`Room.snapshotForAdmin`) - counters, roles and display
  // names, never a presence payload or an input value. The session label is
  // the one thing the room registry cannot answer (it holds no session meta),
  // so it is looked up fresh per room here, the same "re-read, don't cache"
  // posture `authorizeOps` uses for a live room's policy.
  router.add('GET', '/api/v1/collab/rooms', async (req, res) => {
    if (!(await requireAction(req, res, 'telemetry.view'))) return;
    const live = listCollabRooms ? listCollabRooms() : [];
    const rooms = await Promise.all(live.map(async (r) => {
      const session = await store.getSession(r.sessionId);
      // Bounded for the same reason the invite copy is (collab/invites.ts):
      // `meta` is member-authored and `PUT /api/v1/sessions/:id` caps nothing
      // inside it, so an unbounded label is a megabyte in an admin's room table.
      const sessionLabel = typeof session?.meta?.label === 'string'
        ? session.meta.label.slice(0, MAX_LABEL_CHARS)
        : null;
      return {
        sessionId: r.sessionId,
        sessionLabel,
        toolId: r.toolId,
        memberCount: r.memberCount,
        writerCount: r.writerCount,
        observerCount: r.observerCount,
        members: r.members,
        opsApplied: r.opsApplied,
        startedAt: r.startedAt,
      };
    }));
    sendJson(res, 200, { rooms });
  });

  registerTeamAuditRoutes(router, { store, requireAction, secret: secrets.session, macKey: auditMacKey,
    auditDays: config.policy.retention.auditDays, auditSessionUpdates: config.policy.activity.auditSessionUpdates,
    exportsEnabled: process.env.LW_TEAM_AUDIT_EXPORTS !== 'off' });

  // Paged: `limit` newest events, or the `limit` events older than `before`
  // (a seq). `nextBefore` is the oldest seq on the page while older rows
  // exist. The chain verdict is the shared memo, not a per-request walk.
  router.add('GET', '/api/v1/audit', async (req, res, ctx) => {
    if (!(await requireAction(req, res, 'audit.export'))) return;
    const limit = Math.min(Math.max(1, Number(ctx.url.searchParams.get('limit') ?? 200) || 200), 1000);
    const before = Math.max(0, Number(ctx.url.searchParams.get('before') ?? 0) || 0);
    const filter: AuditFilter = {};
    for (const key of ['actor', 'action', 'subject', 'since', 'until'] as const) {
      const value = ctx.url.searchParams.get(key);
      if (!value) continue;
      if (value.length > 300 || (['since', 'until'].includes(key) && !Number.isFinite(Date.parse(value)))) return sendError(res, 400, 'INVALID_INPUT', 'Audit filters need bounded values and valid dates.');
      filter[key] = key === 'since' || key === 'until' ? new Date(value).toISOString() : value;
    }
    if (filter.since && filter.until && filter.since > filter.until) return sendError(res, 400, 'INVALID_INPUT', 'The audit start date must precede the end date.');
    const [page, total, matched, chain] = await Promise.all([
      store.listAuditBefore(before, limit + 1, filter), store.countAudit(), store.countAudit(filter), auditVerdict(),
    ]);
    const events = page.slice(Math.max(0, page.length - limit));
    const nextBefore = page.length > limit ? events[0]!.seq : null;
    sendJson(res, 200, { chain, total, matched, events, nextBefore });
  });

  // The chain head alone (seq + hash + intact flag) - small enough to record
  // externally on a schedule, so DB-level truncation becomes detectable.
  router.add('GET', '/api/v1/audit/head', async (req, res) => {
    if (!(await requireAction(req, res, 'audit.export'))) return;
    sendJson(res, 200, await auditHead(store, auditMacKey));
  });
  return { ensureConnectPack, offeredPack, readPackMeta };
}
