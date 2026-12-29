import { registerEventRoutes } from '../events/routes.ts';
import { createEventSender, type EventSender } from '../events/sender.ts';
import { createMemberSessions, registerMemberSessionRoutes } from '../iam/member-sessions.ts';
import { localSessionKey } from '../iam/local-logout.ts';
import { createProviderFetch, type ProviderResolver } from '../catalog/providers/egress.ts';
import { credentialActive } from '../iam/credential-expiry.ts';
import { withRenderDeadline } from '../render/deadline.ts';
import { type WorkerConfig } from '../render/worker-client.ts';
import { createLeaseBroker } from '../render/worker-leases.ts';
import { registerLeaseRoutes } from '../render/lease-routes.ts';
import { type WorkspacePresenceRegistry } from '../agents/presence-bridge.ts';
import { type AgentEventsHub } from '../agents/events-hub.ts';
import { resolveSharingPolicy } from '../policy/sharing.ts';
/**
 * The lolly-work HTTP app. This file builds the shared services (store, brand,
 * audit, sign-in, catalog) and hands each group of routes what it uses. The routes
 * are in api/routes/, one file to a subject, and they register in the order they
 * are called here. Plain (req, res) handler (see router.ts), so it runs under
 * node:http, a container, or a Vercel function unchanged.
 *
 * A name a route file needs before this file has declared it is passed as a getter,
 * and the route file reads it as `wiring.name` when a request comes in.
 */
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { linkKeys, passwordIdpOf, sessionKeys, type InstanceConfig, type Secrets } from '../config/instance.ts';
import type { ApiTokenRecord, InvitationRecord, Store, UserRecord } from '../store/types.ts';
import type { RoomSnapshot } from '../collab/rooms.ts';
import type { NearbyRegistry } from '../collab/nearby.ts';
import { createRouter, deliveryClassOf, guardDelivery, sendError, sendJson, servesPublicOnly, setDeliveryClass } from './router.ts';
import { sendBytes, sendFile } from './file-delivery.ts';
import { cachePolicy, publicStaticDeliveryClass } from '@lolly-tools/core/delivery-v1';
import { shellDirectories } from '../lib/shell-release.ts';
import { createConsoleDelivery, sendLandingPage } from './console-delivery.ts';
import { mintToken } from '../iam/tokens.ts';
import { mintSessionCookie, readMemberSession, readPrincipal, sessionRenewal, type Principal } from '../iam/sessions.ts';
import { displayName, resolveMember } from '../iam/member.ts';
import { createDeviceAuth } from '../iam/device-auth.ts';
import { signInErrorHtml } from '../iam/activate-page.ts';
import { readBlobBody } from '../blobs/types.ts';
import { createNotifier } from '../notify/notify.ts';
import { createPeopleNotifier } from '../notify/people.ts';
import { invitePageUrl, mintInviteToken } from '../access/invite-token.ts';
import type { RequestDeps } from '../access/types.ts';
import { SERVICE_TOKEN_PREFIX, hashServiceSecret, serviceAccountFor } from '../iam/service-tokens.ts';
import { tokenScopeGuard } from '../iam/token-scopes.ts';
import { TokenLimitRefusal, createTokenLimits } from '../iam/token-limits.ts';
import { bearerFromHeader } from '../scim/tokens.ts';
import { isProgrammeScoped, namesProgrammeGroup, partnerGroupsOf } from '../programmes/types.ts';
import { createViewAs, VIEW_AS_HEADER, ViewAsEndedError } from '../programmes/view-as.ts';
import { withRequestView } from '../rbac/view-context.ts';
import { effectivePartner, heldBy, placementGroups, tokenHeld } from '../programmes/hold.ts';
import { entryInFolders, foldersFor } from '../programmes/folders.ts';
import { decidePartnerRightsDefault, partnerRightsState, type PartnerRightsState } from '../catalog/rights-mode.ts';
import { type TxtLookup } from '../programmes/domains.ts';
import { resolveTxt as dnsResolveTxt } from 'node:dns/promises';
import { evaluate, roleFromGroups, type Role, ROLES } from '../rbac/evaluate.ts';
import { configureSharingLimits } from '../rbac/project-access.ts';
import { agentActor, agentAttribution } from '../agents/attribution.ts';
import { createProjectRequests } from '../agents/project-requests.ts';
import type { AgentRoomBridge } from '../agents/types.ts';
import type { VersionRoomBridge } from '../versions/restore.ts';
import { mintRenderRead, renderFileScope, renderReader } from '../render/read-ticket.ts';
import { projectFilesEnabled } from '../projects/files.ts';
import { type OrganisationPackSource } from '../branded-services/types.ts';
import { approvedExportReview } from '../approvals/export-review-match.ts';
import { type SessionVersionContributor } from '../store/types.ts';
import { type AssetIndexEntry } from '../catalog/lifecycle.ts';
import { callerSeesProvider, createFederation } from '../catalog/federation.ts';
import { createServedIndex } from '../catalog/served-index.ts';
import { createCatalogDelivery } from '../catalog/delivery.ts';
import { createExtCache } from '../catalog/ext-cache.ts';
import { instanceAssetsFingerprint } from '../catalog/instance-assets.ts';
import { MAX_DATA_SUBMISSION_BYTES } from '../catalog/submit-data.ts';
import { collectionVisible, type CollectionRecord } from '../catalog/collections.ts';
import { createBrandService, BrandError, type BrandSnapshot } from '../brand/service.ts';
import { EdgePurgeOutbox } from '../edge/outbox.ts';
import { registerEdgeRoutes } from '../edge/routes.ts';
import { createBrandRuleService } from '../brand/rule-service.ts';
import { managedRuleContext, sourceRules, hash as brandPolicyHash } from '../brand/rules.ts';
import { registerBrandRoutes } from '../brand/routes.ts';
import { createBrandChrome } from '../brand/chrome.ts';
import { createMemoryBlobStore } from '../blobs/memory.ts';
import type { BlobStore } from '../blobs/types.ts';
import { destinationVersion } from '../delivery/destinations.ts';
import { createDeliveryReviews } from '../delivery/review.ts';
import { deliveryWire } from '../delivery/wire.ts';
import type { ResultCollector } from '../delivery/results.ts';
import { type ProviderRecord } from '../catalog/providers/types.ts';
import { renderCapabilities } from '../render/capabilities.ts';
import { productionMode } from '../setup/checks.ts';
import { inspectPack } from '../setup/pack.ts';
import { type UpdateChecker } from '../updates/checker.ts';
import { type OperatorConfidenceOptions } from '../setup/operator-confidence.ts';
import { createOfrepResolver } from '../policy/ofrep.ts';
import { linkResourceSelectors } from '../links/sign.ts';
import { renderTool as renderToolUnscoped } from '../render/pipeline.ts';
import { type RenderAssetGate } from '../render/host.ts';
import { templateRetired, templateValues, type RenderTemplate } from '../catalog/templates.ts';
import {
  createRulesToolBuilder, loadDesignRenderer, readRulesToolData, MAX_RULES_FILE_BYTES, RULES_TOOL_TYPE,
  type BuiltRulesTool, type DesignRenderer,
} from '../catalog/rules-tools.ts';
import { ToolLoadRefusal, withoutServerPaths } from '../render/tool-load.ts';
import { AutomationQueue, jobWire, type AutomationJob } from '../automation/jobs.ts';
import { RenderRunner } from '../renders/runner.ts';
import { createApprovalRecorder, type ApprovalRecorder } from '../approvals/approval-recorder.ts';
import { prepareRenderApi } from '../render-api/routes.ts';
import { renderOutputTokens } from '../renders/output-token.ts';
import { callbackUrlAllowed } from '../automation/callback-policy.ts';
import { RenderResourceError } from '../renders/types.ts';
import { type DeliveryScheduler } from '../delivery/scheduler.ts';
import { type CampaignService } from '../campaigns/routes.ts';
import { resolveC2paSigner } from '../render/c2pa-signer.ts';
import { createCatalogSigning, type InstanceTool } from '../catalog/signing.ts';
import { ScryptBusyError, randomId, sha256Hex } from '../lib/crypto.ts';
import { demoLandingHtml, isPublicWorkDemo, publicDemoFiles, WORK_OVERVIEW } from '../lib/demo-landing.ts';
import { parseClientHeader } from '../fleet/client-header.ts';
import { verifyChain, type AuditEventBody } from '../audit/chain.ts';
import { requestId } from '../observability/log.ts';
import { NOOP_OTEL, type Otel, type RequestSpan } from '../observability/otel.ts';
import { registerPasskeyRoutes, passkeysEnabled } from '../iam/passkeys/routes.ts';
import { csrfVerdict } from '../iam/csrf.ts';
import { countResponseBytes, createMetrics, statusClass, type Metrics } from '../observability/metrics.ts';
import { createRateLimiter, clientIp, rateLimitSurface } from '../observability/rate-limit.ts';
import { shellSecurityHeaders } from './shell-headers.ts';
import { shellDocsPath } from './shell-docs.ts';
import { packageVersion, type ProviderReach, sendCollabActive, contentType } from './app-support.ts';
import { registerCompanyValueRoutes } from './routes/company-values.ts';
import { setUpDeliveryAndEdge } from './routes/delivery-edge.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerAdmissionRoutes } from './routes/admission.ts';
import { registerInstanceManifestRoutes } from './routes/instance-manifest.ts';
import { registerPasswordFormRoutes } from './routes/password-forms.ts';
import { registerLinkedSignInRoutes } from './routes/linked-sign-ins.ts';
import { registerPasswordSignInRoutes } from './routes/password-sign-in.ts';
import { registerInviteAndDeviceSignInRoutes } from './routes/invite-and-device-sign-in.ts';
import { registerOrgConfigRoutes } from './routes/org-config.ts';
import { registerLinkRoutes } from './routes/links.ts';
import { registerGuestLinkRoutes } from './routes/guest-links.ts';
import { registerDeliveryRoutes } from './routes/deliveries.ts';
import { registerServiceTokenRoutes } from './routes/service-tokens.ts';
import { registerInstancePackRoutes } from './routes/instance-packs.ts';
import { registerPeopleAdminRoutes } from './routes/people-admin.ts';
import { registerInvitationRoutes } from './routes/invitations.ts';
import { registerJoinLinks } from '../access/join-links.ts';
import { joinSignIn, sendLinkBusyPage, startedFromInviteLink } from '../access/join-entry.ts';
import { registerProgrammeAccessRoutes } from './routes/programme-access.ts';
import { registerApprovalRoutes } from './routes/approvals.ts';
import { registerToolFileRoutes } from './routes/tool-files.ts';
import { registerCatalogServingRoutes } from './routes/catalog-serving.ts';
import { registerAssetLinkRoutes } from './routes/asset-links.ts';
import { registerAssetBrowseRoutes } from './routes/asset-browse.ts';
import { registerTagRuleRoutes } from './routes/tag-rules.ts';
import { registerCollectionRoutes } from './routes/collections.ts';
import { registerCatalogSubmitRoutes } from './routes/catalog-submit.ts';
import { registerGovernanceRoutes } from './routes/governance.ts';
import { registerCatalogProviderRoutes } from './routes/catalog-providers.ts';
import { registerProjectRoutes } from './routes/projects.ts';
import { registerProjectPeopleRoutes } from './routes/project-people.ts';
import { registerCollabRoutes } from './routes/collab.ts';
import { registerRenderDocumentRoutes } from './routes/render-document.ts';
import { registerRenderJobRoutes } from './routes/render-jobs.ts';
import { registerScimRoutes } from './routes/scim.ts';

