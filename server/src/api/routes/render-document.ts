/** The render API: tools, packages and the document verbs. */
import type { IntentRecord } from '../../render/contract.ts';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AuditEvent } from '../../audit/chain.ts';
import { type BindingResolverDeps, resolveBindingRows } from '../../automation/bindings.ts';
import { callbackUrlAllowed } from '../../automation/callback-policy.ts';
import { BATCH_LIMITS } from '../../automation/discovery.ts';
import { mayRenderTool, mayUseTool, policyErrors } from '../../automation/effective-contract.ts';
import { type AutomationJob, AutomationQueue } from '../../automation/jobs.ts';
import { compileVerb, diffVerb, documentVerb, packageVerb, queryFromInputs, validateVerb } from '../../automation/verbs.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { managedRuleContext, projectRuleOverlay, requestRuleContext } from '../../brand/rules.ts';
import type { BrandService } from '../../brand/service.ts';
import { readCmpBrief } from '../../campaigns/cmp-brief.ts';
import { type CampaignCaller, type CampaignService, registerCampaignRoutes } from '../../campaigns/routes.ts';
import { callerSeesProvider } from '../../catalog/federation.ts';
import type { HostedAssetResult, HostedProviderRef } from '../../catalog/providers/asset-resolver.ts';
import { createProviderFetch } from '../../catalog/providers/egress.ts';
import type { PartnerRightsState } from '../../catalog/rights-mode.ts';
import type { InstanceTool } from '../../catalog/signing.ts';
import { type InstanceConfig, type Secrets, linkKeys } from '../../config/instance.ts';
import { createDataSourceDriver } from '../../data-sources/registry.ts';
import { type ConfigDataSource, dataSourceExposedTo } from '../../data-sources/types.ts';
import type { ConfigDeliveryDestination, DeliveryRecord, DeliveryResultRecord } from '../../delivery/types.ts';
import { credentialActive } from '../../iam/credential-expiry.ts';
import { serviceAccountFor } from '../../iam/service-tokens.ts';
import { openSecret } from '../../lib/crypto.ts';
import { ZipBuilder, safeEntryName } from '../../links/zip.ts';
import { registerLimitsRoute } from '../../observability/limits-route.ts';
import { clientIp } from '../../observability/rate-limit.ts';
import { type ToolOverlay, resolveInputAccess } from '../../policy/overlay.ts';
import type { CompanyContext } from '../../programmes/company-values.ts';
import { effectivePartner, tokenHeld } from '../../programmes/hold.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import { type PreparedRenderApi, registerRenderApi } from '../../render-api/routes.ts';
import type { LoadedSigner } from '../../render/c2pa-signer.ts';
import type { RenderCapabilities } from '../../render/capabilities.ts';
import { type Profile, loadEngine } from '../../render/contract.ts';
import type { RenderAssetGate } from '../../render/host.ts';
import { type RenderDeps, RenderError, type RenderOutput, type RenderRequest, checkDesignRules } from '../../render/pipeline.ts';
import type { ProvenanceIngredient } from '../../render/provenance.ts';
import type { WorkerConfig } from '../../render/worker-client.ts';
import { renderOutputTokens } from '../../renders/output-token.ts';
import { registerRenderRoutes } from '../../renders/routes.ts';
import { RenderRunner } from '../../renders/runner.ts';
import { type RenderRecord, RenderResourceError, type RenderSpec } from '../../renders/types.ts';
import { registerWorkHandoff } from '../../renders/work-handoff.ts';
import type { SetupReport } from '../../setup/checks.ts';
import type { ApiTokenRecord, Store, UserRecord } from '../../store/types.ts';
import { registerTriggerRoutes } from '../../triggers/routes.ts';
import { FORMAT_TYPES, createFileReference, creationRefusal, fileWire, optimizeReport } from '../../uploads/files.ts';
import { UploadReferenceError, readUploadReference, uploadPolicy } from '../../uploads/scoped.ts';
import type { AppDeps } from '../app.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface RenderDocumentRoutesWiring {
  /** The record a render's file carries for its `intent` (render-jobs.ts, which knows what each caller may render). */
  readonly recordIntent: (req: IncomingMessage, render: { toolId: string; inputs?: Record<string, unknown> }, raw: unknown) => Promise<IntentRecord>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly config: InstanceConfig;
  readonly store: Store;
  readonly blobs: BlobStore;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly instanceToolsFor: (groups: string[]) => Promise<Map<string, InstanceTool>>;
  readonly companyOverlayFor: (overlay: ToolOverlay | undefined, toolId: string, groups: string[], company?: { ctx: CompanyContext | null; ambiguous: boolean; }) => Promise<{ overlay: ToolOverlay | undefined; defaults: Record<string, unknown>; bindings?: undefined; } | { overlay: ToolOverlay | undefined; defaults: { [x: string]: unknown; }; bindings: Record<string, string>; }>;
  readonly brand: BrandService;
  readonly router: ReturnType<typeof createRouter>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly setupReport: () => Promise<SetupReport>;
  readonly readToolManifestInputs: (toolId: string) => Promise<Array<Record<string, unknown>> | null>;
  readonly renderCaps: RenderCapabilities;
  readonly automationJobs: AutomationQueue;
  readonly deps: AppDeps;
  readonly renderTool: (deps: RenderDeps, req: RenderRequest, submitter?: UserRecord | null | undefined) => Promise<RenderOutput>;
  readonly resolveProvenance: (refs: string[], scopedGroups?: string[]) => Promise<ProvenanceIngredient[]>;
  readonly instanceCatalogVersion: () => Promise<string>;
  readonly renderWorker: WorkerConfig | undefined;
  readonly getC2paSigner: () => Promise<LoadedSigner | null>;
  readonly hostedAssetResolverFor: (groups: string[]) => ((ref: HostedProviderRef) => Promise<HostedAssetResult | null>);
  readonly renderPrincipal: (user: { groups: string[]; role?: string; } | null | undefined, groups?: string[]) => { role?: string | undefined; groups: string[]; };
  readonly partnerRightsReady: Promise<PartnerRightsState>;
  readonly dataSourcesById: Map<string, ConfigDataSource>;
  readonly dataSourceSecrets: ReadonlyMap<string, string>;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly appNow: () => Date;
  readonly checkWorkOutput: (source: RenderRecord) => Promise<UserRecord>;
  readonly secrets: Secrets;
  readonly renderTokens: ReturnType<typeof renderOutputTokens>;
  readonly chargeRenders: (principal: string, n: number, replay?: () => Promise<boolean>) => Promise<(() => Promise<void>) | undefined>;
  readonly deliveryDestinations: Map<string, ConfigDeliveryDestination>;
  readonly deliverySecrets: ReadonlyMap<string, string>;
  readonly providersReady: Promise<void>;
  readonly configSecrets: Map<string, string>;
  readonly providerFetch: ReturnType<typeof createProviderFetch>;
  readonly runDelivery: (delivery: DeliveryRecord, supplied?: Uint8Array, nowOverride?: string) => Promise<DeliveryRecord>;
  readonly deliveryWire: (delivery: DeliveryRecord, results?: DeliveryResultRecord) => Record<string, unknown>;
  readonly approvalAskingToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | null>;
  readonly renderApi: PreparedRenderApi;
  readonly presentedServiceToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | false | null>;
  readonly automationAssetGate: (caller: { user: { groups: string[]; role?: string; } | null; groups: string[]; }) => Promise<{ assetGate?: RenderAssetGate; }>;
  campaignService: CampaignService | null;
}

