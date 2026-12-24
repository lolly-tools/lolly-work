/** Sending approved files to destinations, and the delivery records. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Approval, createApproval, currentStep, isEligible } from '../../approvals/engine.ts';
import { approvedExportReview } from '../../approvals/export-review-match.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { queryFromInputs } from '../../automation/verbs.ts';
import { type BlobStore, readBlobBody } from '../../blobs/types.ts';
import { createBrandPages } from '../../brand-pages/routes.ts';
import { createBrandEdits } from '../../brand/edit-routes.ts';
import type { BrandService, BrandSnapshot } from '../../brand/service.ts';
import {
  EditorialValidationError, type ParsedEditorialHeader, buildDirectReleasePacket, loadReleasePacket,
  parseEditorialHeader, storeReleasePacket,
} from '../../campaigns/packet.ts';
import { ProjectSubmissionError, projectSubmissionInput } from '../../catalog/project-source.ts';
import { ProviderEgressError, createProviderFetch } from '../../catalog/providers/egress.ts';
import { verifyLollyExport } from '../../catalog/publish.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import { runScanHook, sniffBytes } from '../../catalog/submit.ts';
import { type InstanceConfig, type Secrets, linkKeys } from '../../config/instance.ts';
import { createDataSourceDriver } from '../../data-sources/registry.ts';
import type { ConfigDataSource } from '../../data-sources/types.ts';
import {
  deliveryContentType, destinationAvailableTo, destinationDescriptor, destinationVersion,
} from '../../delivery/destinations.ts';
import { assertProjectDeliveryAccess } from '../../delivery/project-file.ts';
import { createDeliveryProvider } from '../../delivery/registry.ts';
import { createResultCollector } from '../../delivery/results.ts';
import { keepDeliveryClaim, settleStalledDeliveries } from '../../delivery/upkeep.ts';
import { DELIVERY_PENDING_LIMIT_MS, dispatchDueDeliveries, startDeliveryScheduler } from '../../delivery/scheduler.ts';
import { DeliveryPendingError, SOCIAL_DELIVERY_KINDS } from '../../delivery/social-common.ts';
import type { ConfigDeliveryDestination, DeliveryRecord, DeliveryResultRecord } from '../../delivery/types.ts';
import { mintToken, verifyToken } from '../../iam/tokens.ts';
import { canonicalJson, openSecret, randomId, sealSecret, secretFingerprint, sha256Hex } from '../../lib/crypto.ts';
import type { Notifier } from '../../notify/notify.ts';
import { deliveryHeld } from '../../programmes/hold.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import type { Grant, Role } from '../../rbac/evaluate.ts';
import type { ProjectAccess } from '../../rbac/project-access.ts';
import type { Profile } from '../../render/contract.ts';
import { expandFileQuery, projectFileRefs, renderFileScope } from '../../render/read-ticket.ts';
import { type RenderRecord, RenderResourceError, type RenderSpec } from '../../renders/types.ts';
import { publicationKey } from '../../renders/work-handoff.ts';
import type { ApiTokenRecord, ProjectRecord, Store, UserRecord } from '../../store/types.ts';
import type { AppDeps } from '../app.ts';
import { DELIVERY_BODY_BYTES, JSON_BODY_CONTROL_BYTES } from '../body-limits.ts';
import { type Handler, createRouter, readJson, readRaw, sendError, sendJson } from '../router.ts';

// Publish one completed automation render by REFERENCE. The result blob is
// already the immutable output owned by the job, so this path never asks the
// caller to download and upload it again and never creates a second blob.
/** A finished output a delivery sends by reference: where its bytes are, what
 *  they must match and how the receipt names them. The two loaders below differ
 *  in what they own; everything after them is one path. */
export interface RetainedOutput {
  format: string; ref: string; sha256: string; mime?: string;
  workKey?: string;
  facts: { sourceJobId: string } | { sourceRenderId: string };
  codes: { undeliverable: string; gone: string; corrupt: string };
}

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface DeliveryRoutesWiring {
  readonly config: InstanceConfig;
  readonly deps: AppDeps;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly deliverySecrets: ReadonlyMap<string, string>;
  readonly secrets: Secrets;
  readonly store: Store;
  readonly appNow: () => Date;
  readonly providersReady: Promise<void>;
  readonly servedIndex: ServedIndexer;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly deliveryDestinations: Map<string, ConfigDeliveryDestination>;
  readonly blobs: BlobStore;
  readonly router: ReturnType<typeof createRouter>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly dataSourcesById: Map<string, ConfigDataSource>;
  readonly dataSourceSecrets: ReadonlyMap<string, string>;
  readonly notifier: Notifier;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly brand: BrandService;
  readonly requireDeliveryActor: (req: IncomingMessage, res: ServerResponse) => Promise<UserRecord | null>;
  readonly deliveryWire: (delivery: DeliveryRecord, results?: DeliveryResultRecord) => Record<string, unknown>;
  readonly currentRenderCaller: (principal: string, request: RenderSpec) => Promise<{ user: UserRecord; principal: string; groups: string[]; profile: Profile; }>;
  readonly projectAccessOf: (user: UserRecord, project: ProjectRecord, grants?: Grant[]) => Promise<ProjectAccess>;
  onBrandEditState: (snap: BrandSnapshot) => void;
  readonly approvalAskingToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | null>;
  readonly askerOf: (user: UserRecord) => Promise<string>;
}