export interface AppDeps {
  agentRooms?: AgentRoomBridge;
  /** Live comment events (plan 76 M4): main.ts wires `(id, f) => collab.notifyComment(id, f)`
   *  so peers in the session's room fetch only the changed thread. A plain function,
   *  like `agentRooms`, so this module never imports the gateway; undefined on Vercel,
   *  where GET comments then reports `features.events: false`. */
  roomEvents?: (sessionId: string, frame: { t: 'comment'; threadId: string; revision: number }) => void;
  /** Version restores through the live room (plan 76 M4): main.ts wires the
   *  gateway's `collab.versions`, the `agentRooms` pattern, so this module never
   *  imports the gateway. Undefined on Vercel, where a restore is a
   *  compare-and-swap of the session row instead (versions/restore.ts). */
  versionRooms?: VersionRoomBridge;
  config: InstanceConfig;
  store: Store;
  secrets: Secrets;
  fetchImpl?: typeof fetch;
  /** DNS TXT lookups for partner domain proof (tests pass a stub). */
  resolveTxt?: TxtLookup;
  providerResolver?: ProviderResolver;
  /** Injectable metrics registry (tests pass a fresh one to assert counter deltas). */
  metrics?: Metrics;
  /** OpenTelemetry export (observability/otel.ts). main.ts builds it from the
   *  OTEL_* variables; unset, as on Vercel and in most tests, nothing is exported. */
  otel?: Otel;
  /** Live collab-room snapshot for the admin console's Rooms panel
   *  (`GET /api/v1/collab/rooms`, OSS plans/100 §7, lolly-work plans/14 §6).
   *  A plain function, not a `CollabGateway` import - this module is also
   *  bundled into a Vercel function, and `collab/gateway.ts` pulls in `ws`
   *  (see its own header on why that import stays out of this graph). main.ts
   *  builds the collab gateway BEFORE this app so it can inject
   *  `() => collab.snapshot()`; the Vercel path never wires the gateway at
   *  all, so this stays undefined there and the route just answers `[]`. */
  listCollabRooms?: () => RoomSnapshot[];
  projectPresence?: (projectId: string) => import('../collab/rooms.ts').SessionPresenceSnapshot[];
  /** Instance-mediated "nearby" registry (plans/26 §8). Like `listCollabRooms`,
   *  this is injected only by the long-lived server (main.ts) and left undefined on
   *  Vercel, where an in-memory presence registry cannot work across function
   *  instances - the routes answer 501 there rather than a misleading partial list. */
  nearby?: NearbyRegistry;
  /** False when this process runs no collab gateway (the Vercel function): the
   *  org-config collab bits then say no, so the shell offers no room that cannot
   *  connect. main.ts runs the gateway and leaves this unset. */
  liveCollab?: boolean;
  /** Native clients exchange their HTTP session for one room-scoped socket ticket. */
  collabSocketTicket?: (cookie: string, sessionId: string) => string | null;
  workspacePresence?: WorkspacePresenceRegistry;
  agentEventsHub?: AgentEventsHub;
  /** Byte storage for instance-owned catalog assets (plans/26 §2, plans/27 §5).
   *  main.ts builds the configured driver (pg default / s3); tests and the
   *  Vercel path fall back to an in-memory store. */
  blobs?: BlobStore;
  /** Test/deployment injection for config-managed destination credentials.
   *  Production defaults to each destination's credentialRef environment var. */
  destinationSecrets?: ReadonlyMap<string, string>;
  /** Test/deployment injection for live data source credentials. */
  dataSourceSecrets?: ReadonlyMap<string, string>;
  /** Explicit host ownership: main.ts starts/stops this scheduler; function hosts cron dispatch-due. */
  onDeliveryScheduler?: (scheduler: DeliveryScheduler) => void;
  /** Reads public totals back for published posts. main.ts runs the sweep. */
  onResultCollector?: (collector: ResultCollector) => void;
  /** Sends event subscriptions their events. main.ts runs it. */
  onEventSender?: (sender: EventSender) => void;
  /** Optional clock override for deterministic scheduling and webhook tests. */
  now?: () => Date;
  /** Explicit host ownership: main.ts starts/stops this runner; function hosts
   * omit the callback and cannot accept work they cannot reliably execute. */
  onRenderRunner?: (runner: RenderRunner) => void;
  /** Writes an approval into an approved file's credentials. Default: the pinned engine and the instance's signing identity. */
  approvalRecorder?: ApprovalRecorder;
  /** How often the durable render and automation runners look for queued work
   *  (main.ts reads LW_BACKGROUND_POLL_MS). Unset keeps their 1 s default; 0
   *  sets no timer, so work is picked up at boot, on submission and after each
   *  finished item only. A long-lived host on a database that scales to zero
   *  needs that: a query every second keeps the database awake all month.
   *  A pending job callback still sets a single timer for its next attempt, so
   *  the database may be woken for up to about 45 minutes after a job with a
   *  callback settles. */
  backgroundPollMs?: number;
  /** How many durable renders this process drives at once (main.ts reads
   *  LW_RENDER_CONCURRENCY). Unset keeps the runner's default of 2. */
  renderConcurrency?: number;
  /** Test injection for edge provider credentials by provider id. Production
   *  reads each provider's credentialRef variable, or its sealed stored row. */
  edgeSecrets?: ReadonlyMap<string, string>;
  /** Test injection for edge provider API calls. */
  edgeFetch?: typeof fetch;
  /** Long-lived hosts start the edge purge outbox; function hosts leave purges queued. */
  onEdgeOutbox?: (outbox: EdgePurgeOutbox) => void;
  /** The release check (updates/checker.ts). main.ts starts its daily schedule;
   *  without it, as on Vercel and in tests, the feed is read only on demand. */
  onUpdateChecker?: (checker: UpdateChecker) => void;
  /** The environment the release notice settings read (LW_UPDATES_*, LW_INSTALL_ROUTE,
   *  LW_RELEASE_*, LW_CHART_VERSION). Defaults to process.env. */
  updatesEnv?: NodeJS.ProcessEnv;
  /** The Lolly Work version this server runs. Defaults to package.json's. */
  workVersion?: string;
  /** Optional probes and storage/recovery metadata overrides for Plan 90 operator confidence routes. */
  operatorConfidence?: OperatorConfidenceOptions;
  /** Optional synthetic or opt-in organisation packs for Plan 91 branded services (ignored unless config.brandedServices.enabled). */
  brandedServicesInitialPacks?: OrganisationPackSource[];
}

type App = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
type DescribeRoutes = ReturnType<typeof createRouter>['descriptions'];
const appRoutes = new WeakMap<App, DescribeRoutes>();
/** The method, pattern and delivery class of every route an app registered.
 *  For the route conformance test; serving never reads it. */
export function appRouteDescriptions(app: App): ReturnType<DescribeRoutes> {
  const describe = appRoutes.get(app);
  if (!describe) throw new TypeError('not an app built by buildApp');
  return describe();
}