export function registerRenderDocumentRoutes(wiring: RenderDocumentRoutesWiring) {
  const { memberOf, serviceAccountOf, config, store, blobs, audit, instanceToolsFor, companyOverlayFor, brand, router, requireAction, setupReport, readToolManifestInputs, renderCaps, automationJobs, deps, renderTool, resolveProvenance, instanceCatalogVersion, renderWorker, getC2paSigner, hostedAssetResolverFor, renderPrincipal, partnerRightsReady, dataSourcesById, dataSourceSecrets, fetchImpl, appNow, checkWorkOutput, secrets, renderTokens, chargeRenders, deliveryDestinations, deliverySecrets, providersReady, configSecrets, providerFetch, runDelivery, deliveryWire, approvalAskingToken, renderApi, presentedServiceToken, automationAssetGate } = wiring;

  // ── render plane (the fourth HostV1 shell) ────────────────────────────────
  // GET /render/<toolId>.<format> - server-side render of a tool via the real
  // engine. `spec` is the toolId + format joined by the LAST dot (toolId has no
  // slashes in v1). Auth: a gated instance requires a member (or a guest on their
  // OWN tool); a member additionally needs the `export.server` action. The query
  // is the shared URL-mode param contract (tool inputs + render controls).
  const renderProfileOf = (user: UserRecord | null): Profile => {
    if (!user) return {};
    const p: Profile = { email: user.email };
    if (user.firstname) p.firstname = user.firstname;
    if (user.lastname) p.lastname = user.lastname;
    if (user.title) p.title = user.title;
    return p;
  };

  const automationCaller = async (req: IncomingMessage): Promise<{ user: UserRecord | null; profile: Profile; principal: string; groups: string[] } | null> => {
    const member = await memberOf(req);
    const service = member ? null : await serviceAccountOf(req);
    const user = member ?? service;
    if (!user && config.policy.defaultAccessMode === 'gated') return null;
    return {
      user,
      profile: member ? renderProfileOf(member) : {},
      principal: member ? `user:${member.id}` : service ? `service:${service.id}` : `guest:${clientIp(req, config.rateLimit.trustedProxyHops)}`,
      groups: user?.groups ?? [],
    };
  };
  /** Reads the caller's own finished automation-input uploads for the document
   *  verbs; an anonymous principal owns none, so its references all fail. */
  const automationUploadReader = (principal: string) => async (ref: unknown): Promise<Uint8Array> =>
    new Uint8Array((await readUploadReference({ store, blobs, policy: uploadPolicy(config) }, ref, principal, 'automation-input')).bytes);
  /** The caller's own file references for the document verbs (uploads/files.ts).
   *  Each use loads the reference again and checks `tool.use` against the
   *  current grants, so a reference deleted, or a right withdrawn, since the
   *  last call is refused; queued work is checked when it runs. An anonymous
   *  caller holds none, so its references all fail like anyone else's. */
  const automationFiles = (caller: { user: UserRecord | null; principal: string }) => {
    const toolUse = async (): Promise<boolean> => !caller.user
      || evaluate({ userId: caller.user.id, groups: caller.user.groups, role: caller.user.role as Role }, 'tool.use', ['*'], await store.listGrants());
    return {
      readFile: async (ref: unknown) => {
        if (!await toolUse()) throw new UploadReferenceError(403, 'FORBIDDEN', 'tool.use required');
        const { upload, bytes } = await readUploadReference({ store, blobs, policy: uploadPolicy(config) }, ref, caller.principal, 'file');
        return { bytes: new Uint8Array(bytes), file: { id: upload.id, checksum: upload.checksum, name: upload.name, contentType: upload.contentType } };
      },
      saveFile: async (output: Uint8Array, made: { source?: { id: string; checksum: string; name: string; contentType: string }; input: Uint8Array; opts?: Record<string, unknown>; stages: string[] }) => {
        const policy = uploadPolicy(config);
        if (!policy.enabled) throw new UploadReferenceError(404, 'NOT_FOUND', 'uploads are off');
        if (!caller.user || caller.user.role === 'guest') throw new UploadReferenceError(403, 'FORBIDDEN', 'keeping a file reference needs a member or a service token');
        if (!await toolUse()) throw new UploadReferenceError(403, 'FORBIDDEN', 'tool.use required');
        if (output.byteLength > policy.maxFileBytes) throw new UploadReferenceError(413, 'UPLOAD_TOO_LARGE', `a file reference can be at most ${policy.maxFileBytes} bytes`);
        // Only a format this instance knows names an output with no source, so
        // no client text of any length becomes the reference's name.
        const asked = typeof made.opts?.format === 'string' ? made.opts.format.toLowerCase() : undefined;
        const format = asked !== undefined && Object.hasOwn(FORMAT_TYPES, asked) ? asked : undefined;
        const contentType = made.source?.contentType ?? (format ? FORMAT_TYPES[format]! : 'application/octet-stream');
        const name = made.source?.name ?? `optimized.${format ?? 'bin'}`;
        const report = optimizeReport({ name, contentType, bytes: made.input }, { name, contentType, bytes: output }, made.opts, made.stages);
        const created = await createFileReference({ store, blobs, policy }, caller.principal, output, {
          name, contentType, role: 'output', ...(made.source ? { derivedFrom: { id: made.source.id, checksum: made.source.checksum } } : {}), report: { by: 'instance', report },
        });
        if (!created.ok) { const [status, code, message] = creationRefusal(created.refusal); throw new UploadReferenceError(status, code, message); }
        await audit(`user:${caller.user.id}`, 'file.create', `file:${created.file.id}`, { size: created.file.size, checksum: created.file.checksum, role: 'output' });
        return fileWire(created.file);
      },
    };
  };
  const automationBody = async (req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> => {
    const body = await readJson(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) { sendError(res, 400, 'INVALID_INPUT', 'JSON object body required'); return null; }
    return body as Record<string, unknown>;
  };
  /** A published rules tool's own files for this caller, or null for a pack tool (plans/82 M2, M7). */
  const publishedToolFiles = (caller: { user: UserRecord | null; groups: string[] }) => async (toolId: string) =>
    caller.user ? (await instanceToolsFor(caller.groups)).get(toolId)?.files ?? null : null;
  // One rule for every automation route and for discovery (automation/effective-contract.ts).
  const automationMayRender = async (caller: NonNullable<Awaited<ReturnType<typeof automationCaller>>>, toolId: string): Promise<boolean> =>
    mayRenderTool(caller.user, toolId, await store.listOverlays(), await store.listGrants(), config.policy.defaultAccessMode,
      !!caller.user && (await instanceToolsFor(caller.groups)).has(toolId));
  const automationMayUse = async (caller: NonNullable<Awaited<ReturnType<typeof automationCaller>>>, toolId: string): Promise<boolean> =>
    mayUseTool(caller.user, toolId, await store.listOverlays(), await store.listGrants(), config.policy.defaultAccessMode,
      !!caller.user && (await instanceToolsFor(caller.groups)).has(toolId));
  // The caller's tool policy, which compile, validate and batch rows check inputs
  // against. For a named tool, design-system choice rules narrow its overlay as
  // the render pipeline does: the named format's rules, or with no format only
  // the rules every format shares, which is what the default schema shows.
  const automationPolicy = async (caller: { groups: string[] }, toolId?: unknown, format?: unknown) => {
    const overlays = new Map(await store.listOverlays());
    if (typeof toolId === 'string') {
      // A partner's company values lock what the overlay binds and locks (plans/82 M3).
      const bound = (await companyOverlayFor(overlays.get(toolId), toolId, caller.groups)).overlay;
      if (bound) overlays.set(toolId, bound);
      const rules = await requestRuleContext(brand.current() ?? await brand.snapshot(), toolId, typeof format === 'string' ? format.toLowerCase() : undefined);
      const projected = rules && projectRuleOverlay(overlays.get(toolId), rules, caller.groups);
      if (projected) overlays.set(toolId, projected);
    }
    return { overlays, groups: caller.groups };
  };
  router.add('GET', '/api/v1/system/setup/tools/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'instance.config'); if (!user) return;
    const toolId = ctx.params.id!;
    const report = await setupReport();
    if (!report.pack.tools.some(tool => tool.id === toolId && tool.valid)) return sendError(res, 404, 'TOOL_UNAVAILABLE', 'Choose a compatible tool from the installed pack.');
    const caller = { user, principal: `user:${user.id}`, groups: user.groups, profile: renderProfileOf(user) };
    if (!(await automationMayRender(caller, toolId))) return sendError(res, 403, 'FORBIDDEN', 'tool.use and export.server are required for this sample.');
    const engine = await loadEngine();
    const tool = await engine.loadTool(toolId, file => readFile(join(config.instance.pack, 'tools', file), 'utf8'));
    const original = (await store.listOverlays()).get(toolId);
    const formats = report.pack.tools.find(tool => tool.id === toolId)!.serverFormats.filter(format =>
      ['svg', 'png', 'jpg'].includes(format) && (!original?.enforce?.formats || original.enforce.formats.some(value => (value === 'jpeg' ? 'jpg' : value) === format)));
    const format = ctx.url.searchParams.get('format') ?? formats[0] ?? 'svg';
    if (ctx.url.searchParams.has('format') && !formats.includes(format)) return sendError(res, 422, 'FORMAT_UNAVAILABLE', 'Choose a governed checked format for this tool.');
    const rules = await managedRuleContext(brand.current()!, toolId, format);
    const overlay = rules ? projectRuleOverlay(original, rules, user.groups) : original;
    const values = engine.buildInputModel(tool.manifest, { profile: caller.profile, initial: {} });
    const inputs = (await readToolManifestInputs(toolId) ?? []).flatMap(input => {
      const access = resolveInputAccess(overlay, String(input.id), user.groups);
      if (access.level === 'hidden') return [];
      return [{ ...input, value: access.level === 'locked' ? access.value : values.find(value => value.id === input.id)?.value,
        access: access.level, ...(access.allow ? { allow: access.allow } : {}), ...(access.reason ? { reason: access.reason } : {}) }];
    });
    const declared = tool.manifest.render as { width?: number; height?: number; unit?: string };
    const expectedDimensions = !declared.unit || declared.unit === 'px' ? {
      widthPx: declared.width ?? null, heightPx: declared.height ?? null,
    } : { widthPx: null, heightPx: null };
    sendJson(res, 200, { toolId, inputs, formats, format, expectedDimensions }, { 'cache-control': 'no-store' });
  });
  // Durable resources store identity references, never a session/token or a
  // captured permission decision. Each attempt resolves the current account.
  const currentRenderCaller = async (principal: string, request: RenderSpec) => {
    let user: UserRecord | null = null;
    let member = false;
    if (principal.startsWith('user:')) {
      user = await effectivePartner(store, await store.getUser(principal.slice(5)));
      member = true;
    } else if (principal.startsWith('service:svc_')) {
      const id = principal.slice('service:svc_'.length);
      const token = await store.getApiToken(id);
      if (token && credentialActive(token, config.policy.serviceTokens.allowLegacyUnbounded) && !await tokenHeld(store, token)) user = serviceAccountFor(token);
    }
    if (!user || user.disabledAt) throw new RenderResourceError('PRINCIPAL_UNAVAILABLE', 403, 'render owner is no longer active');
    const caller = { user, principal, groups: user.groups, profile: member ? renderProfileOf(user) : {} };
    if (!(await automationMayRender(caller, request.toolId))) throw new RenderResourceError('FORBIDDEN', 403, 'tool.use and export.server are required');
    return caller;
  };
  const validateRenderRequest = async (principal: string, request: RenderSpec): Promise<void> => {
    const caller = await currentRenderCaller(principal, request);
    if (!renderCaps.formats.includes(request.format)) throw new RenderResourceError('FORMAT_UNSUPPORTED', 422, 'this deployment cannot render the requested format');
    // A published rules tool (plans/82 M2) is validated from its own files, built for
    // this caller's feed, and under its own rules, as its render will be.
    const own = (await instanceToolsFor(caller.groups)).get(request.toolId)?.files ?? null;
    try {
      // The designer's rules first, so a fixed or ruled-out input is named with its own code.
      if (own) {
        const engine = await loadEngine();
        const tool = await engine.loadTool(request.toolId, async (path: string) => {
          const file = own.get(path.slice(path.indexOf('/') + 1));
          if (!file) throw Object.assign(new Error(`no such file: ${path}`), { code: 'ENOENT' });
          return file.toString('utf8');
        });
        await checkDesignRules(engine, tool, queryFromInputs(request.inputs), request.format);
      }
      const result = await validateVerb({ pack: config.instance.pack, profile: caller.profile, ...(own ? { toolFiles: async () => own } : {}) }, { toolId: request.toolId, inputs: request.inputs }) as { ok: boolean };
      if (!result.ok) throw new RenderResourceError('INPUT_VALIDATION_FAILED', 422, 'inputs do not satisfy the tool schema');
    } catch (e) {
      if (e instanceof RenderResourceError) throw e;
      if (e instanceof RenderError) {
        const v = e.violations?.[0];
        throw new RenderResourceError(e.code, e.status, e.message, v ? { input: v.param } : undefined);
      }
      throw new RenderResourceError('TOOL_UNAVAILABLE', 422, 'tool could not be loaded for validation');
    }
  };
  const durableRenders = new RenderRunner({
    store, blobs,
    onSettled: () => automationJobs.sendCallbacks(),
    ...(deps.backgroundPollMs !== undefined ? { pollMs: deps.backgroundPollMs } : {}),
    ...(deps.renderConcurrency !== undefined ? { concurrency: deps.renderConcurrency } : {}),
    execute: async (record, signal) => brand.run(async () => {
      const caller = await currentRenderCaller(record.principal, record.request);
      await validateRenderRequest(record.principal, record.request);
      signal.throwIfAborted();
      const result = await renderTool({ config, captureEvidence: true, resolveProvenance, instanceCatalogVersion, worker: renderWorker,
        signer: await getC2paSigner(), hostedResolver: hostedAssetResolverFor(caller.groups) }, {
        signal, toolId: record.request.toolId, format: record.request.format, query: queryFromInputs(record.request.inputs),
        verification: record.request.verification,
        production: record.request.production,
        ...(record.request.intent ? { intent: record.request.intent } : {}),
        principal: renderPrincipal(caller.user, caller.groups), profile: caller.profile, overlays: await store.listOverlays(),
      }, caller.user);
      signal.throwIfAborted();
      await currentRenderCaller(record.principal, record.request);
      return result;
    }),
  });
  // Every limit Work enforces, with its value and source, for the Limits and quotas panel (plans/82 M7).
  registerLimitsRoute(router, {
    requireAction, config,
    partnerRightsMode: async () => (await partnerRightsReady).mode,
    runner: () => ({ concurrency: durableRenders.concurrency, leaseMs: durableRenders.leaseMs, timeoutMs: durableRenders.timeoutMs }),
  });
  const bindingResolverFor = (groups: string[]): BindingResolverDeps => ({
    resolveAsset: hostedAssetResolverFor(groups),
    resolveDataSource: async (provider, sourceId, target, query) => {
      const ds = dataSourcesById.get(sourceId);
      if (!ds || !dataSourceExposedTo(ds, groups)) return null;
      const expectedKind = provider === 'sheets' ? 'google-sheets' : 'airtable';
      if (ds.kind !== expectedKind) return null;
      const driver = createDataSourceDriver(ds, dataSourceSecrets.get(ds.id), fetchImpl);
      return driver.readRows(target, query);
    },
    now: appNow,
  });

  const durable = registerRenderRoutes(router, {
    store, blobs,
    intentRecord: (req, render, raw) => wiring.recordIntent(req, render, raw),
    authenticate: async (req) => {
      const caller = await automationCaller(req);
      return caller?.user ? caller.principal : null;
    },
    authorize: async (principal, request) => { await currentRenderCaller(principal, request); },
    checkWorkOutput,
    validate: validateRenderRequest,
    ...(deps.onRenderRunner ? { kick: () => durableRenders.kick(), cancel: (id: string) => durableRenders.cancel(id) } : {}),
    audit: async (principal, action, id, facts) => { await audit(principal, action, `${id.startsWith('rbt_') ? 'render-batch' : 'render'}:${id}`, facts); },
    callbackAllowed: (url) => !!secrets.webhook && callbackUrlAllowed(config, url),
    callbacksChanged: () => automationJobs.sendCallbacks(),
    resolveBinding: async (principal, request, binding) => {
      const caller = await currentRenderCaller(principal, request);
      return resolveBindingRows(binding, bindingResolverFor(caller.groups));
    },
    outputTokenPrincipal: renderTokens.principal,
    chargeRenders,
  });
  registerWorkHandoff(router, {
    store, durable, memberOf, authorize: checkWorkOutput, now: appNow,
    destinations: deliveryDestinations, configured: id => deliverySecrets.has(id),
    audit: async (actor, action, id) => { await audit(actor, action, 'render:' + id, {}); },
    runner: !!deps.onRenderRunner, enabled: () => process.env.LW_WORK_DELEGATION !== 'off',
    concurrency: durableRenders.concurrency,
    instance: config.instance.name, retentionDays: config.policy.retention.renderOutputDays,
  });
  deps.onRenderRunner?.(durableRenders);

  const resolveActivePrincipal = async (principal: string): Promise<CampaignCaller | null> => {
    if (principal.startsWith('user:')) {
      const user = await effectivePartner(store, await store.getUser(principal.slice(5)));
      if (!user || user.disabledAt) return null;
      return { user, principal, groups: user.groups };
    }
    if (principal.startsWith('service:svc_')) {
      const id = principal.slice('service:svc_'.length);
      const token = await store.getApiToken(id);
      if (!token || !credentialActive(token, config.policy.serviceTokens.allowLegacyUnbounded) || await tokenHeld(store, token)) return null;
      const user = serviceAccountFor(token);
      return { user, principal, groups: user.groups };
    }
    return null;
  };

  wiring.campaignService = registerCampaignRoutes(router, {
    store,
    blobs,
    baseUrl: config.instance.baseUrl,
    maxDeliveryBytes: config.delivery.maxBytes,
    linkSecret: secrets.link,
    linkVerifySecrets: linkKeys(secrets),
    authenticate: async (req) => {
      const caller = await automationCaller(req);
      return caller?.user ? { user: caller.user, principal: caller.principal, groups: caller.groups } : null;
    },
    resolveCallerByPrincipal: resolveActivePrincipal,
    durableRenders: durable,
    bindingResolverFor,
    readCmpBrief: async (ref, groups) => {
      await providersReady;
      if (ref.destinationId) {
        const dest = deliveryDestinations.get(ref.destinationId);
        if (!dest || dest.kind !== 'optimizely-cmp' || dest.enabled !== true) {
          throw new Error('optimizely-cmp delivery destination is not available');
        }
        return readCmpBrief({
          providerId: `dest:${dest.id}`,
          baseUrl: typeof dest.options.baseUrl === 'string' ? dest.options.baseUrl : undefined,
          tokenUrl: typeof dest.options.tokenUrl === 'string' ? dest.options.tokenUrl : undefined,
          secret: deliverySecrets.get(dest.id),
          campaignId: ref.campaignId,
          taskId: ref.taskId,
          fetchImpl,
          now: appNow,
        });
      }
      const providers = await store.listProviders({ includeFragment: false });
      const cmpProv = ref.providerId
        ? providers.find((p) => p.id === ref.providerId && p.kind === 'optimizely-cmp')
        : providers.find((p) => p.kind === 'optimizely-cmp' && p.enabled);
      if (cmpProv && cmpProv.enabled && callerSeesProvider(cmpProv, groups)) {
        const secret = cmpProv.managedBy === 'config'
          ? configSecrets.get(cmpProv.id)
          : cmpProv.credentialCiphertext && secrets.credential
            ? openSecret(cmpProv.credentialCiphertext, secrets.credential, `provider:${cmpProv.id}`)
            : undefined;
        return readCmpBrief({
          providerId: cmpProv.id,
          baseUrl: typeof cmpProv.options?.baseUrl === 'string' ? cmpProv.options.baseUrl : undefined,
          tokenUrl: typeof cmpProv.options?.tokenUrl === 'string' ? cmpProv.options.tokenUrl : undefined,
          secret,
          campaignId: ref.campaignId,
          taskId: ref.taskId,
          fetchImpl: providerFetch,
          now: appNow,
        });
      }
      const fallbackDest = [...deliveryDestinations.values()].find((d) => d.kind === 'optimizely-cmp' && d.enabled === true);
      if (fallbackDest) {
        return readCmpBrief({
          providerId: `dest:${fallbackDest.id}`,
          baseUrl: typeof fallbackDest.options.baseUrl === 'string' ? fallbackDest.options.baseUrl : undefined,
          tokenUrl: typeof fallbackDest.options.tokenUrl === 'string' ? fallbackDest.options.tokenUrl : undefined,
          secret: deliverySecrets.get(fallbackDest.id),
          campaignId: ref.campaignId,
          taskId: ref.taskId,
          fetchImpl,
          now: appNow,
        });
      }
      throw new Error('no enabled optimizely-cmp provider or destination is available');
    },
    declaredToolInputIds: async (toolId) => {
      const list = await readToolManifestInputs(toolId);
      return list ? new Set(list.map((i) => String(i.id))) : null;
    },
    destinations: deliveryDestinations,
    destinationSecrets: deliverySecrets,
    runDelivery,
    deliveryWire,
    approvalAskingToken: (req) => approvalAskingToken(req),
    audit: async (principal, action, subject, facts) => { await audit(principal, action, subject, facts); },
    now: appNow,
  });

  registerTriggerRoutes(router, {
    store,
    masterSecret: secrets.credential ?? secrets.session,
    requireAdmin: (req, res) => requireAction(req, res, 'policy.edit'),
    verifyBoundPrincipal: async (principal, actor) => {
      if (principal !== `user:${actor.id}` && actor.role !== 'owner') {
        return { ok: false, status: 403, code: 'FORBIDDEN', message: 'only an owner may bind a trigger to another principal' };
      }
      const resolved = await resolveActivePrincipal(principal);
      if (!resolved) {
        return { ok: false, status: 400, code: 'INVALID_PRINCIPAL', message: 'bound principal does not exist or is inactive' };
      }
      return { ok: true };
    },
    authorizePrincipalRender: async (principal, request) => { await currentRenderCaller(principal, request); },
    validatePrincipalRender: validateRenderRequest,
    resolveBindingForPrincipal: async (principal, request, binding) => {
      const caller = await currentRenderCaller(principal, request);
      return resolveBindingRows(binding, bindingResolverFor(caller.groups));
    },
    chargeRenders,
    ...(deps.onRenderRunner ? { kickRenders: () => durableRenders.kick() } : {}),
    durableRenders: durable,
    campaigns: wiring.campaignService,
    audit: async (principal, action, subject, facts) => { await audit(principal, action, subject, facts); },
    now: appNow,
  });
  registerRenderApi(router, {
    prepared: renderApi, config: config.renderApi, baseUrl: config.instance.baseUrl, store, blobs,
    tokenPrincipal: async (req) => { const token = await presentedServiceToken(req); return token ? `service:${token.user.id}` : null; },
    adminMay: async (req) => {
      const member = await memberOf(req);
      return !!member && evaluate({ userId: member.id, groups: member.groups, role: member.role as Role }, 'instance.config', ['*'], await store.listGrants());
    },
    submit: durable.submit,
    chargeRenders: (principal, n) => chargeRenders(principal, n),
    authorize: async (principal, request) => { await currentRenderCaller(principal, request); },
    validate: validateRenderRequest,
    callbackAllowed: (url) => !!secrets.webhook && callbackUrlAllowed(config, url),
    policyProblems: async (principal, toolId, inputs, format) => {
      const caller = await currentRenderCaller(principal, { toolId } as RenderSpec);
      const { overlays, groups } = await automationPolicy(caller, toolId, format);
      return policyErrors(inputs, overlays.get(toolId), groups);
    },
    cancel: (id) => durableRenders.cancel(id),
    audit: async (principal, action, subject, facts) => { await audit(principal, action, subject, facts); },
    renderEpoch: async () => `${brand.current()?.revision ?? 0}:${await instanceCatalogVersion()}`,
  });

  const requireAutomationTools = async (
    res: ServerResponse,
    caller: NonNullable<Awaited<ReturnType<typeof automationCaller>>>,
    ...values: unknown[]
  ): Promise<boolean> => {
    const ids = new Set<string>();
    for (const value of values) {
      if (value && typeof value === 'object' && typeof (value as { toolId?: unknown }).toolId === 'string') ids.add((value as { toolId: string }).toolId);
    }
    for (const id of ids) {
      if (!(await automationMayUse(caller, id))) {
        sendError(res, 403, 'FORBIDDEN', 'tool.use required');
        return false;
      }
    }
    return true;
  };
  // Reconstruct execution from stored requests after a restart, and re-check the
  // live identity/grants. An old group's permissions are never a durable credential.
  const executeDurableAutomation = async (job: AutomationJob, signal: AbortSignal) => {
    signal.throwIfAborted();
    let user: UserRecord | null = null;
    if (job.principal.startsWith('user:')) user = await effectivePartner(store, await store.getUser(job.principal.slice(5)));
    else if (job.principal.startsWith('service:svc_')) {
      const token = await store.getApiToken(job.principal.slice(12));
      if (token && credentialActive(token, config.policy.serviceTokens.allowLegacyUnbounded) && !await tokenHeld(store, token)) user = serviceAccountFor(token);
    }
    const guest = job.principal.startsWith('guest:') && config.policy.defaultAccessMode === 'open';
    if ((!user && !guest) || user?.disabledAt) throw new Error('The job principal is no longer authorized.');
    const caller = { user, profile: job.principal.startsWith('user:') && user ? renderProfileOf(user) : {}, principal: job.principal, groups: user?.groups ?? [] };
    const body = job.request;
    for (const value of [body, body.document, body.a, body.b]) {
      const id = value && typeof value === 'object' ? (value as { toolId?: unknown }).toolId : undefined;
      if (typeof id === 'string' && !await automationMayUse(caller, id)) throw new Error('tool.use is no longer granted.');
    }
    // Compile, validate and package read this policy. Batch rows render through the
    // pipeline, which applies the rules for the batch format itself.
    const governed = ['compile', 'validate', 'package'].includes(job.verb) ? body.toolId : undefined;
    const context = { pack: config.instance.pack, profile: caller.profile, toolFiles: publishedToolFiles(caller), hostedResolver: hostedAssetResolverFor(caller.groups), readUpload: automationUploadReader(caller.principal), ...automationFiles(caller), policy: await automationPolicy(caller, governed, body.format), ...await automationAssetGate(caller) };
    if (job.verb === 'batch') {
      if (typeof body.toolId !== 'string' || !await automationMayRender(caller, body.toolId)) throw new Error('export.server required.');
      const record = job;
      const rows = body.rows as Array<Record<string, unknown>>;
      if (!Array.isArray(rows) || !rows.length || rows.length > BATCH_LIMITS.rows) throw new Error('Durable batches need 1–200 snapshotted rows.');
      const zip = new ZipBuilder(); const used = new Set<string>(); const chunks: Buffer[] = [];
      const manifest: { toolId: string; format: string; total: number; succeeded: number; failed: number; rows: Array<{ index: number; name?: string; error?: string }> } = { toolId: body.toolId as string, format: body.format as string, total: rows.length, succeeded: 0, failed: 0, rows: [] };
      const retries = Math.max(0, Math.min(BATCH_LIMITS.retries, Number(body.retries ?? 0) || 0));
      const concurrency = Math.max(1, Math.min(BATCH_LIMITS.concurrency, Math.trunc(Number(body.concurrency ?? 1) || 1)));
      const overlays = await store.listOverlays();
      const outcomes: Array<{ result?: Awaited<ReturnType<typeof renderTool>>; error?: unknown }> = new Array(rows.length);
      let retainedBytes = 0;
      let next = 0; let done = 0; let stop = false;
      record.progress = { done: 0, total: rows.length };
      const renderRows = async (): Promise<void> => {
        while (!stop) {
          signal.throwIfAborted();
          const index = next++;
          if (index >= rows.length) return;
          let result: Awaited<ReturnType<typeof renderTool>> | null = null; let error: unknown;
          for (let attempt = 0; attempt <= retries && !result; attempt++) {
            try { result = await renderTool({ config, resolveProvenance, instanceCatalogVersion, worker: renderWorker, signer: await getC2paSigner(), hostedResolver: hostedAssetResolverFor(caller.groups) }, { toolId: body.toolId as string, format: body.format as string, query: queryFromInputs(rows[index]!), principal: renderPrincipal(caller.user, caller.groups), profile: caller.profile, overlays }, caller.user); }
            catch (caught) { error = caught; }
          }
          if (result) { retainedBytes += result.bytes.byteLength; if (retainedBytes > 128 * 1024 * 1024) throw new Error('Batch output exceeds 128 MB. Split the batch.'); }
          signal.throwIfAborted();
          outcomes[index] = result ? { result } : { error };
          done++;
          record.progress = { done, total: rows.length };
          await automationJobs.save(record);
          if (!result && body.keepGoing !== true) stop = true;
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, () => renderRows()));
      if (stop) throw outcomes.find((outcome) => outcome?.error)?.error ?? new Error('batch row failed');
      for (let index = 0; index < outcomes.length; index++) {
        const { result, error } = outcomes[index] ?? {};
        if (result) {
          const name = safeEntryName(`${String(body.name ?? body.toolId)}-${index + 1}.${body.format}`, used);
          chunks.push(zip.add(name, Buffer.from(result.bytes))); manifest.succeeded++; manifest.rows.push({ index, name });
        } else {
          const message = error instanceof Error ? error.message : String(error); manifest.failed++; manifest.rows.push({ index, error: message });
        }
      }
      chunks.push(zip.add('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2))));
      chunks.push(zip.end());
      return { mime: 'application/zip', bytes: Buffer.concat(chunks) };
    }
    if (job.verb === 'render') {
      if (typeof body.toolId !== 'string' || typeof body.format !== 'string' || !await automationMayRender(caller, body.toolId)) throw new Error('export.server required.');
      const rendered = await renderTool({ config, resolveProvenance, instanceCatalogVersion, worker: renderWorker, signer: await getC2paSigner(), hostedResolver: context.hostedResolver }, {
        toolId: body.toolId, format: body.format, query: queryFromInputs((body.inputs ?? {}) as Record<string, unknown>), principal: renderPrincipal(caller.user, caller.groups), profile: caller.profile, overlays: await store.listOverlays(),
      }, caller.user);
      signal.throwIfAborted(); return { mime: rendered.mime, bytes: rendered.bytes };
    }
    if (job.verb === 'package') {
      const document = body.document ?? (await compileVerb(context, body as unknown as Parameters<typeof compileVerb>[1]) as { document: unknown }).document;
      const packed = await packageVerb(document); signal.throwIfAborted();
      return { mime: 'application/vnd.lolly+zip', bytes: packed.bytes };
    }
    const value = job.verb === 'compile' ? await compileVerb(context, body as unknown as Parameters<typeof compileVerb>[1])
      : job.verb === 'validate' ? await validateVerb(context, body)
      : job.verb === 'diff' ? await diffVerb(body.a, body.b)
      : await documentVerb(context, job.verb as 'inspect' | 'measure' | 'optimize', body as unknown as Parameters<typeof documentVerb>[2]);
    signal.throwIfAborted(); return { mime: 'application/json', bytes: new TextEncoder().encode(JSON.stringify(value)) };
  };
  automationJobs.enableDurable(Object.fromEntries(['compile', 'validate', 'inspect', 'diff', 'measure', 'optimize', 'package', 'render', 'batch'].map(verb => [verb, executeDurableAutomation])));

  const enqueueAutomation = async (
    res: ServerResponse,
    caller: NonNullable<Awaited<ReturnType<typeof automationCaller>>>,
    verb: string,
    body: Record<string, unknown>,
    run: Parameters<AutomationQueue['create']>[3],
    idempotencyKey?: string,
  ): Promise<Awaited<ReturnType<AutomationQueue['create']>> | null> => {
    try { return await automationJobs.create(caller.principal, verb, body, run, idempotencyKey); }
    catch (e) {
      if ((e as Error).message === 'IDEMPOTENCY_KEY_REUSED') {
        sendError(res, 409, 'IDEMPOTENCY_KEY_REUSED', 'this Idempotency-Key was already used for a different request');
        return null;
      }
      throw e;
    }
  };
  return { automationMayUse, currentRenderCaller, renderProfileOf, automationCaller, automationBody, requireAutomationTools, publishedToolFiles, automationUploadReader, automationFiles, automationPolicy, enqueueAutomation, automationMayRender, bindingResolverFor, executeDurableAutomation };
}