export function registerDeliveryRoutes(wiring: DeliveryRoutesWiring) {
  const { config, deps, fetchImpl, deliverySecrets, secrets, store, appNow, providersReady, servedIndex, linkVerify, deliveryDestinations, blobs, router, audit, dataSourcesById, dataSourceSecrets, notifier, memberOf, serviceAccountOf, requireAction, brand, requireDeliveryActor, deliveryWire } = wiring;
  /** Everything one adapter needs, for publishing and for reading totals back. */
  const deliveryProviderFor = (destination: ConfigDeliveryDestination, wrap: (transport: typeof fetch) => typeof fetch = (transport) => transport) => {
    const policy = {
      ...config.network.providers,
      maxBytes: Math.max(config.network.providers.maxBytes, config.delivery.maxBytes + 2 * 1024 * 1024),
    };
    const guarded = SOCIAL_DELIVERY_KINDS.has(destination.kind) || destination.kind === 'https' || destination.kind === 'webdav';
    const transport = (guarded && (!deps.fetchImpl || deps.providerResolver)
      ? createProviderFetch(policy, deps.fetchImpl, deps.providerResolver)
      : deps.fetchImpl) ?? fetchImpl;
    const secret = deliverySecrets.get(destination.id);
    const master = secrets.credential;
    const context = `delivery-destination:${destination.id}`;
    const credentials = secret && master ? {
      load: async () => {
        const saved = await store.getDeliveryCredential(destination.id);
        return saved?.fingerprint === secretFingerprint(secret) ? openSecret(saved.ciphertext, master, context) : undefined;
      },
      save: (value: string) => store.putDeliveryCredential(destination.id, {
        ciphertext: sealSecret(value, master, context), fingerprint: secretFingerprint(secret), updatedAt: appNow().toISOString(),
      }),
    } : undefined;
    // TikTok ends the old refresh token on use, so losing the new one disconnects the account.
    if (destination.kind === 'tiktok' && !credentials) throw new Error('TikTok delivery needs the instance credential key, which keeps its changing token');
    return createDeliveryProvider(destination, secret, wrap(transport), {
      ...(!deps.fetchImpl || deps.providerResolver ? { policy, ...(deps.providerResolver ? { resolver: deps.providerResolver } : {}) } : {}),
      ...(credentials ? { credentials } : {}),
    });
  };

  const checkWorkOutput = async (source: RenderRecord) => {
    const { user } = await wiring.currentRenderCaller(source.principal, source.request);
    if (!source.request.work || !source.output) return user;
    const evidence = source.output.evidence;
    if (!evidence && isProgrammeScoped(user.groups, user.role))
      throw new RenderResourceError('ASSET_HELD', 403, 'Asset evidence unavailable');
    if (evidence?.assets.length) {
      await providersReady;
      const served = await servedIndex.forCaller({ groups: user.groups });
      const allowed = new Set(served.index.assets?.map(asset => asset.id));
      if (evidence.assets.some(asset => !allowed.has(asset.id)))
        throw new RenderResourceError('ASSET_HELD', 403, 'Asset licence or programme access changed');
    }
    const query = await expandFileQuery(queryFromInputs(source.request.inputs));
    if (query === undefined) throw new RenderResourceError('FILE_HELD', 403, 'Cannot verify project file access');
    const files = await renderFileScope({ store, projectAccessOf: wiring.projectAccessOf }, query, user);
    if (projectFileRefs(query).some(ref => !files?.ids.includes(ref.fileId) || (ref.projectId && files.projectId !== ref.projectId)))
      throw new RenderResourceError('FILE_HELD', 403, 'Project file access changed');
    return user;
  };

  /** Everything that must still hold before a write, or before the bytes are handed out. */
  const authorizeDelivery = async (delivery: DeliveryRecord, destination: ConfigDeliveryDestination, workPublication: boolean) => {
    if (await deliveryHeld(store, delivery)) throw new Error('Delivery principal is restricted or unavailable. Nothing was sent.');
    await assertProjectDeliveryAccess(delivery, destination, { config, store, access: wiring.projectAccessOf });
    if (delivery.approvalId) {
      const decision = await store.getApproval(delivery.approvalId);
      if (decision?.state !== 'approved' || decision.subjectType !== 'delivery' || decision.subjectRef !== delivery.id)
        throw new Error('Delivery approval is no longer valid');
    }
    if (!workPublication || !delivery.sourceRenderId) return;
    const source = await store.getRender(delivery.sourceRenderId, delivery.principal);
    if (!source?.request.work || !source.output || source.output.revokedAt || source.output.expiredAt || source.output.sha256 !== delivery.sha256)
      throw new Error('Render is no longer available');
    const user = await checkWorkOutput(source);
    const proof = source.output.evidence?.untilApproved;
    const rule = (await store.listOverlays()).get(source.request.toolId)?.enforce?.watermark;
    if (proof || rule === 'until-approved') {
      const current = proof && await approvedExportReview(store, { toolId: source.request.toolId,
        toolVersion: source.output.evidence!.tool.version, format: source.request.format, inputsDigest: proof.inputsDigest });
      if (!current || current.id !== proof?.approvalId || proof.marked) throw new Error('Export approval is no longer valid');
    }
    if (!destinationAvailableTo(destination, { userId: user.id, groups: user.groups, role: user.role as Role }, await store.listGrants())
      || !destination.formats.includes(delivery.format) || !deliverySecrets.has(destination.id)
      || (destination.approvalChain && !delivery.approvalId)) throw new Error('Destination permission changed');
  };

  const deliveryMediaUrl = (delivery: DeliveryRecord) => {
    const token = mintToken('lw/delivery-media', { d: delivery.id }, secrets.link, 3600, appNow().getTime());
    return `${config.instance.baseUrl.replace(/\/+$/, '')}/api/v1/delivery-media/${token}/media.${delivery.format}`;
  };
  /** Publishing platforms that take an address instead of bytes fetch here. */
  const serveDeliveryMedia: Handler = async (req, res, ctx) => {
    const missing = () => sendError(res, 404, 'NOT_FOUND', 'no such file');
    const claim = verifyToken<{ d?: unknown }>('lw/delivery-media', ctx.params.token as string, linkVerify, appNow().getTime());
    if (typeof claim?.d !== 'string') return missing();
    const delivery = await store.findDelivery(claim.d);
    const running = delivery?.state === 'delivering' || (delivery?.state === 'queued' && !!delivery.providerProgress?.pendingSince);
    if (!delivery || !running || ctx.params.file !== `media.${delivery.format}` || await deliveryHeld(store, delivery)) return missing();
    const destination = deliveryDestinations.get(delivery.destinationId);
    if (!destination || destination.enabled !== true || destinationVersion(destination) !== delivery.destinationVersion) return missing();
    const workPublication = !!delivery.sourceRenderId && delivery.idempotencyKey === publicationKey(delivery.sourceRenderId);
    try { await authorizeDelivery(delivery, destination, workPublication); } catch { return missing(); }
    const stored = await blobs.get(delivery.sourceRef);
    if (!stored) return missing();
    const bytes = await readBlobBody(stored.body, delivery.size + 1);
    if (sha256Hex(new Uint8Array(bytes)) !== delivery.sha256) return missing();
    res.writeHead(200, {
      'content-type': delivery.contentType, 'content-length': String(delivery.size),
      'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex', 'content-security-policy': "default-src 'none'; sandbox",
    });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  };
  router.add('GET', '/api/v1/delivery-media/:token/:file', serveDeliveryMedia, { delivery: 'person-private' });
  router.add('HEAD', '/api/v1/delivery-media/:token/:file', serveDeliveryMedia, { delivery: 'person-private' });

  const runDelivery = async (delivery: DeliveryRecord, supplied?: Uint8Array, nowOverride?: string): Promise<DeliveryRecord> => {
    const claimAt = nowOverride ?? appNow().toISOString();
    let started = await store.claimDelivery(delivery, claimAt);
    if (!started) return (await store.getDelivery(delivery.id, delivery.principal)) ?? delivery;
    const workPublication = !!delivery.sourceRenderId && delivery.idempotencyKey === publicationKey(delivery.sourceRenderId);
    let dispatched = false;
    let committed: DeliveryRecord | undefined;
    const releaseClaim = keepDeliveryClaim(store, started, appNow);
    try {
      if (await deliveryHeld(store, delivery)) throw new Error('Delivery principal is restricted or unavailable. Nothing was sent.');
      const destination = deliveryDestinations.get(delivery.destinationId);
      if (!destination || destination.enabled !== true) throw new Error('delivery destination is disabled or gone');
      if (destinationVersion(destination) !== delivery.destinationVersion) {
        throw new Error('delivery destination changed; create a new delivery against the current target');
      }
      let bytes = supplied;
      if (!bytes) {
        const stored = await blobs.get(delivery.sourceRef);
        if (!stored) throw new Error('delivery source bytes are unavailable');
        bytes = new Uint8Array(await readBlobBody(stored.body, delivery.size + 1));
      }
      if (bytes.byteLength !== delivery.size || sha256Hex(bytes) !== delivery.sha256) {
        throw new Error('delivery source bytes no longer match the immutable digest');
      }
      const packet = delivery.packetBlobKey && delivery.packetSha256
        ? await loadReleasePacket(blobs, delivery.packetBlobKey, delivery.packetSha256)
        : undefined;
      const authorize = () => authorizeDelivery(delivery, destination, workPublication);
      await authorize();
      if (delivery.projectSource && config.submit.scanHook) {
        const verdict = await runScanHook(config.submit.scanHook, Buffer.from(bytes), {
          checksum: delivery.sha256, filename: delivery.name, contentType: delivery.contentType,
        }, fetchImpl);
        if (verdict.verdict === 'reject' || (verdict.verdict === 'error' && config.submit.scanHook.onError !== 'allow')) {
          throw new Error('Project file was refused by the configured scan policy; nothing was sent');
        }
      }
      await authorize();
      // Multi-step adapters authorize each write after setup (e.g. login).
      // Direct uploads already passed authorize() above.
      let writing = ['s3', 'https', 'webdav'].includes(destination.kind);
      // Keep evidence of an accepted write across later receipt/read-back failures.
      const tracked = (transport: typeof fetch): typeof fetch => async (input, init) => {
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (!writing || !['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) return transport(input, init);
        try {
          const response = await transport(input, init);
          if (response.ok || response.status >= 500 || response.status === 408) dispatched = true;
          return response;
        } catch (error) {
          if (!(error instanceof ProviderEgressError) || ['transport', 'aborted', 'size', 'encoding'].includes(error.code))
            dispatched = true;
          throw error;
        }
      };
      const provider = deliveryProviderFor(destination, workPublication ? tracked : undefined);
      const saveProgress = async (progress: NonNullable<DeliveryRecord['providerProgress']>) => {
        started = { ...started!, providerProgress: progress, updatedAt: appNow().toISOString() };
        await store.putDelivery(started);
        // A recorded intermediate step can be resumed without repeating it.
        writing = false;
        if (!progress.remoteId) dispatched = false;
      };
      const receipt = await provider.deliver({
        deliveryId: delivery.id,
        progress: started.providerProgress,
        providerProgress: started.providerProgress,
        checkpoint: saveProgress,
        onProgress: saveProgress,
        authorize: async () => { await authorize(); writing = true; },
        bytes,
        name: delivery.name,
        format: delivery.format,
        contentType: delivery.contentType,
        sha256: delivery.sha256,
        ...(packet ? { packet } : {}),
        ...(config.instance.baseUrl.startsWith('https:') ? { mediaUrl: () => deliveryMediaUrl(delivery) } : {}),
      });
      const now = appNow().toISOString();
      dispatched = true;
      if (!receipt.remoteId) throw new Error('Missing provider receipt');
      const delivered: DeliveryRecord = {
        ...started,
        state: 'delivered',
        remoteId: receipt.remoteId,
        ...(receipt.url ? { url: receipt.url } : {}),
        ...(receipt.deliveredSha256 ? { deliveredSha256: receipt.deliveredSha256 } : {}),
        transformation: receipt.transformation,
        updatedAt: now,
        deliveredAt: now,
      };
      await store.putDelivery(delivered);
      committed = delivered;
      await audit(delivery.principal, 'delivery.delivered', `delivery:${delivery.id}`, {
        destinationId: delivery.destinationId,
        remoteId: receipt.remoteId,
        name: delivery.name,
        format: delivery.format,
        size: delivery.size,
        sha256: delivery.sha256,
        transformation: receipt.transformation,
        ...(delivery.campaignId ? { campaignId: delivery.campaignId } : {}),
      });
      if (delivery.campaignId && delivery.editionId) {
        try {
          const packetCellKey = typeof (packet?.json?.campaign as { cellKey?: unknown } | undefined)?.cellKey === 'string'
            ? ((packet!.json!.campaign as { cellKey: string }).cellKey)
            : undefined;
          const edCells = await store.listCampaignCells(delivery.editionId);
          for (const cell of edCells) {
            const matchesCell = packetCellKey
              ? cell.cellKey === packetCellKey
              : (cell.lastDeliveryId === delivery.id || (Boolean(delivery.sourceRenderId) && cell.renderId === delivery.sourceRenderId));
            if (!matchesCell) continue;
            await store.putCampaignCell({
              ...cell,
              scheduleStatus: 'published',
              ...(receipt.url ? { publishedUrl: receipt.url } : {}),
              publishedAt: now,
              lastDeliveryId: delivery.id,
              updatedAt: now,
            });
            if (cell.bindingSourceId && cell.bindingRecordKey) {
              const match = /^(sheets|airtable):\/\/([^/]+)\/(.*)$/.exec(cell.bindingSourceId);
              if (match) {
                const ds = dataSourcesById.get(match[2]!);
                if (ds && ds.enabled !== false && ds.options?.writeback) {
                  const driver = createDataSourceDriver(ds, dataSourceSecrets.get(ds.id), fetchImpl);
                  await driver.writeBack?.(match[3]!, [{
                    recordKey: cell.bindingRecordKey,
                    status: 'delivered',
                    ...(receipt.url ? { url: receipt.url } : {}),
                    sha256: delivery.sha256,
                  }]);
                }
              }
            }
          }
        } catch { /* best-effort cell/writeback update never rolls back an already-delivered receipt */ }
      }
      return delivered;
    } catch (error) {
      if (committed) return committed;
      if (error instanceof DeliveryPendingError) {
        const now = appNow();
        const pendingSince = started.providerProgress?.pendingSince ?? now.toISOString();
        if (now.getTime() - Date.parse(pendingSince) < DELIVERY_PENDING_LIMIT_MS) {
          const waiting: DeliveryRecord = { ...started, state: 'queued', providerProgress: { ...started.providerProgress, pendingSince }, updatedAt: now.toISOString() };
          await store.putDelivery(waiting);
          return waiting;
        }
      }
      // After dispatch there is no safe evidence of non-publication.
      const uncertain = workPublication && dispatched;
      const failed: DeliveryRecord = {
        ...started,
        // A retry gets the whole waiting time again.
        ...(started.providerProgress?.pendingSince ? { providerProgress: { ...started.providerProgress, pendingSince: undefined } } : {}),
        state: uncertain ? 'unresolved' : 'failed',
        error: uncertain ? 'Provider acceptance is unknown. Verify externally before resending.' : error instanceof Error ? error.message : String(error),
        updatedAt: new Date().toISOString(),
      };
      await store.putDelivery(failed);
      await audit(delivery.principal, uncertain ? 'delivery.unresolved' : 'delivery.failed', `delivery:${delivery.id}`, {
        destinationId: delivery.destinationId,
        name: delivery.name,
        format: delivery.format,
        size: delivery.size,
        sha256: delivery.sha256,
        attempt: failed.attempt,
      });
      return failed;
    } finally { releaseClaim(); }
  };

  const brandPages = createBrandPages({ config, store, blobs, notifier, audit, memberOf, serviceAccountOf, requireAction });
  const brandEdits = createBrandEdits({ config, store, blobs, brand, notifier, audit, memberOf, serviceAccountOf, requireAction });
  wiring.onBrandEditState = brandEdits.noteState;

  /** Settle the one delivery an approval names. The immutable record is the
   *  approval subject, so the decision cannot be replayed over different bytes
   *  or a changed destination. */
  const settleDeliveryApproval = async (approval: Approval, actorId: string): Promise<boolean> => {
    if (approval.subjectType !== 'delivery') return false;
    const principal = `user:${approval.createdBy}`;
    const delivery = await store.getDelivery(approval.subjectRef, principal);
    if (!delivery || delivery.approvalId !== approval.id) return true;
    if (delivery.state !== 'awaiting-approval') return true;
    let settled: DeliveryRecord;
    if (approval.state === 'approved') {
      const nowIso = appNow().toISOString();
      if (delivery.deliverNotBefore && Date.parse(delivery.deliverNotBefore) > Date.parse(nowIso)) {
        settled = { ...delivery, state: 'queued', updatedAt: nowIso };
        await store.putDelivery(settled);
      } else {
        settled = await runDelivery(delivery, undefined, nowIso);
      }
    } else {
      const state = approval.state === 'withdrawn' ? 'cancelled' : 'rejected';
      settled = {
        ...delivery,
        state,
        error: state === 'cancelled' ? 'delivery approval was withdrawn' : 'delivery approval was rejected',
        updatedAt: new Date().toISOString(),
      };
      await store.putDelivery(settled);
      await audit(`user:${actorId}`, `delivery.${state}`, `delivery:${delivery.id}`, {
        approvalId: approval.id, destinationId: delivery.destinationId, sha256: delivery.sha256,
      });
    }
    await store.putMessage({
      id: `msg_${randomId(8)}`,
      kind: 'approval', severity: settled.state === 'delivered' ? 'info' : 'action',
      audience: { users: [approval.createdBy] },
      title: settled.state === 'delivered'
        ? `Delivered: ${delivery.name}`
        : `Delivery ${settled.state}: ${delivery.name}`,
      body: settled.state === 'delivered'
        ? 'Your approved file was delivered to its organization destination.'
        : (settled.error ?? `The delivery is ${settled.state}.`),
      cta: { label: 'View', url: '/admin#/approvals' },
      data: { deliveryId: delivery.id, approvalId: approval.id, state: settled.state },
      dismissible: true,
    });
    notifier.event('delivery.decided', {
      id: delivery.id, approvalId: approval.id, state: settled.state, destinationId: delivery.destinationId,
    });
    return true;
  };

  // Safe descriptors only: the caller never sees endpoint, bucket, prefix or
  // credentialRef. Per-target deny grants and group exposure both remove the
  // target entirely rather than disclosing an unusable destination.
  router.add('GET', '/api/v1/destinations', async (req, res) => {
    const user = await requireDeliveryActor(req, res);
    if (!user) return;
    const grants = await store.listGrants();
    const principal = { userId: user.id, groups: user.groups, role: user.role as Role };
    const destinations = config.delivery.destinations
      .filter((destination) => destinationAvailableTo(destination, principal, grants))
      .map((destination) => destinationDescriptor(destination, config.delivery.maxBytes));
    sendJson(res, 200, { destinations }, { 'cache-control': 'private, no-store' });
  });

  router.add('POST', '/api/v1/destinations/:id/deliveries', async (req, res, ctx) => {
    const destinationId = ctx.params.id as string;
    const user = await requireAction(req, res, 'delivery.create', [`destination:${destinationId}`, '*']);
    if (!user) return;
    const destination = deliveryDestinations.get(destinationId);
    const grants = await store.listGrants();
    if (!destination || !destinationAvailableTo(
      destination,
      { userId: user.id, groups: user.groups, role: user.role as Role },
      grants,
    )) {
      return sendError(res, 404, 'NOT_FOUND', 'no such delivery destination');
    }
    if (!deliverySecrets.has(destination.id)) {
      return sendError(res, 503, 'DESTINATION_UNAVAILABLE', 'delivery destination credential is not configured');
    }
    const approvalChain = destination.approvalChain
      ? await store.getChain(destination.approvalChain)
      : null;
    if (destination.approvalChain && !approvalChain) {
      return sendError(res, 503, 'APPROVAL_CHAIN_UNAVAILABLE', 'the destination approval chain is not configured');
    }
    // A token asks for the delivery's approval only with approvals.request (plans/82 M7).
    if (approvalChain && user.id.startsWith('svc_') && !(await wiring.approvalAskingToken(req))) {
      return sendError(res, 403, 'HUMAN_APPROVAL_REQUIRED', 'this destination requires a member to request human approval');
    }
    const maxBytes = Math.min(config.delivery.maxBytes, destination.maxBytes ?? config.delivery.maxBytes);
    const query = ctx.url.searchParams;
    let deliverNotBefore: string | undefined;
    const rawNotBefore = query.get('deliverNotBefore')?.trim();
    if (rawNotBefore) {
      if (!Number.isFinite(Date.parse(rawNotBefore))) {
        return sendError(res, 400, 'INVALID_INPUT', 'deliverNotBefore must be a valid ISO-8601 timestamp');
      }
      deliverNotBefore = new Date(Date.parse(rawNotBefore)).toISOString();
    }
    let parsedEditorial: ParsedEditorialHeader | undefined;
    try {
      parsedEditorial = parseEditorialHeader(req.headers['x-lolly-editorial']);
    } catch (err) {
      if (err instanceof EditorialValidationError) {
        return sendError(res, 400, err.code, err.message);
      }
      return sendError(res, 400, 'INVALID_INPUT', 'invalid x-lolly-editorial header');
    }
    const now = appNow().toISOString();
    if (parsedEditorial?.embargoUntil) {
      const embargoMs = Date.parse(parsedEditorial.embargoUntil);
      const effectiveSendMs = deliverNotBefore ? Date.parse(deliverNotBefore) : Date.parse(now);
      if (effectiveSendMs < embargoMs) {
        return sendError(res, 409, 'EMBARGO_ACTIVE', `slot is under embargo until ${parsedEditorial.embargoUntil}`);
      }
    }
    const selectingProject = ['projectId', 'fileId', 'checksum'].some(key => query.has(key));
    let projectInput: Awaited<ReturnType<typeof projectSubmissionInput>> = null;
    let bytes: Buffer, name: string, format: string, mime: string;
    if (selectingProject) {
      if (!destination.projectFiles) return sendError(res, 415, 'SUBJECT_NOT_ALLOWED', 'this destination accepts signed exports only');
      if (query.has('name') || query.has('format')) return sendError(res, 400, 'INVALID_INPUT', 'project delivery uses the stored original name and format');
      try {
        if ((await readRaw(req, 1)).length) return sendError(res, 400, 'INVALID_INPUT', 'project-file delivery requires an empty body');
        projectInput = await projectSubmissionInput(query, { config, store, blobs, user, maxBytes, currentUser: () => memberOf(req), access: wiring.projectAccessOf });
      } catch (error) {
        if (error instanceof ProjectSubmissionError) return sendError(res, error.status, error.code, error.message);
        return sendError(res, 400, 'INVALID_INPUT', 'project-file delivery requires an empty body and a readable original');
      }
      if (!projectInput) return sendError(res, 400, 'INVALID_INPUT', 'project source is required');
      bytes = projectInput.bytes; name = projectInput.name;
      const sniffed = sniffBytes(bytes, { filename: name });
      format = sniffed.format; mime = sniffed.contentType;
      if (!await projectInput.stillReadable()) return sendError(res, 404, 'NOT_FOUND', 'project file is no longer readable');
    } else {
      name = (query.get('name') ?? '').trim();
      format = (query.get('format') ?? '').trim().toLowerCase();
      if (!name || name.length > 200 || !/^[a-z0-9][a-z0-9-]*$/i.test(format)) {
        return sendError(res, 400, 'INVALID_INPUT', 'name (1-200 characters) and format are required');
      }
      if (!destination.formats.includes(format)) return sendError(res, 415, 'FORMAT_NOT_ALLOWED', `${format} is not allowed for this destination`);
      try { bytes = await readRaw(req, maxBytes); }
      catch { return sendError(res, 413, 'PAYLOAD_TOO_LARGE', `delivery exceeds the ${maxBytes} byte cap`); }
      if (!bytes.length) return sendError(res, 400, 'INVALID_INPUT', 'empty delivery body');
      const gate = await verifyLollyExport(bytes, format);
      if (!gate.ok) return sendError(res, 422, 'NOT_LOLLY_EXPORT', gate.detail ?? 'only Lolly exports may be delivered');
      mime = deliveryContentType(format);
    }
    if (!destination.formats.includes(format)) return sendError(res, 415, 'FORMAT_NOT_ALLOWED', `${format} is not allowed for this destination`);
    const sha256 = sha256Hex(bytes), version = destinationVersion(destination);
    const editorialDigest = parsedEditorial ? sha256Hex(canonicalJson(parsedEditorial)) : undefined;
    const requestHash = sha256Hex(JSON.stringify({ destinationId, version, name, format, contentType: mime, size: bytes.length, sha256,
      ...(projectInput ? { projectSource: projectInput.source } : {}),
      ...(deliverNotBefore ? { deliverNotBefore } : {}),
      ...(editorialDigest ? { editorialDigest } : {}),
    }));
    const idempotencyKey = String(req.headers['idempotency-key'] ?? '').trim();
    if (idempotencyKey.length > 200) return sendError(res, 400, 'INVALID_INPUT', 'Idempotency-Key is at most 200 characters');
    const principal = `user:${user.id}`;
    if (idempotencyKey) {
      const existing = await store.findDeliveryByIdempotency(principal, idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          return sendError(res, 409, 'IDEMPOTENCY_KEY_REUSED', 'this Idempotency-Key was already used for a different delivery');
        }
        return sendJson(res, 200, deliveryWire(existing), { 'cache-control': 'private, no-store' });
      }
    }

    const id = `del_${randomId(16)}`;
    const approvalId = approvalChain ? `apr_${randomId(8)}` : undefined;
    const sourceRef = `delivery/${id}/source`;
    const packetBuilt = parsedEditorial
      ? buildDirectReleasePacket({
          deliveryId: id,
          createdAt: now,
          destinationId,
          name,
          format,
          contentType: mime,
          size: bytes.length,
          sha256,
          parsedEditorial,
          deliverNotBefore,
        })
      : undefined;
    const delivery: DeliveryRecord = {
      id,
      principal,
      destinationId,
      destinationVersion: version,
      name,
      format,
      contentType: mime,
      size: bytes.length,
      sha256,
      requestHash,
      sourceRef,
      ...(projectInput ? { projectSource: projectInput.source } : {}),
      state: approvalChain ? 'awaiting-approval' : 'queued',
      attempt: 0,
      ...(approvalId ? { approvalId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(deliverNotBefore ? { deliverNotBefore } : {}),
      ...(packetBuilt ? { packetBlobKey: packetBuilt.blobKey, packetSha256: packetBuilt.sha256 } : {}),
      createdAt: now,
      updatedAt: now,
    };
    try {
      await blobs.put(sourceRef, bytes, mime);
      if (packetBuilt) {
        await storeReleasePacket(blobs, packetBuilt);
      }
      await store.putDelivery(delivery);
      if (approvalChain && approvalId) {
        await store.putApproval(createApproval({
          id: approvalId,
          subjectType: 'delivery',
          subjectRef: id,
          title: `Deliver ${name} to ${destination.label}`,
          chain: approvalChain,
          nominees: [],
          createdBy: user.id,
          now,
        }));
      }
    } catch (error) {
      try { await blobs.delete(sourceRef); } catch { /* best-effort orphan cleanup */ }
      if (packetBuilt) {
        try { await blobs.delete(packetBuilt.blobKey); } catch { /* best-effort packet cleanup */ }
      }
      // Postgres' (principal,idempotency_key) unique index closes the race
      // between two replicas that both observed no record above. If this loser
      // can now see the winner, return normal idempotency semantics rather than
      // surfacing the constraint as a staging failure.
      const raced = idempotencyKey
        ? await store.findDeliveryByIdempotency(principal, idempotencyKey).catch(() => null)
        : null;
      if (raced) {
        if (raced.requestHash !== requestHash) {
          return sendError(res, 409, 'IDEMPOTENCY_KEY_REUSED', 'this Idempotency-Key was already used for a different delivery');
        }
        return sendJson(res, 200, deliveryWire(raced), { 'cache-control': 'private, no-store' });
      }
      return sendError(res, 502, 'DELIVERY_STAGE_FAILED', (error as Error).message);
    }
    await audit(principal, 'delivery.created', `delivery:${id}`, {
      destinationId, name, format, size: bytes.length, sha256,
      ...(approvalId ? { approvalId } : {}),
    });
    if (approvalChain && approvalId) {
      const approval = await store.getApproval(approvalId);
      const step = approval ? currentStep(approval) : null;
      await audit(principal, 'approval.submit', `approval:${approvalId}`, {
        chainId: approvalChain.id, subjectType: 'delivery', deliveryId: id,
      });
      if (step) {
        await store.putMessage({
          id: `msg_${randomId(8)}`,
          kind: 'approval', severity: 'action', audience: { groups: step.approvers.groups },
          title: `Approval requested: Deliver ${name} to ${destination.label}`,
          body: `${await wiring.askerOf(user)} asked for review on the “${step.name}” step.`,
          cta: { label: 'Review', url: '/admin#/approvals' },
          data: { approvalId, stepIndex: String(approval!.stepIndex) },
          dismissible: true,
        });
        const reviewers = (await store.listUsers()).filter((candidate) =>
          !candidate.disabledAt && candidate.id !== user.id && isEligible(step, candidate.groups));
        notifier.email(reviewers.map((candidate) => candidate.email),
          `Approval requested: Deliver ${name} to ${destination.label}`,
          `${await wiring.askerOf(user)} asked for review on the “${step.name}” step.\n\nReview it: ${config.instance.baseUrl}/admin#/approvals`);
      }
      notifier.event('approval.requested', {
        id: approvalId, title: `Deliver ${name} to ${destination.label}`,
        chainId: approvalChain.id, by: user.email,
      });
      return sendJson(res, 202, deliveryWire(delivery), {
        location: `/api/v1/deliveries/${id}`, 'cache-control': 'private, no-store',
      });
    }
    if (deliverNotBefore && Date.parse(deliverNotBefore) > Date.parse(now)) {
      return sendJson(res, 202, deliveryWire(delivery), {
        location: `/api/v1/deliveries/${id}`, 'cache-control': 'private, no-store',
      });
    }
    const completed = await runDelivery(delivery, bytes, now);
    if (completed.state === 'failed') {
      return sendError(res, 502, 'DELIVERY_FAILED', completed.error ?? 'delivery failed', { delivery: deliveryWire(completed) });
    }
    sendJson(res, 201, deliveryWire(completed), { location: `/api/v1/deliveries/${id}`, 'cache-control': 'private, no-store' });
  });
  const loadJobOutput = async (id: string, owner: string, res: ServerResponse): Promise<RetainedOutput | null> => {
    const job = await store.getAutomationJob(id, owner);
    if (!job) { sendError(res, 404, 'NOT_FOUND', 'no such automation job'); return null; }
    if (job.state !== 'done') { sendError(res, 409, 'JOB_NOT_DONE', 'the automation job has not completed'); return null; }
    const format = job.verb === 'render' && typeof job.request.format === 'string'
      ? job.request.format.trim().toLowerCase()
      : '';
    if (!format || !job.resultRef || !job.resultSha256) {
      sendError(res, 409, 'JOB_OUTPUT_NOT_DELIVERABLE', 'only a completed render output can be delivered');
      return null;
    }
    return { format, ref: job.resultRef, sha256: job.resultSha256, ...(job.resultMime ? { mime: job.resultMime } : {}), facts: { sourceJobId: job.id },
      codes: { undeliverable: 'JOB_OUTPUT_NOT_DELIVERABLE', gone: 'JOB_OUTPUT_GONE', corrupt: 'JOB_OUTPUT_CORRUPT' } };
  };
  const loadRenderOutput = async (id: string, owner: string, res: ServerResponse): Promise<RetainedOutput | null> => {
    const render = await store.getRender(id, owner);
    if (!render) { sendError(res, 404, 'NOT_FOUND', 'no such render'); return null; }
    try { await checkWorkOutput(render); }
    catch (e) {
      if (!(e instanceof RenderResourceError)) throw e;
      sendError(res, e.status, e.code, e.message);
      return null;
    }
    if (render.state !== 'succeeded' || !render.output) { sendError(res, 409, 'RENDER_NOT_SUCCEEDED', 'render has no successful output'); return null; }
    if (render.output.expiredAt) { sendError(res, 410, 'OUTPUT_EXPIRED', 'output retention has removed this output; its record and receipt remain'); return null; }
    if (render.output.revokedAt) { sendError(res, 410, 'OUTPUT_REVOKED', 'Output access ended'); return null; }
    return { ...(render.request.work ? { workKey: publicationKey(render.id) } : {}), format: render.request.format, ref: render.output.ref, sha256: render.output.sha256, mime: render.output.mime, facts: { sourceRenderId: render.id },
      codes: { undeliverable: 'OUTPUT_NOT_DELIVERABLE', gone: 'OUTPUT_UNAVAILABLE', corrupt: 'OUTPUT_INTEGRITY' } };
  };
  const sendUnresolved = (res: ServerResponse, delivery: DeliveryRecord) =>
    sendError(res, 502, 'DELIVERY_UNRESOLVED', delivery.error ?? 'Provider acceptance is unknown', { delivery: deliveryWire(delivery) });
  const deliverRetainedOutput = (load: typeof loadJobOutput): Handler => async (req, res, ctx) => {
    const body = (await readJson(req, DELIVERY_BODY_BYTES)) as {
      destinationId?: unknown;
      name?: unknown;
      format?: unknown;
      deliverNotBefore?: unknown;
    } | null;
    const destinationId = typeof body?.destinationId === 'string' ? body.destinationId.trim() : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!destinationId || !name || name.length > 200) {
      return sendError(res, 400, 'INVALID_INPUT', 'destinationId and name (1-200 characters) are required');
    }
    let deliverNotBefore: string | undefined;
    if (body?.deliverNotBefore !== undefined && body.deliverNotBefore !== null) {
      if (typeof body.deliverNotBefore !== 'string' || !Number.isFinite(Date.parse(body.deliverNotBefore))) {
        return sendError(res, 400, 'INVALID_INPUT', 'deliverNotBefore must be a valid ISO-8601 timestamp');
      }
      deliverNotBefore = new Date(Date.parse(body.deliverNotBefore)).toISOString();
    }
    const user = await requireAction(req, res, 'delivery.create', [`destination:${destinationId}`, '*']);
    if (!user) return;
    const destination = deliveryDestinations.get(destinationId);
    const grants = await store.listGrants();
    if (!destination || !destinationAvailableTo(
      destination,
      { userId: user.id, groups: user.groups, role: user.role as Role },
      grants,
    )) {
      return sendError(res, 404, 'NOT_FOUND', 'no such delivery destination');
    }
    if (!deliverySecrets.has(destination.id)) {
      return sendError(res, 503, 'DESTINATION_UNAVAILABLE', 'delivery destination credential is not configured');
    }
    const approvalChain = destination.approvalChain
      ? await store.getChain(destination.approvalChain)
      : null;
    if (destination.approvalChain && !approvalChain) {
      return sendError(res, 503, 'APPROVAL_CHAIN_UNAVAILABLE', 'the destination approval chain is not configured');
    }
    // A token asks for the delivery's approval only with approvals.request (plans/82 M7).
    if (approvalChain && user.id.startsWith('svc_') && !(await wiring.approvalAskingToken(req))) {
      return sendError(res, 403, 'HUMAN_APPROVAL_REQUIRED', 'this destination requires a member to request human approval');
    }

    const owner = user.id.startsWith('svc_') ? `service:${user.id}` : `user:${user.id}`;
    const output = await load(ctx.params.id as string, owner, res);
    if (!output) return;
    const { format } = output;
    if (body?.format !== undefined && (typeof body.format !== 'string' || body.format.trim().toLowerCase() !== format)) {
      return sendError(res, 409, 'OUTPUT_FORMAT_MISMATCH', 'format must match the immutable render output');
    }
    if (!destination.formats.includes(format)) {
      return sendError(res, 415, 'FORMAT_NOT_ALLOWED', `${format} is not allowed for this destination`);
    }
    const mime = deliveryContentType(format);
    if (output.mime && output.mime.split(';', 1)[0] !== mime.split(';', 1)[0]) {
      return sendError(res, 409, output.codes.undeliverable, 'the render output MIME does not match its format');
    }
    const maxBytes = Math.min(config.delivery.maxBytes, destination.maxBytes ?? config.delivery.maxBytes);
    const source = await blobs.get(output.ref);
    if (!source) return sendError(res, 410, output.codes.gone, 'the retained render output is no longer available');
    if (!source.stat.size) return sendError(res, 409, output.codes.undeliverable, 'the render output is empty');
    if (source.stat.size > maxBytes) {
      return sendError(res, 413, 'PAYLOAD_TOO_LARGE', `delivery exceeds the ${maxBytes} byte cap`);
    }
    let bytes: Buffer;
    try {
      bytes = await readBlobBody(source.body, maxBytes);
    } catch {
      return sendError(res, 413, 'PAYLOAD_TOO_LARGE', `delivery exceeds the ${maxBytes} byte cap`);
    }
    const sha256 = sha256Hex(bytes);
    if (bytes.length !== source.stat.size || sha256 !== output.sha256) {
      return sendError(res, 409, output.codes.corrupt, 'the retained render output failed its integrity check');
    }
    const gate = await verifyLollyExport(bytes, format);
    if (!gate.ok) return sendError(res, 422, 'NOT_LOLLY_EXPORT', gate.detail ?? 'only Lolly exports may be delivered');

    const version = destinationVersion(destination);
    const requestHash = sha256Hex(JSON.stringify({
      destinationId, version, name, format, contentType: mime, size: bytes.length, sha256,
      ...output.facts,
    }));
    const idempotencyKey = output.workKey ?? String(req.headers['idempotency-key'] ?? '').trim();
    if (idempotencyKey.length > 200) return sendError(res, 400, 'INVALID_INPUT', 'Idempotency-Key is at most 200 characters');
    const principal = `user:${user.id}`;
    if (idempotencyKey) {
      const existing = await store.findDeliveryByIdempotency(principal, idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          return sendError(res, 409, 'IDEMPOTENCY_KEY_REUSED', 'this Idempotency-Key was already used for a different delivery');
        }
        if (existing.state === 'unresolved') return sendUnresolved(res, existing);
        return sendJson(res, 200, deliveryWire(existing), { 'cache-control': 'private, no-store' });
      }
    }

    const id = `del_${randomId(16)}`;
    const approvalId = approvalChain ? `apr_${randomId(8)}` : undefined;
    const now = appNow().toISOString();
    const delivery: DeliveryRecord = {
      id,
      principal,
      destinationId,
      destinationVersion: version,
      name,
      format,
      contentType: mime,
      size: bytes.length,
      sha256,
      requestHash,
      sourceRef: output.ref,
      ...output.facts,
      state: approvalChain ? 'awaiting-approval' : 'queued',
      attempt: 0,
      ...(approvalId ? { approvalId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      createdAt: now,
      updatedAt: now,
      ...(deliverNotBefore ? { deliverNotBefore } : {}),
    };
    try {
      await store.putDelivery(delivery);
      if (approvalChain && approvalId) {
        await store.putApproval(createApproval({
          id: approvalId,
          subjectType: 'delivery',
          subjectRef: id,
          title: `Deliver ${name} to ${destination.label}`,
          chain: approvalChain,
          nominees: [],
          createdBy: user.id,
          now,
        }));
      }
    } catch (error) {
      const raced = idempotencyKey
        ? await store.findDeliveryByIdempotency(principal, idempotencyKey).catch(() => null)
        : null;
      if (raced) {
        if (raced.requestHash !== requestHash) {
          return sendError(res, 409, 'IDEMPOTENCY_KEY_REUSED', 'this Idempotency-Key was already used for a different delivery');
        }
        if (raced.state === 'unresolved') return sendUnresolved(res, raced);
        return sendJson(res, 200, deliveryWire(raced), { 'cache-control': 'private, no-store' });
      }
      return sendError(res, 502, 'DELIVERY_STAGE_FAILED', (error as Error).message);
    }
    await audit(principal, 'delivery.created', `delivery:${id}`, {
      destinationId, name, format, size: bytes.length, sha256, ...output.facts,
      ...(approvalId ? { approvalId } : {}),
    });
    if (approvalChain && approvalId) {
      const approval = await store.getApproval(approvalId);
      const step = approval ? currentStep(approval) : null;
      await audit(principal, 'approval.submit', `approval:${approvalId}`, {
        chainId: approvalChain.id, subjectType: 'delivery', deliveryId: id, ...output.facts,
      });
      if (step) {
        await store.putMessage({
          id: `msg_${randomId(8)}`,
          kind: 'approval', severity: 'action', audience: { groups: step.approvers.groups },
          title: `Approval requested: Deliver ${name} to ${destination.label}`,
          body: `${await wiring.askerOf(user)} asked for review on the “${step.name}” step.`,
          cta: { label: 'Review', url: '/admin#/approvals' },
          data: { approvalId, stepIndex: String(approval!.stepIndex) },
          dismissible: true,
        });
        const reviewers = (await store.listUsers()).filter((candidate) =>
          !candidate.disabledAt && candidate.id !== user.id && isEligible(step, candidate.groups));
        notifier.email(reviewers.map((candidate) => candidate.email),
          `Approval requested: Deliver ${name} to ${destination.label}`,
          `${await wiring.askerOf(user)} asked for review on the “${step.name}” step.\n\nReview it: ${config.instance.baseUrl}/admin#/approvals`);
      }
      notifier.event('approval.requested', {
        id: approvalId, title: `Deliver ${name} to ${destination.label}`,
        chainId: approvalChain.id, by: user.email,
      });
      return sendJson(res, 202, deliveryWire(delivery), {
        location: `/api/v1/deliveries/${id}`, 'cache-control': 'private, no-store',
      });
    }
    if (deliverNotBefore && Date.parse(deliverNotBefore) > Date.parse(now)) {
      return sendJson(res, 202, deliveryWire(delivery), {
        location: `/api/v1/deliveries/${id}`, 'cache-control': 'private, no-store',
      });
    }
    const completed = await runDelivery(delivery, bytes, now);
    if (completed.state === 'unresolved') return sendUnresolved(res, completed);
    if (completed.state === 'failed') {
      return sendError(res, 502, 'DELIVERY_FAILED', completed.error ?? 'delivery failed', { delivery: deliveryWire(completed) });
    }
    sendJson(res, 201, deliveryWire(completed), {
      location: `/api/v1/deliveries/${id}`, 'cache-control': 'private, no-store',
    });
  };
  router.add('POST', '/api/v1/jobs/:id/deliveries', deliverRetainedOutput(loadJobOutput));
  router.add('POST', '/api/v1/renders/:id/deliveries', deliverRetainedOutput(loadRenderOutput));

  router.add('GET', '/api/v1/deliveries', async (req, res) => {
    const user = await requireDeliveryActor(req, res);
    if (!user) return;
    const deliveries = await store.listDeliveries(`user:${user.id}`);
    const results = new Map((await store.listDeliveryResults(deliveries.map((d) => d.id))).map((r) => [r.deliveryId, r]));
    sendJson(res, 200, {
      deliveries: deliveries.map((d) => deliveryWire(d, results.get(d.id))),
    }, { 'cache-control': 'private, no-store' });
  });

  router.add('GET', '/api/v1/deliveries/:id', async (req, res, ctx) => {
    const user = await requireDeliveryActor(req, res);
    if (!user) return;
    const delivery = await store.getDelivery(ctx.params.id as string, `user:${user.id}`);
    if (!delivery) return sendError(res, 404, 'NOT_FOUND', 'no such delivery');
    sendJson(res, 200, deliveryWire(delivery, (await store.listDeliveryResults([delivery.id]))[0]), { 'cache-control': 'private, no-store' });
  });

  router.add('POST', '/api/v1/deliveries/:id/retry', async (req, res, ctx) => {
    const user = await requireDeliveryActor(req, res);
    if (!user) return;
    const principal = `user:${user.id}`;
    const delivery = await store.getDelivery(ctx.params.id as string, principal);
    if (!delivery) return sendError(res, 404, 'NOT_FOUND', 'no such delivery');
    if (delivery.state === 'delivered') return sendError(res, 409, 'ALREADY_DELIVERED', 'this delivery already completed');
    if (delivery.state !== 'failed') {
      return sendError(res, 409, 'DELIVERY_NOT_RETRYABLE', `a ${delivery.state} delivery cannot be retried`);
    }
    if (delivery.sourceRemovedAt) return sendError(res, 410, 'DELIVERY_FILE_REMOVED', 'Retention removed the file this delivery kept. Send the file again as a new delivery.');
    const destination = deliveryDestinations.get(delivery.destinationId);
    if (!destination || destination.enabled !== true) {
      return sendError(res, 410, 'DESTINATION_GONE', 'the delivery destination is no longer available');
    }
    const grants = await store.listGrants();
    if (!destinationAvailableTo(
      destination,
      { userId: user.id, groups: user.groups, role: user.role as Role },
      grants,
    )) {
      return sendError(res, 403, 'FORBIDDEN', 'delivery.create required for this destination');
    }
    if (destinationVersion(destination) !== delivery.destinationVersion) {
      return sendError(res, 409, 'DESTINATION_CHANGED', 'the destination changed; create a new delivery against its current configuration');
    }
    const completed = await runDelivery(delivery);
    if (completed.state === 'unresolved') return sendUnresolved(res, completed);
    if (completed.state === 'failed') {
      return sendError(res, 502, 'DELIVERY_FAILED', completed.error ?? 'delivery failed', { delivery: deliveryWire(completed) });
    }
    sendJson(res, 200, deliveryWire(completed), { 'cache-control': 'private, no-store' });
  });

  const settleStalled = () => settleStalledDeliveries({ store, now: appNow, onSettled: async (delivery) => {
    if (!delivery.principal.startsWith('user:') || delivery.principal.startsWith('user:svc_')) return;
    await store.putMessage({
      id: `msg_${randomId(8)}`, kind: 'approval', severity: 'action', audience: { users: [delivery.principal.slice(5)] },
      title: `Check this delivery: ${delivery.name}`, body: delivery.error ?? '', data: { deliveryId: delivery.id, state: delivery.state }, dismissible: true,
    });
  } });
  const deliveryScheduler = startDeliveryScheduler({
    store,
    runDelivery,
    settleStalled,
    now: appNow,
    intervalMs: deps.backgroundPollMs ?? 0,
  });
  deps.onDeliveryScheduler?.(deliveryScheduler);
  deps.onResultCollector?.(createResultCollector({
    store, destinations: deliveryDestinations, now: appNow, providerFor: (destination) => deliveryProviderFor(destination),
  }));

  router.add('POST', '/api/v1/deliveries/dispatch-due', async (req, res) => {
    const user = await requireDeliveryActor(req, res);
    if (!user) return;
    const body = ((await readJson(req, JSON_BODY_CONTROL_BYTES)) ?? {}) as { limit?: unknown };
    let limit = 25;
    if (body && typeof body === 'object' && body.limit !== undefined) {
      const n = Number(body.limit);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        return sendError(res, 400, 'INVALID_INPUT', 'limit must be an integer from 1 to 100');
      }
      limit = n;
    }
    const summary = await dispatchDueDeliveries({ store, runDelivery, settleStalled, now: appNow, limit });
    sendJson(res, 200, {
      checked: summary.checked,
      delivered: summary.delivered,
      failed: summary.failed,
      unresolved: summary.unresolved,
      // The run is instance wide; only the caller's own deliveries are described.
      deliveries: summary.deliveries.filter((d) => d.principal === `user:${user.id}`).map((d) => deliveryWire(d)),
    }, { 'cache-control': 'private, no-store' });
  });
  return { settleDeliveryApproval, brandPages, brandEdits, checkWorkOutput, runDelivery };
}