/** The licence gate's mode is read again after a failure, backing off to this. */
const PARTNER_RIGHTS_RETRY_MS = 250;
const PARTNER_RIGHTS_RETRY_MAX_MS = 15_000;
/** How long a request waits for the mode before answering 503 STARTING. */
const PARTNER_RIGHTS_WAIT_MS = 5_000;
export function buildApp(deps: AppDeps): App {
  const { config: deploymentConfig, store, secrets, listCollabRooms, nearby } = deps;
  const resolveTxt: TxtLookup = deps.resolveTxt ?? dnsResolveTxt;
  store.configureRoleGroups(deploymentConfig.idp.roleGroups);
  configureSharingLimits(resolveSharingPolicy(deploymentConfig.policy.sharing));
  const blobs = deps.blobs ?? createMemoryBlobStore();
  const otel = deps.otel ?? NOOP_OTEL;
  // Assigned once the edge outbox exists, further down.
  let onBrandCommitted: (prior: BrandSnapshot) => void = () => {};
  // Assigned once the routes that say so exist, further down.
  let onBrandEditState: (snap: BrandSnapshot) => void = () => {};
  const brand = createBrandService(deploymentConfig, store, blobs, {
    onCommitted: (prior) => onBrandCommitted(prior),
    onEditState: (snap) => onBrandEditState(snap),
    packSigner: async () => {
      if (!catalogSigning) return null;
      const { keyId } = await catalogSigning.ready;
      return { keyId, alg: 'ECDSA-P256-SHA256', signBytes: catalogSigning.signBytes, verifyBytes: catalogSigning.verifyBytes };
    },
    ...(productionMode(deploymentConfig) ? { inspectSource: async (source: string) => {
      const report = await inspectPack(deploymentConfig.instance.pack, { source,
        workerConfigured: !!deploymentConfig.render.worker.url && !!secrets.renderWorker,
        requireServerRendering: deploymentConfig.deployment.requireServerRendering,
        catalogPublicKey: deploymentConfig.instance.catalogPublicKey,
        catalogSigningKey: secrets.catalogSigningKey });
      return report.compatible ? [] : ['The replacement pack is incompatible with this deployment. Run inspect:pack for tool diagnostics.'];
    } } : {}),
  });
  const brandRules = createBrandRuleService(brand, store, deploymentConfig.dev.enabled);
  const config = { ...deploymentConfig, instance: { ...deploymentConfig.instance, get pack() { return brand.root(); } } };
  // What a programme-scoped caller's server render or compile may draw
  // (plans/82 M4 and M6): exactly the files their own feed holds, in either
  // mode. In report mode that feed is scoped to their programmes; with the
  // licence gate on it is gated by licence too. Staff draw as before.
  const licenceAssetGate = async (groups: string[], role?: string): Promise<{ allows(id: string): boolean; catalogIds: ReadonlySet<string>; revision: string } | null> => {
    if (!isProgrammeScoped(groups, role)) return null;
    await providersReady;
    const served = await servedIndex.forCaller({ groups });
    const allowed = new Set((served.index.assets ?? []).map((entry) => entry.id));
    const catalogIds = new Set((await catalogEntriesForRights()).map((entry) => entry.id));
    return { allows: (id) => allowed.has(id), catalogIds, revision: `${(await partnerRightsReady).mode}:${served.version}` };
  };
  /** The same gate for one automation request: it notes each file it held back. */
  const automationAssetGate = async (caller: { user: { groups: string[]; role?: string } | null; groups: string[] }): Promise<{ assetGate?: RenderAssetGate }> => {
    const gate = await licenceAssetGate(caller.groups, caller.user?.role);
    return gate ? { assetGate: { allows: (id) => gate.allows(id), held: new Set<string>(), catalogIds: gate.catalogIds } } : {};
  };
  // `submitter`: the person the render is for. The worker may then read the
  // project files its inputs name, while that person can see them (plan 76 M4j).
  const renderTool = (...args: [...Parameters<typeof renderToolUnscoped>, submitter?: UserRecord | null]) => {
    const run = async (signal: AbortSignal, deadlineAt: number) => {
      await catalogPreparation;
      signal.throwIfAborted();
      const snap = brand.current()!;
      const policyHash = brandPolicyHash([...args[1].overlays]);
      const managedRules = await managedRuleContext(snap, args[1].toolId, args[1].format === 'jpeg' ? 'jpg' : args[1].format);
      const files = args[2] && args[0].worker && projectFilesEnabled(config, store) ? await renderFileScope({ store, projectAccessOf }, args[1].query, args[2]) : undefined;
      const scopedGroups = scopedCaller(args[1].principal) ? args[1].principal!.groups
        : args[1].assetScope && isProgrammeScoped(args[1].assetScope.groups, args[1].assetScope.role) ? args[1].assetScope.groups : undefined;
      const out = await renderToolUnscoped({ templateFor: id => publishedTemplateFor(args[1].principal?.groups ?? [], id),
        companyFor: companyForRender, partnerFor: partnerForRender,
        assetGate: licenceAssetGate,
        // The design system that drew the render, named as the brand card names it.
        designSystem: async () => {
          const tokens = (await brandChrome.public().catch(() => null))?.tokens ?? null;
          const card = await brandChrome.card(null, null).catch(() => null);
          return { id: snap.source.name, label: card?.label || snap.source.label, tokens };
        },
        templatesRequired: toolId => templatesRequiredFor(args[1].principal?.groups ?? [], args[1].principal?.role, toolId),
        toolFiles: async id => (await instanceToolsFor(args[1].principal?.groups ?? [])).get(id)?.files ?? null,
        ...args[0],
        // A partner's render, or a link a partner made (its asset scope is the maker's
        // programme scope), names only sources that partner's feed carries.
        ...(scopedGroups ? {
          resolveProvenance: (refs: string[]) => resolveProvenance(refs, scopedGroups),
          // Scoped provenance must never share cached bytes with a staff render.
          instanceCatalogVersion: async () => `programme:${(await servedIndex.forCaller({ groups: scopedGroups })).version}`,
        } : {}),
        approvedExportReview: key => approvedExportReview(store, key), brandRevision: snap.revision, managedRules, workerFiles: files,
        workerReadToken: mintRenderRead(args[1].assetScope?.groups ?? args[1].principal?.groups ?? [], snap.revision, secrets.link, files) }, { ...args[1], signal, deadlineAt });
      if ((await brand.snapshot()).revision !== snap.revision || brandPolicyHash([...await store.listOverlays()]) !== policyHash) throw new BrandError('Brand or organisation policy changed during rendering. Retry with the current revision.', 409, 'BRAND_REVISION_CHANGED');
      if (managedRules) await sourceRules(snap);
      return out;
    };
    const bounded = () => withRenderDeadline(run, config.render.worker.timeoutMs, args[1].signal);
    // A render is traced under the request that asked for it, or as its own
    // trace when the durable runner picks it up. The tool id and format are the
    // caller's words until the render has checked them, so a value that breaks
    // the naming rules for tool ids and format names is left out.
    const format = args[1].format.toLowerCase() === 'jpeg' ? 'jpg' : args[1].format.toLowerCase();
    const traced = () => otel.span('render', {
      ...(/^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/.test(args[1].toolId) ? { 'lw.render.tool_id': args[1].toolId } : {}),
      ...(/^[a-z0-9]{2,8}$/.test(format) ? { 'lw.render.format': format } : {}),
      'lw.render.worker': !!args[0].worker,
    }, bounded, { root: true });
    return brand.current() ? traced() : brand.run(traced);
  };
  const fetchImpl = deps.fetchImpl ?? fetch;
  const providerFetch = createProviderFetch(config.network.providers, deps.fetchImpl, deps.providerResolver);
  const secure = config.instance.baseUrl.startsWith('https:');
  const sessionTtlSec = config.policy.sessionTtlHours * 3600;
  // Sliding renewal's cap (plans/75 RENEW); absent equals the TTL, which leaves renewal off.
  const sessionMaxSec = (config.policy.sessionMaxHours ?? config.policy.sessionTtlHours) * 3600;
  const router = createRouter();
  const agentRequests = createProjectRequests(router);
  const metrics = deps.metrics ?? createMetrics();
  // The organisation's flag service (featureFlags.ofrep), when one is set.
  // Its cache lives as long as this app, so every poll shares it.
  const flagService = config.featureFlags?.ofrep ? createOfrepResolver({
    config: config.featureFlags.ofrep,
    ...(secrets.ofrepToken ? { token: secrets.ofrepToken } : {}),
    fetchImpl,
    metrics: { request: (flag) => metrics.ofrepRequest(flag), error: (flag, reason) => metrics.ofrepError(flag, reason) },
  }) : null;
  const limiter = createRateLimiter(config.rateLimit);
  // A result token lets a receiver without the caller's session read one
  // job's result. It belongs in the x-lw-job-token header; the `?token=` URL
  // is kept for one more release (plan 80 E0b), then the URL loses its query.
  const automationResultToken = (job: AutomationJob): string =>
    mintToken('lw/job', { jobId: job.id, principal: job.principal }, secrets.link, 24 * 3600);
  const automationResultUrl = (job: AutomationJob, token = automationResultToken(job)): string =>
    `${config.instance.baseUrl}/api/v1/jobs/${job.id}/result?token=${encodeURIComponent(token)}`;
  const automationWire = (job: AutomationJob): Record<string, unknown> => {
    const token = automationResultToken(job);
    return jobWire(job, automationResultUrl(job, token), job.state === 'done' ? token : undefined);
  };
  const renderTokens = renderOutputTokens(secrets.link, linkKeys(secrets));
  const renderApi = prepareRenderApi(config.renderApi, secrets, store, config.instance.baseUrl);
  const automationJobs = new AutomationQueue({
    store,
    blobs,
    fetchImpl,
    callbackSecret: secrets.webhook,
    // Callback egress is an instance decision, never an arbitrary request-time URL.
    callbackAllowed: (url) => callbackUrlAllowed(config, url),
    resultUrl: automationResultUrl,
    resultToken: automationResultToken,
    renderCallbacks: { baseUrl: config.instance.baseUrl, renderToken: renderTokens.mint, renderBody: renderApi.callbackBody },
    ...(deps.backgroundPollMs !== undefined ? { pollMs: deps.backgroundPollMs } : {}),
  });
  // The Chromium render worker is active only when both the URL and the shared
  // HMAC key are present; otherwise hooked tools keep 501-ing (unchanged).
  const renderWorker: WorkerConfig | undefined = config.render.worker.url && secrets.renderWorker
    ? { url: config.render.worker.url, secret: secrets.renderWorker, timeoutMs: config.render.worker.timeoutMs, connectRetryMs: config.render.worker.connectRetryMs, requireHttps: productionMode(config) }
    : undefined;
  // Pull dispatch (render.worker.dispatch "pull", plan 324 M3): render and
  // raster jobs wait in this process until a worker leases one over
  // /api/internal/render/lease. Off by default, when push is unchanged and
  // none of the lease routes exist.
  const leaseBroker = renderWorker && config.render.worker.dispatch === 'pull'
    ? createLeaseBroker({ secret: renderWorker.secret, leaseMs: config.render.worker.pull.leaseMs,
      queueTimeoutMs: config.render.worker.pull.queueTimeoutMs, onEvent: (pool, event) => metrics.renderLease(pool, event) })
    : undefined;
  if (renderWorker && leaseBroker) {
    renderWorker.dispatch = leaseBroker.dispatch;
    registerLeaseRoutes(router, { broker: leaseBroker, secret: renderWorker.secret });
  }
  // Advertised to shells via org_config (plans/23 §3.A) - computed HERE, beside
  // the worker resolution, so the advertisement can only ever reflect the same
  // condition that activates the worker.
  const renderCaps = renderCapabilities(!!renderWorker);
  // Resolve the C2PA signer once, lazily (import + key import is async); a
  // misconfiguration surfaces on the first render as a clear error.
  let c2paSignerCache: Awaited<ReturnType<typeof resolveC2paSigner>> | undefined;
  const getC2paSigner = async () => {
    if (c2paSignerCache === undefined) c2paSignerCache = await resolveC2paSigner(config, secrets);
    return c2paSignerCache;
  };
  const approvalRecorder = deps.approvalRecorder ?? createApprovalRecorder({ signer: async () => await getC2paSigner() ?? null });
  // Per-caller catalog signing (catalog/signing.ts): only with LW_CATALOG_SIGNING_KEY.
  // The key is imported now so a malformed one is reported once at boot, by
  // variable name only; the signature route then answers 503 instead of
  // serving an envelope a key-pinned shell would reject.
  const catalogSigning = secrets.catalogSigningKey ? createCatalogSigning(secrets.catalogSigningKey) : null;
  catalogSigning?.ready.then(
    ({ keyId }) => console.log(`[lolly-work] catalog signing on (keyId ${keyId})`),
    (err: Error) => console.error(`[lolly-work] catalog signing unavailable: ${err.message}`),
  );
  // Memoize the audit-chain gauge so /metrics never runs verifyChain more than
  // ~once/10s regardless of scrape frequency.
  let auditGauge: { at: number; verdict: ReturnType<typeof verifyChain> } | null = null;
  // One full-chain verification at most every 10 s, shared by /metrics, the
  // audit page and the head: a paged audit read never re-walks the whole log.
  const auditVerdict = async (): Promise<ReturnType<typeof verifyChain>> => {
    const now = Date.now();
    if (auditGauge && now - auditGauge.at < 10_000) return auditGauge.verdict;
    const verdict = verifyChain(await store.listAudit(), await store.getAuditAnchor(), auditMacKey);
    auditGauge = { at: now, verdict };
    return verdict;
  };
  const auditIntact = async (): Promise<boolean> => (await auditVerdict()).ok;

  // Dual-key rotation (plans/35 wave 4): every VERIFY path takes the key
  // list (current, then previous); every mint keeps the plain current secret.
  const sessionVerify = sessionKeys(secrets);
  const linkVerify = linkKeys(secrets);

  const principalOf = async (req: IncomingMessage): Promise<Principal | null> => {
    const principal = readPrincipal(req.headers.cookie, sessionVerify);
    const key = principal && localSessionKey(principal);
    if (key && await store.localSessionRevoked(key)) return null;
    if (principal?.kind !== 'guest') return principal;
    const link = await store.getLink(principal.guest.linkId);
    if (!config.policy.guestLinks.enabled || !link || link.kind !== 'guest-edit' || link.revokedAt || !Number.isFinite(link.exp)
      || link.exp * 1000 <= Date.now() || link.target.toolId !== principal.guest.toolId || (link.target.sessionId ?? '') !== (principal.guest.sessionRef ?? '')) return null;
    const inviter = await effectivePartner(store, await store.getUser(link.createdBy));
    if (!inviter || inviter.disabledAt || !evaluate({ userId: inviter.id, groups: inviter.groups, role: inviter.role as Role },
      'link.create-guest', linkResourceSelectors(link.target), await store.listGrants())) return null;
    return principal;
  };

  // Shared with the collab ws gateway (server/src/iam/member.ts), which must
  // authenticate an `upgrade` request with byte-identical semantics - including
  // the disabled-account and pre-epoch-token refusals.
  const memberSessions = createMemberSessions({ store, verify: sessionVerify, ttlSec: sessionTtlSec });
  const memberOf = async (req: IncomingMessage): Promise<UserRecord | null> => {
    // A view-as read answers as the partner it names (programmes/view-as.ts).
    const viewed = await viewAs.member(req); if (viewed) return viewed;
    const delegated = agentRequests.principal(req);
    if (!delegated) {
      const member = await resolveMember(store, req.headers.cookie, sessionVerify);
      if (member) void memberSessions.seen(req, member);
      return member;
    }
    const user = await effectivePartner(store, await store.getUser(delegated.userId));
    return user && !user.disabledAt ? user : null;
  };

  /** An audit event as `audit` appends it; `commitSessionRevision` writes one with its commit. */
  const auditBody = (actor: string, action: string, subject: string, payload?: Record<string, unknown>): AuditEventBody => {
    const agent = agentRequests.attribution();
    const delegated = agent && actor === `user:${agent.createdBy}`;
    return { at: new Date().toISOString(), actor: delegated ? agentActor(agent) : actor, action, subject,
      ...(payload || delegated ? { payload: { ...payload, ...(delegated ? agentAttribution(agent) : {}) } } : {}) };
  };
  const audit = (actor: string, action: string, subject: string, payload?: Record<string, unknown>) =>
    store.appendAudit(auditBody(actor, action, subject, payload));
  // View as a partner (plans/82 M6): one tab, the admin's session required, and
  // while viewing, changes are not saved to the partner's account.
  const viewEndKey = (viewId: string): string => sha256Hex(JSON.stringify(['view-as', 'ended', viewId]));
  const viewAs = createViewAs({
    sessionMember: (req) => resolveMember(store, req.headers.cookie, sessionVerify),
    delegated: (req) => !!agentRequests.principal(req),
    sessionKey: (req) => { const p = readPrincipal(req.headers.cookie, sessionVerify); return p?.kind === 'member' ? localSessionKey(p) : null; },
    // An ended view is kept with the sign-out records (31 days, past any token's hour).
    viewEnded: (viewId) => store.localSessionRevoked(viewEndKey(viewId)),
    endView: async (viewId) => { const key = viewEndKey(viewId); await store.recordOidcLogout({ replayKey: key, targetKey: key, iat: Math.floor(Date.now() / 1000) }); },
    mayManage: async (user, programmeId) => evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'programme.manage', [`programme:${programmeId}`, '*'], await store.listGrants()),
    held: async (programmeId, companyId) => heldBy(await store.activeHolds(), placementGroups({ programmeId, companyId })),
    programme: (id) => store.getProgramme(id),
    company: async (id) => (await store.listCompanies()).find((c) => c.id === id) ?? null,
    roleOf: (groups) => roleFromGroups(groups, config.idp.roleGroups),
    secret: secrets.session, verifySecrets: sessionVerify, audit,
  });

  const revisionActor = (req: IncomingMessage, user: UserRecord): string => {
    const agent = agentRequests.principal(req)?.agent;
    return agent ? agentActor(agent) : user.id;
  };
  /** The one contributor of a save by `revisionActor`'s principal. */
  const saveContributor = (actor: string, user: UserRecord): SessionVersionContributor =>
    actor.startsWith('agent:') ? { id: actor.slice('agent:'.length), kind: 'agent', edits: 1 } : { id: user.id, kind: 'user', edits: 1 };
  registerPasskeyRoutes(router, { store, baseUrl: config.instance.baseUrl, instanceName: config.instance.name, secret: secrets.session, verifySecrets: sessionVerify, sessionTtlSec, memberOf, audit });

  // Notification egress (plans/35 wave 1). Refused at boot, not discovered at
  // runtime: a webhook without its signing secret would emit forgeable events,
  // and an authenticated relay without its password can never send.
  if (config.notify.webhook && !secrets.webhook) {
    throw new Error('notify.webhook is configured but LW_WEBHOOK_SECRET is not set');
  }
  if (config.automation.callbacks.allowedOrigins.length && !secrets.webhook) {
    throw new Error('automation.callbacks.allowedOrigins is configured but LW_WEBHOOK_SECRET is not set');
  }
  if (config.notify.smtp?.user && !secrets.smtpPassword) {
    throw new Error('notify.smtp names a user but LW_SMTP_PASSWORD is not set');
  }
  // Device-code sign-in, store-backed (plans/35 wave 5): rows instead of the
  // former in-memory registry, so any replica answers the poll and serverless
  // has the flow too - the 501 path is gone.
  const deviceAuth = createDeviceAuth(store);

  const notifier = createNotifier({
    config, secrets, fetchImpl,
    onResult: (channel, ok) => metrics.notify(channel, ok ? 'sent' : 'failed'),
  });

  // People notices (invitations and access requests, plans/74 invite spec
  // 2.9 and 2.10). Every one goes through `people`: the inbox today, email
  // once it is switched on. `accessDeps` is what the requests core
  // (access/requests.ts) takes. `inviteLink` mints the personal invite link
  // for one entry of an invitation (projectId null for the workspace link)
  // as `shownTo` sees it; it is derived each time, never stored, and verified
  // with `linkVerify`. Naming the reader is what keeps the link from setting
  // a password that person could not issue (access/invite-token.ts).
  const people = createPeopleNotifier({ store, config, notifier });
  const accessDeps: RequestDeps = { store, config, audit, people, now: Date.now };
  const inviteLink = (inv: Pick<InvitationRecord, 'id' | 'linkVersion'>, projectId: string | null, shownTo: Pick<UserRecord, 'id'>): string =>
    invitePageUrl(config.instance.baseUrl, mintInviteToken({ invitationId: inv.id, projectId, version: inv.linkVersion, shownTo: shownTo.id }, secrets.link));

  /**
   * The instance-owned half of the render cache key's `catalogVersion`
   * (plans/31 §6). A pack change is seen through the index file's mtime;
   * instance assets are store rows whose BYTES move under a stable id when a
   * version is published or a rollback points the head at an older one, and a render
   * that consumed one would otherwise keep serving from a cache key that never
   * changed.
   *
   * Memoized because renders are frequent and the fingerprint costs a store
   * scan; invalidated by `bustInstanceCatalog` at every write that can move an
   * instance asset's bytes. The value is CONTENT-derived, so a second plane
   * node that recomputes it gets the same string rather than on a counter
   * of its own.
   */
  let instanceCatalogVersionMemo: string | null = null;
  const instanceCatalogVersion = async (): Promise<string> => {
    if (instanceCatalogVersionMemo === null) {
      instanceCatalogVersionMemo = sha256Hex(instanceAssetsFingerprint(await store.listInstanceAssets())).slice(0, 16);
    }
    return `${instanceCatalogVersionMemo}/${(brand.current() ?? await brand.snapshot()).revision}`;
  };
  const bustInstanceCatalog = (): void => {
    instanceCatalogVersionMemo = null;
  };

  // ── catalog providers: federation + config-managed boot upsert (plans/17) ──
  // Config-managed entries name their credential env var; the value lives in
  // this map (process memory) only. Boot upsert is lazy-awaited by every
  // provider-touching path so buildApp itself stays synchronous.
  const configSecrets = new Map<string, string>();
  for (const p of config.catalogProviders) {
    const v = p.credentialRef ? process.env[p.credentialRef] : undefined;
    if (v) configSecrets.set(p.id, v);
  }
  // Sizing for DAM-scale catalogs (config/instance.ts `catalogServing`).
  const serving = config.catalogServing ?? {
    maxProviderAssets: 100_000, pagedProviderThreshold: 2000, extCache: { maxBytes: 64 * 1024 * 1024, maxItemBytes: 2 * 1024 * 1024 },
  };
  const federation = createFederation({
    store,
    ...(secrets.credential ? { credentialSecret: secrets.credential } : {}),
    configSecrets,
    fetchImpl: providerFetch,
    maxProviderAssets: serving.maxProviderAssets,
  });
  const providersReady: Promise<void> = (async () => {
    const now = new Date().toISOString();
    for (const p of config.catalogProviders) {
      const existing = await store.getProvider(p.id);
      await store.putProvider({
        id: p.id, kind: p.kind, label: p.label, managedBy: 'config',
        enabled: p.enabled ?? false,
        options: p.options ?? {}, mapping: p.mapping ?? {}, exposure: p.exposure ?? {}, sync: p.sync ?? {},
        createdAt: existing?.createdAt ?? now, updatedAt: now,
        state: existing?.state ?? { assetCount: 0 },
      });
    }
  })().catch((err) => {
    console.error('catalog provider config upsert failed:', (err as Error).message);
  });
  // The composed asset feed, memoised per caller visibility (catalog/served-index.ts),
  // and the bounded cache of federated bytes (catalog/ext-cache.ts).
  // The licence gate's mode (plans/82 M4): configuration first, else the
  // default this instance recorded once on its first start of a release that
  // knows the gate. A store that cannot answer leaves the gate reporting only.
  // The licence gate's mode (plans/82 M4) is decided once, before anything
  // can create an account, and never guessed: a failed read or write is tried
  // again, and until the mode is known every request but health and
  // readiness waits, then answers 503 (the handler below). Report mode is
  // never a fallback, so a recorded gate cannot open for the life of a process.
  let partnerRightsKnown: PartnerRightsState | null = null;
  const partnerRightsReady: Promise<PartnerRightsState> = (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        partnerRightsKnown = partnerRightsState(config, await decidePartnerRightsDefault(store));
        return partnerRightsKnown;
      } catch (err) {
        console.warn(`[lolly-work] the licence gate default could not be read or recorded (attempt ${attempt + 1}); trying again: ${(err as Error).message}`);
        // Unreferenced: a retry never keeps a stopping process alive.
        await new Promise((r) => setTimeout(r, Math.min(PARTNER_RIGHTS_RETRY_MAX_MS, PARTNER_RIGHTS_RETRY_MS * 2 ** Math.min(attempt, 6))).unref());
      }
    }
  })();
  const servedIndex = createServedIndex({
    pack: () => config.instance.pack, store, federation, ready: providersReady, pagedThreshold: serving.pagedProviderThreshold,
    roleOf: (groups) => roleFromGroups(groups, config.idp.roleGroups),
    partnerRights: async () => (await partnerRightsReady).mode,
  });
  /**
   * A published template as this group set's own feed serves it (plans/82 M2),
   * for a render that names one: null when the feed does not carry it, which is
   * also what a revoked, expired or not-yet-live template gets. A retired one is
   * still in the feed, so the render can say what replaced it.
   */
  const publishedTemplateFor = async (groups: string[], id: string): Promise<RenderTemplate | null> => {
    const assets = (await servedIndex.forCaller({ groups })).index.assets ?? [];
    const entry = assets.find((asset) => asset.id === id && asset.type === 'template');
    const template = entry ? await templateFromRecord(id, entry, await store.getInstanceAsset(id)) : null;
    // A partner programme member is told a retired template's successor only when
    // their own feed carries it.
    const successor = template?.retired?.replacedBy;
    if (template && successor && isProgrammeScoped(groups, roleFromGroups(groups, config.idp.roleGroups)) && !assets.some((asset) => asset.id === successor)) {
      return { ...template, retired: {} };
    }
    return template;
  };
  /** The successor a served feed entry names, if it names one. */
  const feedReplacement = (entry: unknown): { replacedBy?: string } => {
    const row = entry as { replacedBy?: unknown; meta?: { replacedBy?: unknown } } | undefined;
    const id = typeof row?.replacedBy === 'string' ? row.replacedBy : typeof row?.meta?.replacedBy === 'string' ? row.meta.replacedBy : undefined;
    return id ? { replacedBy: id } : {};
  };
  /** A template's render shape from its record and the index entry that names it. */
  const templateFromRecord = async (id: string, entry: AssetIndexEntry, rec: Awaited<ReturnType<typeof store.getInstanceAsset>>): Promise<RenderTemplate | null> => {
    const blobId = rec?.blobs.json;
    const blob = blobId ? await blobs.get(blobId) : null;
    if (!rec || !blob) return null;
    const values = templateValues(await readBlobBody(blob.body, MAX_DATA_SUBMISSION_BYTES));
    const toolId = (entry.meta as { toolId?: unknown } | undefined)?.toolId;
    if (!values || typeof toolId !== 'string') return null;
    return {
      id, toolId, values, name: typeof entry.name === 'string' ? entry.name : id, version: rec.headVersion ?? 1,
      ...(rec.publication?.editable ? { editable: rec.publication.editable } : {}),
      ...(rec.publication?.fixedTheme ? { fixedTheme: true } : {}),
      ...(templateRetired(rec) ? { retired: rec.publication?.replacedBy ? { replacedBy: rec.publication.replacedBy } : {} } : {}),
      ...(rec.publication?.bindings ? { bindings: rec.publication.bindings } : {}),
      ...(Array.isArray(rec.groups) ? { groups: rec.groups } : {}),
      ...(rec.publication?.intents?.length ? { intents: rec.publication.intents } : {}),
    };
  };

  // Company values: what a programme member may see and set.
  const { companyForRender, partnerForRender, templatesRequiredFor, companyContextFor, companyOverlayFor, partnerBlock, templatesOnlyOf, kitVisible, renderPrincipal } = registerCompanyValueRoutes({
    store, servedIndex, config, blobs, get feedHolds() { return feedHolds; },
    get catalogBytesGate() { return catalogBytesGate; },
  });
  // ── rules tools (plans/82 M2) ───────────────────────────────────────────
  // A published Share with rules file is stored as data and built here, with
  // this workspace's own engine compiler and pack Design renderer, for the
  // people whose feed carries it. Builds are memoised per data and renderer;
  // the set per group key is memoised per served feed version.
  const rulesToolBuild = createRulesToolBuilder();
  const rendererMemo = new Map<string, Promise<DesignRenderer | null>>();
  const designRenderer = (pack: string): Promise<DesignRenderer | null> => {
    let hit = rendererMemo.get(pack);
    if (!hit) { hit = loadDesignRenderer(pack); rendererMemo.set(pack, hit); if (rendererMemo.size > 8) rendererMemo.delete(rendererMemo.keys().next().value as string); }
    return hit;
  };
  const instanceToolMemo = new Map<string, { version: string; tools: Map<string, InstanceTool> }>();
  const EMPTY_TOOLS: Map<string, InstanceTool> = new Map();
  const instanceToolsFor = async (groups: string[]): Promise<Map<string, InstanceTool>> => {
    const key = [...new Set(groups)].sort().join('\u0000');
    const served = await servedIndex.forCaller({ groups });
    const pack = config.instance.pack;
    const entries = (served.index.assets ?? []).filter((asset) => asset.type === RULES_TOOL_TYPE);
    if (!entries.length) return EMPTY_TOOLS;
    const renderer = await designRenderer(pack);
    if (!renderer) return EMPTY_TOOLS;
    const version = `${served.version}\n${pack}\n${renderer.digest}`;
    const hit = instanceToolMemo.get(key);
    if (hit?.version === version) return hit.tools;
    const tools = new Map<string, InstanceTool>();
    for (const entry of entries) {
      const rec = await store.getInstanceAsset(entry.id);
      const blob = rec?.blobs.json ? await blobs.get(rec.blobs.json) : null;
      if (!rec || !blob) continue;
      const bytes = await readBlobBody(blob.body, MAX_RULES_FILE_BYTES * 2);
      const data = readRulesToolData(bytes);
      if (!data) continue;
      let built: BuiltRulesTool;
      try { built = await rulesToolBuild(data, sha256Hex(bytes), renderer); }
      catch (error) { log('warn', 'rules tool did not build', { assetId: rec.id, error: String((error as Error).message ?? error).slice(0, 200) }); continue; }
      // A pack tool keeps its id: one added to the pack later wins over a rules tool.
      if (existsSync(join(pack, 'tools', built.toolId, 'tool.json'))) continue;
      const manifest = built.manifest as { name?: unknown; description?: unknown; version?: unknown; render?: { width?: number; height?: number; formats?: string[] } };
      const meta = (entry.meta ?? {}) as { retired?: unknown };
      const digests: Record<string, string> = {};
      for (const [path, file] of built.files) digests[`${built.toolId}/${path}`] = sha256Hex(file);
      tools.set(built.toolId, {
        id: built.toolId, assetId: rec.id, files: built.files, digests,
        entry: {
          id: built.toolId, name: manifest.name ?? entry.name, ...(manifest.description ? { description: manifest.description } : {}),
          // Published by this workspace, so it reads as the workspace's own, not as a community tool.
          version: manifest.version, status: 'official', category: 'designer', tags: ['template'],
          formats: manifest.render?.formats ?? [], width: manifest.render?.width, height: manifest.render?.height,
          exportable: true, templateId: rec.id,
          // A retired rules tool still opens for a saved copy, but leaves the gallery.
          ...(meta.retired ? { listed: false, retired: true } : {}),
        },
      });
    }
    instanceToolMemo.set(key, { version, tools });
    if (instanceToolMemo.size > 64) instanceToolMemo.delete(instanceToolMemo.keys().next().value as string);
    return tools;
  };
  /** Whether a person may see a collection: its groups admit them, except that
   *  a partner programme member sees only a collection that names one of
   *  their programme groups, never one shared with everyone (plans/82 M1). */
  const callerSeesCollection = (user: { groups: string[]; role?: string }, collection: CollectionRecord): boolean =>
    isProgrammeScoped(user.groups, user.role)
      ? namesProgrammeGroup(collection.groups, new Set(partnerGroupsOf(user.groups)))
      : collectionVisible(collection, user.groups);
  /** Whether a group set sees a provider at all: its exposure groups admit
   *  them, except that a partner programme member sees only a provider whose
   *  groups name one of their programme groups (plans/82 M1). */
  const providerVisibleTo = (rec: ProviderRecord, groups: string[]): boolean =>
    isProgrammeScoped(groups, roleFromGroups(groups, config.idp.roleGroups))
      ? namesProgrammeGroup(rec.exposure.groups, new Set(partnerGroupsOf(groups)))
      : callerSeesProvider(rec, groups);
  /** What of a provider a group set may reach: all of it, some folders (a
   *  partner given provider folders, plans/82 M1 part 2c), or nothing. Paths
   *  that fetch from a provider directly (live search, a tool's cms ref) ask
   *  this; the feed and the file routes read the composed feed instead. */

  const providerReach = async (rec: ProviderRecord, groups: string[]): Promise<ProviderReach> => {
    if (providerVisibleTo(rec, groups)) return 'all';
    if (!isProgrammeScoped(groups, roleFromGroups(groups, config.idp.roleGroups))) return null;
    const paths = foldersFor(await store.listPartnerFolders(), new Set(partnerGroupsOf(groups)), Date.now()).get(rec.id);
    return paths?.length ? { folders: paths } : null;
  };
  const reachesAsset = (reach: ProviderReach, asset: { folder?: string }): boolean =>
    reach === 'all' || (!!reach && entryInFolders(asset.folder, reach.folders));
  const catalogDelivery = createCatalogDelivery({ store, servedIndex, signing: catalogSigning, requireGeneration: productionMode(config),
    shellDirectories: () => shellDirectories(config.instance),
    activePack: async () => (await brand.snapshot()).source.root,
    source: { pack: deploymentConfig.instance.pack, generation: deploymentConfig.instance.catalogPublicationGeneration,
      publicKey: deploymentConfig.instance.catalogPublicKey } });
  // Readiness names this check; a failed preparation is logged once, because
  // it stays failed until a restart or an explicit owner catalog accept.
  let catalogCheck: 'preparing' | 'ok' | 'failed' = 'preparing';
  let catalogPreparation!: Promise<void>;
  const refreshCatalogPreparation = (): Promise<void> => {
    catalogCheck = 'preparing';
    catalogPreparation = catalogDelivery.prepare();
    void catalogPreparation.then(() => { catalogCheck = 'ok'; }, (err: Error & { code?: string }) => {
      catalogCheck = 'failed';
      console.error('catalog preparation failed; /readyz stays 503 until a restart or catalog accept:', err.code ? `${err.code}: ${err.message}` : err.message);
    });
    return catalogPreparation;
  };
  refreshCatalogPreparation();
  const extCache = createExtCache(serving.extCache);
  /** Whether a conditional request already holds `etag` (a list, `*`, or weak forms). */
  const etagMatches = (req: IncomingMessage, etag: string): boolean => {
    const header = req.headers['if-none-match'];
    if (!header) return false;
    return header.split(',').some((t) => {
      const tag = t.trim();
      return tag === '*' || tag.replace(/^W\//, '') === etag;
    });
  };

  // Outbound delivery destinations, the hosted asset-provider rung and the edge (CDN) providers.
  const { auditMacKey, log, returnToSafe, hostedAssetResolverFor, linkPasswordAttempts, deliverySecrets, appNow, deliveryDestinations, dataSourcesById, dataSourceSecrets, setupReport, queueEdgePurge, configuredAssetOrigins, edgeConfig, edgeDelivery, edgeOutbox, edgeAdapterFor, edgeEnv } = setUpDeliveryAndEdge({
    config, deps, providersReady, store, providerReach, federation, reachesAsset, providerFetch, fetchImpl, secrets,
    otel, audit, brand, router, get feedHolds() { return feedHolds; },
    get onBrandCommitted() { return onBrandCommitted; }, set onBrandCommitted(value) { onBrandCommitted = value; },
    get catalogCheck() { return catalogCheck; }, get partnerRightsKnown() { return partnerRightsKnown; },
  });

  // Health checks and metrics.
  registerHealthRoutes({
    router, config, store, leaseBroker, auditIntact, limiter, auditMacKey, blobs, log, otel, metrics, secrets,
  });

  // ── auth ──────────────────────────────────────────────────────────────────
  // The ONE place that says how a person signs in here. Every surface that
  // advertises a provider (the auth config, the instance card, the gate's
  // login link) reads this, so a new provider can never reach one and miss
  // another. Precedence: a real IdP, then the reverse proxy, then the dev
  // provider - the most accountable path wins when several are on. Email and
  // password alone (no issuer) comes after the proxy, and after the dev
  // provider too: passwords are set from links an admin issues, so on an
  // instance still in restricted evaluation (dev on) the dev sign-in is the
  // way to the first admin, and the console gate offers the password form
  // beside it.
  const passwordIdp = passwordIdpOf(config);
  const authProvider = (): { provider: 'oidc' | 'proxy' | 'password' | 'dev' | null; providerName: string | null; loginPath: string | null } => {
    if (config.idp.issuer) return { provider: 'oidc', providerName: config.idp.displayName || null, loginPath: '/api/auth/login' };
    if (config.proxyAuth.enabled) return { provider: 'proxy', providerName: config.proxyAuth.displayName, loginPath: '/api/auth/proxy' };
    if (config.dev.enabled) return { provider: 'dev', providerName: null, loginPath: '/api/auth/dev' };
    if (passwordIdp) return { provider: 'password', providerName: passwordIdp.displayName, loginPath: '/api/auth/login' };
    return { provider: null, providerName: null, loginPath: null };
  };

  router.add('GET', '/api/auth/config', (req, res) => {
    sendJson(res, 200, {
      mode: renderReader(req, brand.current()!.revision, linkVerify) ? 'open' : config.policy.defaultAccessMode,
      ...authProvider(),
      ...(passkeysEnabled(config.instance.baseUrl) ? { passkeyManagementPath: '/api/auth/security' } : {}),
      ...(deps.agentRooms ? { documentAgentPath: '/api/workspace/mcp' } : {}),
      // An account invitation needs no live room, so the path is announced on every host.
      accountAgentPath: '/api/workspace/mcp',
      // One entry per configured house (plans/36 §3) - a client that wants its
      // own buttons renders these; one that follows loginPath arrives at the
      // chooser when several exist, which needs no client change at all.
      providers: idpProviders(),
      // The sign-in gate's words (plans/74 invite spec M18): the workspace
      // name, whether only invited people get in, and whether someone who
      // is not can ask to join from the refusal page.
      instanceName: config.instance.name,
      inviteOnly: !!config.idp.admission,
      joinRequests: !!config.idp.admission && config.policy.requests.join,
    });
  });

  // Identity provider resolution and who is admitted.
  const { idpProviders, resolveIdp, linkedStandingMs, refuseSignIn, acceptInvitationFor, admitSignIn, acceptInvitationAtSignIn, admissionInputs, mintAsk, readAsk, stillAdmitted } = registerAdmissionRoutes({
    config, secrets, store, audit, accessDeps, people, sessionVerify,
    get projectAccessOf() { return projectAccessOf; }, get shareProjectWith() { return shareProjectWith; },
    get formToken() { return formToken; }, get idpLabel() { return idpLabel; },
    get invitePages() { return invitePages; }, get passwordPageHeaders() { return passwordPageHeaders; },
  });

  // The catalog public key and the instance manifest.
  registerInstanceManifestRoutes({
    router, catalogSigning, config, authProvider, deps, idpProviders, brand,
    get ensureConnectPack() { return ensureConnectPack; }, get offeredPack() { return offeredPack; },
    get brandCard() { return brandCard; },
  });

  // The email and password forms.
  const { formToken, passwordPageHeaders, signInFailed, clearFormCookie, renderPasswordLogin, formTokenOk, passwordLoginHref, redirectToIdp } = registerPasswordFormRoutes({
    sessionVerify, secrets, secure, passwordIdp, idpProviders, config, fetchImpl, audit, router, returnToSafe,
    resolveIdp, memberOf, get providerOf() { return providerOf; },
  });

  // One person with several sign-ins: linking and unlinking their own.
  const { idpLabel, providerOf, completeSignIn } = registerLinkedSignInRoutes({
    config, resolveIdp, store, linkedStandingMs, audit, memberOf, signInFailed, refuseSignIn, acceptInvitationFor,
    admitSignIn, acceptInvitationAtSignIn, secrets, secure, sessionTtlSec, router, sessionVerify, fetchImpl,
    returnToSafe, get invitePages() { return invitePages; }, get joinLinks() { return joinLinks; },
  });

  // Email and password sign-in.
  const { passwordLinkIssuer, passwordLinkRefusal, readSignInBody, renderPasswordSet } = registerPasswordSignInRoutes({
    passwordIdp, resolveIdp, clearFormCookie, router, returnToSafe, renderPasswordLogin, formTokenOk, store, audit,
    completeSignIn, passwordLoginHref, config, admissionInputs, passwordPageHeaders, formToken, admitSignIn,
    refuseSignIn,
  });

  // Invite links, sign-in requests and device-code sign-in.
  const { invitePages } = registerInviteAndDeviceSignInRoutes({
    passwordIdp, store, passwordLinkIssuer, passwordLinkRefusal, router, config, accessDeps, audit, linkVerify,
    secrets, mintAsk, readAsk, memberOf, formToken, formTokenOk, readSignInBody, returnToSafe, idpProviders,
    idpLabel, resolveIdp, renderPasswordLogin, redirectToIdp, renderPasswordSet, acceptInvitationFor, principalOf,
    fetchImpl, sessionVerify, secure, authProvider, deviceAuth, stillAdmitted, sessionTtlSec, sessionMaxSec,
    get accountsHoldingEmail() { return accountsHoldingEmail; }, get projectAccessOf() { return projectAccessOf; },
    get presentedServiceToken() { return presentedServiceToken; }, get requireAction() { return requireAction; },
  });

  // The org-config document every client polls, and telemetry intake.
  registerOrgConfigRoutes({
    flagService, store, brand, brandRules, companyContextFor, companyOverlayFor, servedIndex, partnerBlock, config,
    approvalRecorder, renderCaps, deps, router, memberOf, metrics, viewAs, partnerRightsReady, providersReady,
    templatesOnlyOf, publishedTemplateFor, renderTool, instanceCatalogVersion, renderWorker, hostedAssetResolverFor,
    principalOf, audit, get inboxMessages() { return inboxMessages; }, get pinsNow() { return pinsNow; },
    get serviceAccountOf() { return serviceAccountOf; }, get requireAction() { return requireAction; },
    get readToolManifestInputs() { return readToolManifestInputs; },
  });

  // The inbox and signed links.
  const { inboxMessages, linkAccessOk, appendSetCookie, linkAccessCookie, admitLinkRecipient, sendLinkPasswordPage, linkFormPath, reviewedAssetAllowsLink, resolveShareAudience } = registerLinkRoutes({
    store, router, memberOf, config, returnToSafe, callerSeesCollection, auditBody, secrets, audit, secure,
    linkVerify, passwordPageHeaders, get wantsHtml() { return wantsHtml; },
    get resolveAssetAlias() { return resolveAssetAlias; }, get automationMayUse() { return automationMayUse; },
    get projectAccessOf() { return projectAccessOf; }, get projectAllows() { return projectAllows; },
    get canEditDesignFields() { return canEditDesignFields; }, get callerSeesAsset() { return callerSeesAsset; },
    get entriesSeenBy() { return entriesSeenBy; }, get pinsNow() { return pinsNow; },
    get describeLinkInvitation() { return describeLinkInvitation; }, get joinLinks() { return joinLinks; },
  });

  // Guest links opened in a browser.
  const { wantsHtml, describeLinkInvitation, linkPageHeaders, toolNameOf } = registerGuestLinkRoutes({
    passwordPageHeaders, store, config, authProvider, linkAccessOk, readSignInBody, linkPasswordAttempts,
    appendSetCookie, linkAccessCookie, secrets, secure, audit, router, linkVerify, admitLinkRecipient,
    sendLinkPasswordPage, linkFormPath, renderTool, instanceCatalogVersion, renderWorker, getC2paSigner, memberOf,
    get joinLinks() { return joinLinks; },
    get serveLinkedCollection() { return serveLinkedCollection; },
    get serveLinkedAsset() { return serveLinkedAsset; },
    get programmeMakerStillSees() { return programmeMakerStillSees; },
    get resolveProvenance() { return resolveProvenance; }, get provenanceHeader() { return provenanceHeader; },
  });

  // ── admin API (the console and the CLI share these routes) ───────────────
  // Service-token resolution (plans/35 wave 2): a Bearer lwt_* on the
  // Authorization header resolves to the token's synthetic principal. Only the
  // ACTION-GATED surface accepts one - the member workflow routes (approvals,
  // submit, collab, telemetry consent) stay human, because those flows mean "a
  // person decided", and a token impersonating that would launder authorship.
  // Two read-only surfaces also take one, and neither decides anything: the
  // catalogue (`serveCatalog`, gated on `catalog.read` for a token) and
  // `/api/auth/session`, which says which token is calling.
  /** The service token a request presents: null when it presents none, false
   *  when the one it presents is unknown, revoked or expired. */
  const presentedTokens = new WeakMap<IncomingMessage, Promise<{ record: ApiTokenRecord; user: UserRecord } | false | null>>();
  const readServiceToken = async (req: IncomingMessage): Promise<{ record: ApiTokenRecord; user: UserRecord } | false | null> => {
    const bearer = bearerFromHeader(req.headers.authorization);
    if (!bearer || !bearer.startsWith(SERVICE_TOKEN_PREFIX)) return null;
    const rec = await store.findApiTokenByHash(hashServiceSecret(bearer));
    if (!rec || !credentialActive(rec, config.policy.serviceTokens.allowLegacyUnbounded) || await tokenHeld(store, rec)) return false;
    void store.touchApiToken(rec.id, new Date().toISOString());
    return { record: rec, user: serviceAccountFor(rec) };
  };
  /** One lookup per request: the scope guard and the handler read the same answer. */
  const presentedServiceToken = (req: IncomingMessage): Promise<{ record: ApiTokenRecord; user: UserRecord } | false | null> => {
    const known = presentedTokens.get(req);
    if (known) return known;
    const read = readServiceToken(req);
    presentedTokens.set(req, read);
    return read;
  };
  const scopeGuard = tokenScopeGuard({
    scopesOf: async (req) => { const token = await presentedServiceToken(req); return token ? token.record.scopes ?? null : null; },
    onRefused: (route) => metrics.tokenScopeRefused(route),
  });
  // Limits and budgets on service tokens (plans/82 M7): a minute bucket of its
  // own, so the per-IP switch never turns a manager's limits off.
  const tokenLimits = createTokenLimits({
    store, instance: config.automation.tokenLimits, limiter: createRateLimiter({ ...config.rateLimit, enabled: true }),
    onRefused: (code) => metrics.tokenLimited(code),
  });
  const limitGuard = tokenLimits.guard(presentedServiceToken);
  router.setGuard(async (req, res, route) => (await scopeGuard(req, res, route)) && limitGuard(req, res, route));
  /** A render charge as the durable routes throw it: their refusal, with the detail and the wait. */
  const chargeRenders = async (principal: string, n: number, replay?: () => Promise<boolean>) => {
    try { return await tokenLimits.chargeRenders(principal, n, replay); }
    catch (error) {
      if (error instanceof TokenLimitRefusal) throw new RenderResourceError(error.code, error.status, error.message, error.detail, error.retryAfterSec);
      throw error;
    }
  };
  const serviceAccountOf = async (req: IncomingMessage): Promise<UserRecord | null> => {
    const token = await presentedServiceToken(req);
    return token ? token.user : null;
  };

  const requireAction = async (
    req: IncomingMessage,
    res: ServerResponse,
    action: string,
    resources: string[] = ['*'],
  ): Promise<UserRecord | null> => {
    const user = (await memberOf(req)) ?? (await serviceAccountOf(req));
    if (!user) {
      sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
      return null;
    }
    const grants = await store.listGrants();
    if (!evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, action, resources, grants)) {
      sendError(res, 403, 'FORBIDDEN', `${action} required`);
      return null;
    }
    return user;
  };

  const requireDeliveryActor = async (req: IncomingMessage, res: ServerResponse): Promise<UserRecord | null> => {
    const user = (await memberOf(req)) ?? (await serviceAccountOf(req));
    if (!user) sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    return user;
  };
  let campaignService: CampaignService | null = null;
  // Sending approved files to destinations, and the delivery records.
  const { settleDeliveryApproval, brandPages, brandEdits, checkWorkOutput, runDelivery } = registerDeliveryRoutes({
    config, deps, fetchImpl, deliverySecrets, secrets, store, appNow, providersReady, servedIndex, linkVerify,
    deliveryDestinations, blobs, router, audit, dataSourcesById, dataSourceSecrets, notifier, memberOf,
    serviceAccountOf, requireAction, brand, requireDeliveryActor, deliveryWire,
    get currentRenderCaller() { return currentRenderCaller; }, get projectAccessOf() { return projectAccessOf; },
    get onBrandEditState() { return onBrandEditState; }, set onBrandEditState(value) { onBrandEditState = value; },
    get approvalAskingToken() { return approvalAskingToken; }, get askerOf() { return askerOf; },
  });

  // Service tokens, the fleet install registry and the release notice.
  registerServiceTokenRoutes({
    router, requireAction, store, audit, tokenLimits, config, deps, log,
  });

  // Instance-pack hosting.
  const { ensureConnectPack, offeredPack, readPackMeta } = registerInstancePackRoutes({
    brand, router, requireAction, store, config, sessionVerify, blobs, partnerRightsReady, providersReady,
    servedIndex, setupReport, deploymentConfig, secrets, fetchImpl, audit, renderCaps, renderWorker, deps,
    deliveryDestinations, auditMacKey, appNow, memberOf, serviceAccountOf, renderTool, instanceCatalogVersion,
    queueEdgePurge, listCollabRooms, auditVerdict, get pinsNow() { return pinsNow; },
    get readToolManifestInputs() { return readToolManifestInputs; },
  });

  const eventAddressAllowed = (url: string) => callbackUrlAllowed(config, url);
  registerEventRoutes(router, { store, requireAction, allowed: eventAddressAllowed, signed: !!secrets.webhook, audit, now: appNow });
  deps.onEventSender?.(createEventSender({ store, ...(secrets.webhook ? { secret: secrets.webhook } : {}), instance: config.instance.name, allowed: eventAddressAllowed, now: appNow, fetchImpl,
    onStopped: async (subscription) => {
      await store.putMessage({ id: `msg_${randomId(8)}`, kind: 'notice', severity: 'action', audience: { users: [subscription.createdBy] }, title: `Events stopped: ${subscription.label}`,
        body: `The receiver has not accepted events for about a day. ${subscription.lastError ?? ''} Fix it, then turn the subscription on again. They go on from where they stopped.`,
        data: { subscriptionId: subscription.id }, dismissible: true });
    } }));
  registerMemberSessionRoutes(router, { sessions: memberSessions, store, requireAction, audit,
    selfOf: async (req) => (agentRequests.principal(req) || await viewAs.member(req) ? null : resolveMember(store, req.headers.cookie, sessionVerify)) });

  // Retention, erasure, groups and the sign-ins an administrator manages.
  const { LOCAL_GROUP_NAME } = registerPeopleAdminRoutes({
    router, store, secrets, requireAction, audit, config, blobs, memberOf, passwordIdp, agentRequests, sessionVerify,
    secure, idpLabel, sessionTtlSec, sessionMaxSec, idpProviders,
    get inviteGroupsRefusal() { return inviteGroupsRefusal; },
  });

  // Invitations and password sign-in links.
  const { accountsHoldingEmail, inviteGroupsRefusal, issueInvitation, inviteProviders, invitationStatus, INVITE_EMAIL, rotateInviteLink, invitationView } = registerInvitationRoutes({
    store, passwordIdp, inviteLink, idpProviders, config, resolveIdp, audit, accessDeps, router, requireAction,
    LOCAL_GROUP_NAME, memberOf, passwordLinkRefusal, notifier,
  });

  // Open invite links: one address many people create an account through.
  const joinLinks = registerJoinLinks(router, {
    store, config, linkVerify, linkSecret: secrets.link, memberOf, requireAction, formToken, formTokenOk, audit, inviteGroupsRefusal,
    providers: idpProviders, toolName: toolNameOf,
    ...joinSignIn({ secret: secrets.session, verify: sessionVerify, readSignInBody, resolveIdp, returnToSafe, redirectToIdp }),
    mayUseTool: (user, toolId) => automationMayUse({ user, groups: user.groups, profile: {}, principal: `user:${user.id}` }, toolId),
  });

  // Who a request goes to, programme people, folders and rights.
  const { catalogEntriesForRights, entriesSeenBy, approvalAskingToken, askerOf, submitTokenReview, partnerChains, userGroupsMap, sourceReviewAvailable, seesSourceReview, prepareExportReview, actorsMap, approvedFileDeps, companyProfiles, companyKits, ownerMarks, mayStateMark } = registerProgrammeAccessRoutes({
    store, presentedServiceToken, instanceToolsFor, config, router, memberOf, requireAction, audit, blobs,
    publishedTemplateFor, templateFromRecord, brand, approvalRecorder, agentRequests, notifier, listCollabRooms,
    secrets, sessionVerify, viewAs, auditBody, kitVisible, people, issueInvitation, inviteProviders, resolveTxt,
    providersReady, federation, servedIndex, partnerRightsReady, serviceAccountOf,
    get scopedCaller() { return scopedCaller; }, get notAvailable() { return notAvailable; },
    get callerSeesAsset() { return callerSeesAsset; }, get catalogBytesGate() { return catalogBytesGate; },
    get assetVersionRows() { return assetVersionRows; }, get renderProfileOf() { return renderProfileOf; },
    get automationMayUse() { return automationMayUse; }, get currentRenderCaller() { return currentRenderCaller; },
    get brandChrome() { return brandChrome; }, get submitDeps() { return submitDeps; },
    get trimVersionHistory() { return trimVersionHistory; }, get loadAssetIndexById() { return loadAssetIndexById; },
    get COLLECTION_ZIP_MAX_BYTES() { return COLLECTION_ZIP_MAX_BYTES; },
  });

  // Asking for a review and deciding one.
  const { resolveProvenance, catalogBytesGate, provenanceHeader, loadAssetIndexById, INERT_BYTES, loadAssetPathMap } = registerApprovalRoutes({
    router, memberOf, approvalAskingToken, submitTokenReview, partnerChains, store, userGroupsMap, agentRequests,
    sourceReviewAvailable, seesSourceReview, prepareExportReview, blobs, audit, notifier, config, actorsMap,
    approvedFileDeps, secrets, requireAction, settleDeliveryApproval, brandPages, brandEdits, companyProfiles,
    companyKits, providersReady, federation, servedIndex,
    deliveryReviews: createDeliveryReviews({ store, blobs, destinations: deliveryDestinations }),
    get scopedCaller() { return scopedCaller; },
    get notAvailable() { return notAvailable; }, get settleAssetSubmission() { return settleAssetSubmission; },
    get campaignService() { return campaignService; },
  });

  // Asset versions, web shell files, on-device models and tool files.
  const { assetVersionRows, trimVersionHistory, catalogCallerOf, versionsAllowedFor, serveShell, shellDir, serveModel } = registerToolFileRoutes({
    store, partnerRightsReady, providersReady, servedIndex, config, blobs, fetchImpl, instanceToolsFor,
    templatesOnlyOf, memberOf, brand, linkVerify, principalOf, catalogDelivery, router,
  });

  // Serving the catalog, filtered for each caller.
  registerCatalogServingRoutes({
    memberOf, presentedServiceToken, store, brand, linkVerify, principalOf, catalogCallerOf, config, catalogDelivery,
    catalogBytesGate, assetVersionRows, versionsAllowedFor, blobs, INERT_BYTES, providersReady, viewAs, renderWorker,
    federation, etagMatches, extCache, requireAction, servedIndex, deps, catalogSigning, loadAssetPathMap, router,
    get scopedCaller() { return scopedCaller; }, get instanceAssetReadable() { return instanceAssetReadable; },
    get notAvailable() { return notAvailable; }, get feedHolds() { return feedHolds; },
    get feedNamesFile() { return feedNamesFile; },
  });

  // Signed links onto catalog assets.
  const { scopedCaller, feedHolds, pinsNow, resolveAssetAlias, canEditDesignFields, callerSeesAsset, serveLinkedAsset, programmeMakerStillSees, notAvailable, instanceAssetReadable, feedNamesFile, resolveLinkedSource, linkRightsGate, streamLinkedSource, safeFilename, readLinkedSource } = registerAssetLinkRoutes({
    store, federation, servedIndex, providersReady, loadAssetIndexById, config, INERT_BYTES, catalogBytesGate, blobs,
    deps, partnerRightsReady, entriesSeenBy, router, linkPageHeaders, principalOf, memberOf, auditBody,
    reviewedAssetAllowsLink, requireAction, audit, get projectAccessOf() { return projectAccessOf; },
  });

  // Collection links, asset browse and the workspace's own metadata fields.
  const { serveLinkedCollection, COLLECTION_ZIP_MAX_BYTES, lifecycleView, isPinned } = registerAssetBrowseRoutes({
    resolveLinkedSource, blobs, entriesSeenBy, store, programmeMakerStillSees, callerSeesCollection, linkRightsGate,
    reviewedAssetAllowsLink, streamLinkedSource, safeFilename, readLinkedSource, audit, config, router, memberOf,
    brand, linkVerify, principalOf, providersReady, servedIndex, providerVisibleTo, federation, etagMatches,
    scopedCaller, callerSeesAsset, notAvailable, assetVersionRows, versionsAllowedFor, seesSourceReview,
    instanceAssetReadable, loadAssetIndexById, feedReplacement, requireAction,
    get brandChrome() { return brandChrome; }, get brandFontFile() { return brandFontFile; },
  });

  // Hidden tags.
  registerTagRuleRoutes({
    store, router, memberOf, providersReady, config, federation, audit, requireAction, callerSeesAsset, ownerMarks,
    mayStateMark, assetVersionRows, bustInstanceCatalog, blobs,
  });

  // Collections and catalog lifecycle.
  registerCollectionRoutes({
    callerSeesCollection, router, requireAction, store, providersReady, callerSeesAsset, audit, feedHolds,
    federation, loadAssetIndexById, config, blobs, log, deps, lifecycleView, isPinned,
  });

  // Submitting assets to the catalog.
  const { submitDeps, settleAssetSubmission } = registerCatalogSubmitRoutes({
    store, blobs, config, ownerMarks, mayStateMark, feedHolds, deps, catalogCallerOf, scopedCaller, audit, notifier,
    memberOf, serviceAccountOf, requireAction, router, callerSeesAsset, resolveShareAudience, entriesSeenBy,
    bustInstanceCatalog, trimVersionHistory, actorsMap, instanceAssetReadable, notAvailable, catalogBytesGate,
    INERT_BYTES, callerSeesCollection, secrets, get readToolManifestInputs() { return readToolManifestInputs; },
    get projectAccessOf() { return projectAccessOf; },
  });

  // Grants, tool rules, feature flags, first use and policy as code.
  const { readToolManifestInputs } = registerGovernanceRoutes({
    requireAction, store, audit, router, config, queueEdgePurge, flagService, providersReady, memberOf,
    serviceAccountOf,
  });

  // Catalog provider administration and catalog search.
  registerCatalogProviderRoutes({
    providersReady, store, memberOf, router, requireAction, config, secrets, providerFetch, federation, audit, blobs,
    bustInstanceCatalog, serving, catalogDelivery, refreshCatalogPreparation, servedIndex, providerVisibleTo,
    renderWorker, INERT_BYTES, partnerRightsReady, pinsNow, providerReach, reachesAsset,
  });

  // Projects and their sessions.
  const { projectAccessOf, projectAllows, labelOf, workspacePresence, agentEventsHub } = registerProjectRoutes({
    store, router, config, blobs, memberOf, requireAction, audit, linkVerify, serviceAccountOf,
    presentedServiceToken, agentRequests, deps, secrets, revisionActor, saveContributor, auditBody,
    get projectGate() { return projectGate; }, get closeMemberInvitations() { return closeMemberInvitations; },
  });

  // People on a project.
  const { shareProjectWith, projectGate, closeMemberInvitations } = registerProjectPeopleRoutes({
    config, memberOf, store, projectAccessOf, projectAllows, accessDeps, audit, accountsHoldingEmail, labelOf,
    router, invitationStatus, inviteLink, INVITE_EMAIL, issueInvitation, inviteProviders, rotateInviteLink,
    invitationView, secrets, linkVerify, formToken, formTokenOk, readSignInBody, inviteGroupsRefusal, sessionVerify,
    appNow, revisionActor, saveContributor,
  });

  // Live co-editing invites and nearby people.
  registerCollabRoutes({
    store, projectAccessOf, router, sessionVerify, deps, config, memberOf, audit, people, workspacePresence,
    agentEventsHub, auditBody, agentRequests, nearby, requireAction,
  });

  // The render API: tools, packages and the document verbs.
  const { automationMayUse, currentRenderCaller, renderProfileOf, automationCaller, automationBody, requireAutomationTools, publishedToolFiles, automationUploadReader, automationFiles, automationPolicy, enqueueAutomation, automationMayRender, bindingResolverFor, executeDurableAutomation } = registerRenderDocumentRoutes({
    memberOf, serviceAccountOf, config, store, blobs, audit, instanceToolsFor, companyOverlayFor, brand, router,
    requireAction, setupReport, readToolManifestInputs, renderCaps, automationJobs, deps, renderTool,
    resolveProvenance, instanceCatalogVersion, renderWorker, getC2paSigner, hostedAssetResolverFor, renderPrincipal,
    partnerRightsReady, dataSourcesById, dataSourceSecrets, fetchImpl, appNow, checkWorkOutput, secrets,
    renderTokens, chargeRenders, deliveryDestinations, deliverySecrets, providersReady, configSecrets, providerFetch,
    runDelivery, deliveryWire, approvalAskingToken, renderApi, get recordIntent() { return recordIntent; }, presentedServiceToken, automationAssetGate,
    get campaignService() { return campaignService; }, set campaignService(value) { campaignService = value; },
  });

  // Render jobs, branded services and packages.
  const { recordIntent } = registerRenderJobRoutes({
    tokenLimits, automationJobs, automationCaller, store, config, brand, servedIndex, instanceCatalogVersion,
    companyOverlayFor, licenceAssetGate, publishedTemplateFor, companyContextFor, templatesOnlyOf, renderCaps,
    getC2paSigner, renderWorker, fetchImpl, deps, presentedServiceToken, instanceToolsFor, providersReady,
    providerReach, configuredAssetOrigins, router, brandPages, serveShell, brandEdits, appNow, memberOf,
    serviceAccountOf, audit, feedHolds, catalogBytesGate, blobs, kitVisible, automationBody, requireAutomationTools,
    hostedAssetResolverFor, publishedToolFiles, automationUploadReader, automationFiles, automationPolicy,
    automationAssetGate, enqueueAutomation, automationWire, automationMayRender, renderTool, resolveProvenance,
    renderPrincipal, bindingResolverFor, executeDurableAutomation, linkVerify, principalOf, automationMayUse,
    renderProfileOf, provenanceHeader, get partnerBrandRevision() { return partnerBrandRevision; },
  });

  // ── admin console (static shell; every API call it makes is auth-enforced) ─
  // Bundle-aware data-dir base - see api/_lib/bootstrap.ts's FN_ROOT note. When the
  // function is esbuild-bundled for Vercel, import.meta.url is the bundle; the
  // banner sets __LW_FN_ROOT and console/ is copied in beside it.
  const fnRoot = (globalThis as { __LW_FN_ROOT?: string }).__LW_FN_ROOT;
  const dataDir = (rel: string): string =>
    fnRoot ? fileURLToPath(new URL(rel, fnRoot)) : fileURLToPath(new URL(`../../../${rel}`, import.meta.url));
  // console-delivery.ts sets each file's caching: the HTML revalidates and stays
  // out of shared caches, a `?v=<revision>` entry is immutable, other files revalidate.
  const consoleFiles = createConsoleDelivery(dataDir('console/'), contentType);
  router.add('GET', '/admin', (req, res, ctx) => consoleFiles.serve(req, res, 'index.html', ctx.url), { delivery: 'instance-private' });
  router.add('GET', '/admin/*', (req, res, ctx) => consoleFiles.serve(req, res, ctx.params['*'] || 'index.html', ctx.url), { delivery: 'public-revalidate' });

  // ── brand chrome, UNAUTHENTICATED - so the sign-in screen inherits the
  // instance's brand (colours + fonts) before a session exists. Deliberately
  // narrow: it returns ONLY the pack's design tokens and serves ONLY its font
  // files - non-sensitive brand chrome (the same colours/typefaces on a public
  // site), never the governed catalog. Absent pack/tokens → 404, gate stays
  // neutral. Memoised (the pack is immutable for a process).
  // A theme-paired brand logo is chrome too: resolved from the SAME immutable
  // pack index the tokens come from, served through the narrow passthrough below
  // (the governed catalog is auth-gated, but a horizontal wordmark is the same
  // non-sensitive identity a public site shows). Abs file paths are kept here,
  // keyed by theme, and only reachable via the validated /api/brand/logo route.
  const brandChrome = createBrandChrome(config.instance.name, brand);
  const brandFontFile = () => brandChrome.font();
  const brandCard = async (packUrl: string | null) => brandChrome.card(packUrl, await readPackMeta());
  brandChrome.register(router);
  registerBrandRoutes(router, { brand, rules: brandRules, member: async req => (await memberOf(req)) ?? (await serviceAccountOf(req)) });
  registerEdgeRoutes(router, {
    config: edgeConfig, instanceTag: edgeDelivery?.instanceTag, outbox: edgeOutbox, store, adapterFor: edgeAdapterFor,
    envCredentials: new Set(edgeEnv.keys()), requireOwner: (req, res) => requireAction(req, res, 'instance.config'), audit,
    ...(secrets.credential ? { credentialSecret: secrets.credential } : {}), fetchImpl: deps.edgeFetch ?? fetchImpl,
  });

  // SCIM provisioning.
  registerScimRoutes({
    config, store, router, requireAction, resolveIdp, audit,
  });

  // ── the Lolly web shell, served same-origin at / (plans/16: one origin, so
  // session cookies work and the shell's org/ seam activates). Registered LAST,
  // so every API/console/catalog/render/link route wins; only unmatched GETs
  // reach public docs or the SPA fallback. Absent shellDir means these routes
  // are not added. HEAD handles only public docs, never private GET handlers.
  // serveShell is defined above the tool file routes, which also use it.
  const RESERVED_PREFIX = /^(api|catalog|compat|tools|render|l|p|e|o|admin|scim|healthz|activate|connect)(\/|$)/;
  if (shellDir && serveShell) {
    const serveShellDocs = async (req: IncomingMessage, res: ServerResponse, rel: string): Promise<boolean> => {
      const doc = shellDocsPath(rel);
      if (!doc) return false;
      if (doc.kind === 'invalid') {
        sendError(res, 400, 'INVALID_INPUT', 'bad documentation path');
        return true;
      }
      try {
        const directories = shellDirectories(config.instance);
        for (const candidate of doc.candidates) for (const directory of publicStaticDeliveryClass('/' + candidate) === 'public-immutable' ? directories : directories.slice(0, 1)) {
          const root = await realpath(directory);
          let target: string;
          let metadata: Awaited<ReturnType<typeof stat>>;
          try {
            target = await realpath(resolvePath(root, candidate));
            // The signed shell may be mounted through a release symlink, but a
            // document symlink must not expose files outside that release.
            if (!target.startsWith(root + sep)) break;
            metadata = await stat(target);
          } catch { continue; }
          if (!metadata.isFile()) continue;
          if (doc.kind === 'redirect') {
            res.writeHead(308, { ...shellSecurityHeaders(rel, undefined, config.instance.connectorOrigins), location: doc.location, 'cache-control': 'public, max-age=300' });
            res.end();
          } else {
            const delivery = publicStaticDeliveryClass('/' + candidate);
            setDeliveryClass(res, delivery);
            await sendFile(req, res, directory, candidate, { contentType: contentType(candidate), ranges: true,
              headers: { ...shellSecurityHeaders(rel, undefined, config.instance.connectorOrigins), 'cache-control': cachePolicy(delivery).cacheControl } });
          }
          return true;
        }
      } catch { /* A missing shell mount is a missing public document. */ }
      sendError(res, 404, 'NOT_FOUND', 'no such public document');
      return true;
    };
    router.add('GET', '/info/media/agent-collaboration-review.mp4', (_req, res) => {
      res.writeHead(307, { location: '/review/agent-collaboration-review.mp4', 'cache-control': 'public, max-age=300' });
      res.end();
    });
    router.add('GET', '/', (req, res) => serveShell(req, res, 'index.html'), { delivery: 'public-revalidate' });
    router.add('GET', '/*', async (req, res, ctx) => {
      const p = ctx.params['*'] || '';
      if (RESERVED_PREFIX.test(p)) return sendError(res, 404, 'NOT_FOUND', `no route for GET /${p}`);
      if (p === 'models' || p.startsWith('models/')) return serveModel(req, res, p);
      if (!(await serveShellDocs(req, res, p))) await serveShell(req, res, p);
    }, { delivery: 'public-revalidate' });
    router.add('HEAD', '/*', async (req, res, ctx) => {
      const p = ctx.params['*'] || '';
      if (RESERVED_PREFIX.test(p)) {
        sendError(res, 404, 'NOT_FOUND', `no route for HEAD /${p}`);
      } else if (p === 'models' || p.startsWith('models/')) await serveModel(req, res, p);
      else if (!(await serveShellDocs(req, res, p))) await serveShell(req, res, p);
    }, { delivery: 'public-revalidate' });
  } else if (config.dev.enabled) {
    // The passwordless testing sandbox serves persona sign-in and the links to
    // the docs when no web shell is mounted. Register this last so every other
    // route still wins.
    const publicDemo = isPublicWorkDemo(config);
    const landingVersion = deps.workVersion ?? packageVersion();
    for (const method of ['GET', 'HEAD'] as const) {
      if (publicDemo) {
        for (const [path, file] of Object.entries(publicDemoFiles)) {
          router.add(method, path, (req, res) => {
            if ('location' in file) {
              res.writeHead(302, { location: file.location, 'cache-control': 'no-store' });
              res.end();
              return;
            }
            sendBytes(req, res, Buffer.from(file.body), {
              contentType: 'text/plain; charset=utf-8',
              headers: { 'cache-control': cachePolicy('public-revalidate').cacheControl, 'x-content-type-options': 'nosniff' },
            });
          }, { delivery: 'public-revalidate' });
        }
      }
      router.add(method, '/', (req, res, { url }) => {
        if (publicDemo && url.searchParams.get('demo') !== '1') {
          res.writeHead(302, { location: WORK_OVERVIEW, 'cache-control': 'no-store' });
          res.end();
          return;
        }
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        sendLandingPage(req, res, demoLandingHtml(config, { version: landingVersion }));
      }, { delivery: 'instance-private' });
    }
  }

  // Dev-only CORS: lets a Vite dev-server shell (pnpm run dev:web on another port)
  // talk to this instance with credentials. Gated hard on dev.enabled and to
  // localhost origins - never a production surface. Same-origin serving (above)
  // is the primary path and needs none of this.
  const devCors = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (!config.dev.enabled) return false;
    const origin = req.headers.origin;
    if (!origin || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return false;
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-credentials', 'true');
    res.setHeader('vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('access-control-allow-headers', `content-type, x-lolly-client, if-none-match, idempotency-key, ${VIEW_AS_HEADER}`);
      res.setHeader('access-control-max-age', '600');
      res.writeHead(204);
      res.end();
      return true;
    }
    return false;
  };

  // Sliding session renewal (plans/75 RENEW, iam/sessions.ts `sessionRenewal`).
  // A member who keeps working is not sent back to sign in every
  // `sessionTtlHours`: once a session is past half its lifetime, the next
  // request that qualifies carries a fresh cookie, up to `sessionMaxHours` after
  // the sign-in that started it. Each renewal asks again what a sign-in would:
  // a live, enabled account at the token's epoch (`resolveMember`, so a
  // disable or a "sign out on all devices" stops it) and still admitted
  // (`stillAdmitted`, so leaving the lists or a revoked accepted invitation
  // stops it). Only writes and the documents the apps poll qualify (the
  // session, org-config and the inbox): their responses are private and never
  // stored by a shared cache, which a Set-Cookie must not reach. A route that
  // sets its own cookie (sign-in, logout) replaces this one.
  const RENEWING_READS = new Set(['/api/auth/session', '/api/v1/org-config', '/api/v1/inbox']);
  const renewedSessionCookie = async (req: IncomingMessage, pathname: string): Promise<string | null> => {
    const method = req.method ?? 'GET';
    const read = method === 'GET' || method === 'HEAD';
    if (!pathname.startsWith('/api/') || method === 'OPTIONS' || (read && !RENEWING_READS.has(pathname))) return null;
    const session = readMemberSession(req.headers.cookie, sessionVerify);
    const renewal = session && sessionRenewal(session, { ttlSec: sessionTtlSec, maxSec: sessionMaxSec });
    if (!session || !renewal) return null;
    const user = await resolveMember(store, req.headers.cookie, sessionVerify);
    if (!user || user.sub !== session.user.sub || !(await stillAdmitted(user))) return null;
    return mintSessionCookie({
      sub: user.sub, email: user.email, groups: user.groups, role: user.role, name: displayName(user),
      epoch: user.sessionEpoch, authAt: renewal.authAt,
      revocationId: session.user.revocationId,
      ...(session.user.authenticatedAt !== undefined ? { authenticatedAt: session.user.authenticatedAt } : {}),
      ...(session.user.oidc ? { oidc: session.user.oidc } : {}),
      ...(session.user.standingUntil !== undefined ? { standingUntil: session.user.standingUntil } : {}),
    }, secrets.session, secure, renewal.ttlSec);
  };

  /** The design system's revision as a partner programme member sees it: the active
   *  source and its tokens, the parts every partner receives. An internal asset's
   *  change leaves it as it was; switching or editing the design system moves it. */
  const partnerBrandRevision = (): string => {
    const snap = brand.current()!;
    return sha256Hex(JSON.stringify(['partner-brand', snap.source.id, snap.source.tokensChecksum ?? '', snap.state.revision])).slice(0, 32);
  };
  /** Whether a request answers as a partner programme member, from what it carries:
   *  a view (already admitted), the session cookie's own claims, or a token. */
  const scopedRequest = async (req: IncomingMessage): Promise<boolean> => {
    if (viewAs.viewing(req)) return true;
    const session = readMemberSession(req.headers.cookie, sessionVerify);
    if (session) return isProgrammeScoped(session.user.groups ?? [], session.user.role);
    return req.headers.authorization !== undefined && scopedCaller(await serviceAccountOf(req));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, span: RequestSpan | undefined): Promise<void> => {
    // Nothing runs before the licence gate's mode is known (plans/82 M4): a
    // sign-in that created the first account first would decide an empty
    // instance as an upgrade. Health and readiness answer meanwhile.
    // The path is read as the router reads it, so `/healthz/%2e%2e/...` is the
    // route it normalises to, never the health check it starts with.
    const startupPath = !partnerRightsKnown ? new URL(req.url ?? '/', 'http://local').pathname.split('/').filter(Boolean).join('/') : '';
    if (!partnerRightsKnown && startupPath !== 'healthz' && startupPath !== 'readyz') {
      const known = await Promise.race([partnerRightsReady, new Promise<null>((r) => setTimeout(() => r(null), PARTNER_RIGHTS_WAIT_MS).unref())]);
      if (!known) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '5', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: { code: 'STARTING', message: 'This instance is still starting. Try again in a few seconds.' } }));
        return;
      }
    }
    guardDelivery(req, res, edgeDelivery);
    // A public-only edge hostname (edge/config.ts) answers reads of public classes and nothing else.
    if (servesPublicOnly(res) && req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      return sendError(res, 405, 'PUBLIC_HOST_ONLY', 'This hostname serves public files only.');
    }
    if (devCors(req, res)) return;
    // Fleet: every tagged request feeds the version histogram (plans/10 §1).
    // A tab viewing as a partner (programmes/view-as.ts) writes no fleet record, as the
    // admin or as anyone: the request is refused or answered as the partner below.
    const client = req.headers[VIEW_AS_HEADER] === undefined ? parseClientHeader(req.headers['x-lolly-client'] as string | undefined) : null;
    // Histogram writes must not terminate the server when the store is unavailable.
    if (client) void store.recordClient(client).catch(() => log('warn', 'fleet observation failed'));
    // Install identity (plans/34 wave 3): a shell may add `install/<id>` to its
    // tag. The registry row is written ONLY when the request carries a live
    // member session - anonymous and guest traffic can never mint one - and it
    // rides requests the person's own use already makes: there is no heartbeat
    // and no phone-home anywhere. Fire-and-forget like the histogram.
    const installId = client?.extra?.install;
    if (client && installId && installId.length <= 64) {
      void resolveMember(store, req.headers.cookie, sessionVerify)
        .then((u) => (u ? store.upsertInstall(installId, client, u.id) : undefined))
        .catch(() => {});
    }
    let routeClass = 'unmatched';
    // The server span (when tracing is on) carries the route label the metric uses.
    span?.routeFrom(() => routeClass);
    // Request id: echoed on the response and on the access line, so a 5xx in
    // the logs joins to the request a person reports.
    const reqId = requestId(req.headers['x-request-id']);
    res.setHeader('x-request-id', reqId);
    const startedAt = Date.now();
    // Origin bytes are counted once: when the response finishes, or when the
    // client goes away part way through a download.
    const bodyBytes = countResponseBytes(req, res);
    let originCounted = false;
    const countOrigin = (): void => {
      if (originCounted) return;
      originCounted = true;
      metrics.originBytes(deliveryClassOf(res), bodyBytes());
    };
    res.on('close', countOrigin);
    res.on('finish', () => {
      metrics.httpRequest(routeClass, statusClass(res.statusCode));
      countOrigin();
      if (log.accessLog) log('info', 'http', { reqId, method: req.method, route: routeClass, status: res.statusCode, ms: Date.now() - startedAt });
    });
    // Cookie-authenticated mutations from another site are refused before any
    // route runs (iam/csrf.ts). Bearer callers and cookie-less requests pass.
    const csrf = csrfVerdict(req.method, req.headers, [config.instance.baseUrl, config.instance.appUrl]);
    if (csrf) {
      routeClass = 'csrf-blocked';
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: 'CSRF_BLOCKED', message: csrf } }));
      return;
    }
    // Rate-limit exposed request surfaces (auth, telemetry, links, automation).
    // Automation remains bounded even for authenticated callers; the console's
    // ordinary CRUD/API paths still never map to a bucket.
    const reqUrl = new URL(req.url ?? '/', 'http://local');
    const pathname = reqUrl.pathname;
    const surface = startedFromInviteLink(req, pathname, sessionVerify) ? 'link' : rateLimitSurface(req.method ?? 'GET', pathname);
    if (surface) {
      const verdict = limiter.take(surface, clientIp(req, config.rateLimit.trustedProxyHops));
      if (!verdict.ok) {
        routeClass = `ratelimited:${surface}`;
        metrics.rateLimited(surface);
        // The sign-in pages a person opens in a browser get a page, not JSON:
        // testers behind one office address share the bucket.
        if (surface === 'auth' && /^\/api\/auth\/(login|password\/)/.test(pathname) && /\btext\/html\b/.test(String(req.headers.accept ?? ''))) {
          res.writeHead(429, {
            'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; frame-ancestors 'none'",
            'retry-after': String(verdict.retryAfterSec),
          });
          const isGet = (req.method ?? 'GET') === 'GET';
          res.end(signInErrorHtml(config.instance.name, {
            message: isGet
              ? 'Too many sign-in attempts from your network. Wait a minute, then try again.'
              : 'Too many sign-in attempts from your network. Wait a minute, then go back and send the form again.',
            // A GET is safe to repeat as it was (a sign-in link keeps its token);
            // a form post is not, so the way back is the browser's own.
            retryHref: isGet ? `${pathname}${reqUrl.search}` : '',
            heading: 'Too many sign-in attempts',
          }));
          return;
        }
        if (surface === 'link' && sendLinkBusyPage(req, res, {
          workspace: config.instance.name, headers: linkPageHeaders, retryAfterSec: verdict.retryAfterSec, address: `${pathname}${reqUrl.search}`,
        })) return;
        res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'retry-after': String(verdict.retryAfterSec) });
        res.end(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'too many requests — slow down' } }));
        return;
      }
    }
    // View as a partner: refused here unless it is the admin's own session reading
    // what a partner reads (programmes/view-as.ts).
    if (await viewAs.gate(req, res, pathname)) { routeClass = 'view-as-refused'; return; }
    // A renewal that cannot be decided (the store is down) is skipped: the
    // session stays as it was and the next request asks again.
    const renewed = await renewedSessionCookie(req, pathname).catch(() => null);
    if (renewed) res.setHeader('set-cookie', renewed);
    try {
      const matched = await brand.run(async () => {
        // A partner programme member is told a revision of what they see of the design
        // system (its source and its tokens), never the whole pack's (plans/82 M1).
        // Read from what the request already carries: no catalog work on this path.
        const revision = await scopedRequest(req) ? partnerBrandRevision() : brand.current()!.revision;
        res.setHeader('x-lolly-brand-revision', revision);
        const expected = req.headers['x-lolly-brand-revision'];
        if (expected && expected !== revision) throw new BrandError('The design system changed during rendering. Retry with the current revision.', 409, 'BRAND_REVISION_CHANGED');
        return router.dispatch(req, res);
      });
      if (matched) routeClass = matched;
      else sendError(res, 404, 'NOT_FOUND', `no route for ${req.method} ${req.url}`);
    } catch (err) {
      if ((err as Error).message === 'collab-active') {
        if (!res.headersSent) sendCollabActive(res);
        return;
      }
      // A view that ended mid-request ends the request (programmes/view-as.ts).
      if (err instanceof ViewAsEndedError) {
        if (!res.headersSent) sendError(res, 403, err.code, err.message);
        return;
      }
      // Too many password checks waiting (lib/crypto.ts): try again shortly.
      if (err instanceof ScryptBusyError) {
        if (!res.headersSent) { res.setHeader('retry-after', '2'); sendError(res, 503, err.code, err.message); }
        return;
      }
      const rawStatus = (err as { status?: unknown }).status;
      const status = typeof rawStatus === 'number' ? rawStatus : 500;
      const rawCode = (err as { code?: unknown }).code;
      const rawDetail = (err as { detail?: unknown }).detail;
      const structuredCode = err instanceof BrandError || err instanceof ToolLoadRefusal
        ? err.code
        : typeof rawStatus === 'number'
          && typeof rawCode === 'string'
          && /^[A-Z][A-Z0-9_]+$/.test(rawCode)
          && !rawCode.startsWith('ERR_')
          && !('syscall' in (err as object))
          ? rawCode
          : status === 500 ? 'INTERNAL' : 'BAD_REQUEST';
      const detail = rawDetail && typeof rawDetail === 'object' && !Array.isArray(rawDetail)
        ? rawDetail as Record<string, unknown>
        : undefined;
      // An error nobody gave a status is one nobody wrote for a caller: a database or
      // storage client names hosts and tables in its text. The log keeps the words.
      const unexpected = structuredCode === 'INTERNAL' && typeof rawStatus !== 'number';
      if (unexpected) log('error', 'request failed', { reqId, method: req.method, route: routeClass, error: String((err as Error)?.message ?? err).slice(0, 500) });
      if (!res.headersSent) {
        sendError(res, status, structuredCode, unexpected
          ? `Something went wrong on the server. Try again, or give your administrator this reference: ${reqId}`
          : withoutServerPaths((err as Error).message), detail);
      }
    }
  };
  // One server span per request when OTLP traces are on; otherwise the handler directly.
  // Each request carries its own view holder (rbac/view-context.ts), empty unless view-as admits one.
  const app: App = (req, res) => withRequestView(() => otel.serve(req, res, (span) => handle(req, res, span)));
  appRoutes.set(app, router.descriptions);
  return app;
}

export { ROLES, roleFromGroups };
