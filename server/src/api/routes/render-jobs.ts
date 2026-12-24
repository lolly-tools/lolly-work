/** Render jobs, branded services and packages. */
import { RenderResourceError } from '../../renders/types.ts';
import { cachePolicy } from '@lolly-tools/core/delivery-v1';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { approvalArtifactPolicy } from '../../approvals/export-review.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { type BindingResolverDeps, type DataBinding, resolveBindingRows } from '../../automation/bindings.ts';
import { type ContextSkill, registerContextRoutes } from '../../automation/context-routes.ts';
import { BATCH_LIMITS, type DiscoveryDeps, createWorkerProbe, registerDiscoveryRoutes } from '../../automation/discovery.ts';
import { PolicyRefusal } from '../../automation/effective-contract.ts';
import { IntentRefusal, intentRecordForRender, registerIntentRoutes, templateDrawable } from '../../automation/intents.ts';
import { type AutomationJob, AutomationQueue } from '../../automation/jobs.ts';
import { registerOrgMcp } from '../../automation/org-mcp.ts';
import { compileVerb, diffVerb, documentVerb, packageVerb, queryFromInputs, validateVerb } from '../../automation/verbs.ts';
import { type BlobStore, readBlobBody } from '../../blobs/types.ts';
import { servedType as brandPageFileType } from '../../brand-pages/manifest.ts';
import { createBrandPages } from '../../brand-pages/routes.ts';
import { brandPagesConfig } from '../../brand-pages/types.ts';
import { createBrandEdits } from '../../brand/edit-routes.ts';
import { requestRuleContext } from '../../brand/rules.ts';
import type { BrandService } from '../../brand/service.ts';
import { registerBrandedServiceRoutes } from '../../branded-services/routes.ts';
import { INST_PREFIX, submissionServable } from '../../catalog/instance-assets.ts';
import type { AssetState } from '../../catalog/lifecycle.ts';
import type { HostedAssetResult, HostedProviderRef } from '../../catalog/providers/asset-resolver.ts';
import type { ProviderRecord } from '../../catalog/providers/types.ts';
import { AssetScanBoundExceeded } from '../../catalog/rights.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import type { InstanceTool } from '../../catalog/signing.ts';
import { type RenderTemplate, templateRetired } from '../../catalog/templates.ts';
import { headVersionOf } from '../../catalog/versions.ts';
import { type InstanceConfig, linkKeys } from '../../config/instance.ts';
import type { Principal } from '../../iam/sessions.ts';
import { TokenLimitRefusal, createTokenLimits, limitsSentence, sendTokenLimitRefusal } from '../../iam/token-limits.ts';
import { verifyToken } from '../../iam/tokens.ts';
import { sha256Hex } from '../../lib/crypto.ts';
import { type ToolOverlay, resolveInputAccess, toolVisibleWithGrants } from '../../policy/overlay.ts';
import { type CompanyContext, planBindings } from '../../programmes/company-values.ts';
import { readCompanyKit } from '../../programmes/kit.ts';
import type { TemplatesOnly } from '../../programmes/templates-only.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import type { LoadedSigner } from '../../render/c2pa-signer.ts';
import type { RenderCapabilities } from '../../render/capabilities.ts';
import { type Profile, loadEngine } from '../../render/contract.ts';
import { AssetHeldError, type RenderAssetGate } from '../../render/host.ts';
import { type RenderDeps, RenderError, type RenderOutput, type RenderRequest } from '../../render/pipeline.ts';
import type { ProvenanceDoc, ProvenanceIngredient } from '../../render/provenance.ts';
import { ToolLoadRefusal, withoutServerPaths } from '../../render/tool-load.ts';
import type { WorkerConfig } from '../../render/worker-client.ts';
import type { ApiTokenRecord, Store, UserRecord } from '../../store/types.ts';
import type { FileOperation, UnavailableOperation } from '../../uploads/files.ts';
import { type FileRole, UploadReferenceError, uploadPolicy } from '../../uploads/scoped.ts';
import type { AppDeps } from '../app.ts';
import { INERT_BYTE_HEADERS, canonicalRenderQuery, matchesEtag } from '../file-delivery.ts';
import { createRouter, sendError, sendJson, setDeliveryClass } from '../router.ts';
import { JOB_TOKEN_HEADER, QUERY_CREDENTIAL_DEPRECATION, sendPolicyRefusal, type ProviderReach } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface RenderJobRoutesWiring {
  readonly tokenLimits: ReturnType<typeof createTokenLimits>;
  readonly automationJobs: AutomationQueue;
  readonly automationCaller: (req: IncomingMessage) => Promise<{ user: UserRecord | null; profile: Profile; principal: string; groups: string[]; } | null>;
  readonly store: Store;
  readonly config: InstanceConfig;
  readonly brand: BrandService;
  readonly servedIndex: ServedIndexer;
  readonly instanceCatalogVersion: () => Promise<string>;
  readonly companyOverlayFor: (overlay: ToolOverlay | undefined, toolId: string, groups: string[], company?: { ctx: CompanyContext | null; ambiguous: boolean; }) => Promise<{ overlay: ToolOverlay | undefined; defaults: Record<string, unknown>; bindings?: undefined; } | { overlay: ToolOverlay | undefined; defaults: { [x: string]: unknown; }; bindings: Record<string, string>; }>;
  readonly licenceAssetGate: (groups: string[], role?: string) => Promise<{ allows(id: string): boolean; catalogIds: ReadonlySet<string>; revision: string; } | null>;
  readonly publishedTemplateFor: (groups: string[], id: string) => Promise<RenderTemplate | null>;
  readonly companyContextFor: (groups: string[], publishedTo?: string[]) => Promise<{ ctx: CompanyContext | null; ambiguous: boolean; }>;
  readonly templatesOnlyOf: (groups: string[], role?: string) => Promise<TemplatesOnly>;
  readonly renderCaps: RenderCapabilities;
  readonly getC2paSigner: () => Promise<LoadedSigner | null>;
  readonly renderWorker: WorkerConfig | undefined;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly deps: AppDeps;
  readonly presentedServiceToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | false | null>;
  readonly instanceToolsFor: (groups: string[]) => Promise<Map<string, InstanceTool>>;
  readonly providersReady: Promise<void>;
  readonly providerReach: (rec: ProviderRecord, groups: string[]) => Promise<ProviderReach>;
  readonly configuredAssetOrigins: string[];
  readonly router: ReturnType<typeof createRouter>;
  readonly brandPages: ReturnType<typeof createBrandPages>;
  readonly serveShell: ((req: IncomingMessage, res: ServerResponse, rel: string) => Promise<void>) | null;
  readonly brandEdits: ReturnType<typeof createBrandEdits>;
  readonly appNow: () => Date;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly feedHolds: (groups: string[], rawId: string) => Promise<boolean>;
  readonly catalogBytesGate: (govId: string, useWindow: boolean) => Promise<{ state: AssetState; blocked: boolean; }>;
  readonly blobs: BlobStore;
  readonly kitVisible: (groups: string[], assetId: string) => Promise<boolean>;
  readonly automationBody: (req: IncomingMessage, res: ServerResponse) => Promise<Record<string, unknown> | null>;
  readonly requireAutomationTools: (res: ServerResponse, caller: NonNullable<Awaited<ReturnType<(req: IncomingMessage) => Promise<{ user: UserRecord | null; profile: Profile; principal: string; groups: string[]; } | null>>>>, ...values: unknown[]) => Promise<boolean>;
  readonly hostedAssetResolverFor: (groups: string[]) => ((ref: HostedProviderRef) => Promise<HostedAssetResult | null>);
  readonly publishedToolFiles: (caller: { user: UserRecord | null; groups: string[]; }) => (toolId: string) => Promise<ReadonlyMap<string, Buffer<ArrayBufferLike>> | null>;
  readonly automationUploadReader: (principal: string) => (ref: unknown) => Promise<Uint8Array>;
  readonly automationFiles: (caller: { user: UserRecord | null; principal: string; }) => { readFile: (ref: unknown) => Promise<{ bytes: Uint8Array<ArrayBuffer>; file: { id: string; checksum: string; name: string; contentType: string; }; }>; saveFile: (output: Uint8Array, made: { source?: { id: string; checksum: string; name: string; contentType: string; }; input: Uint8Array; opts?: Record<string, unknown>; stages: string[]; }) => Promise<{ operations: FileOperation[]; unavailable: UnavailableOperation[]; id: string; name: string; contentType: string; size: number; checksum: string; role: FileRole; derivedFrom: { id: string; checksum: string; } | null; reportedBy: 'owner' | 'instance' | null; createdAt: string; expiresAt: string; }>; };
  readonly automationPolicy: (caller: { groups: string[]; }, toolId?: unknown, format?: unknown) => Promise<{ overlays: Map<string, ToolOverlay>; groups: string[]; }>;
  readonly automationAssetGate: (caller: { user: { groups: string[]; role?: string; } | null; groups: string[]; }) => Promise<{ assetGate?: RenderAssetGate; }>;
  readonly enqueueAutomation: (res: ServerResponse, caller: NonNullable<Awaited<ReturnType<(req: IncomingMessage) => Promise<{ user: UserRecord | null; profile: Profile; principal: string; groups: string[]; } | null>>>>, verb: string, body: Record<string, unknown>, run: Parameters<AutomationQueue['create']>[3], idempotencyKey?: string) => Promise<Awaited<ReturnType<AutomationQueue['create']>> | null>;
  readonly automationWire: (job: AutomationJob) => Record<string, unknown>;
  readonly automationMayRender: (caller: NonNullable<Awaited<ReturnType<(req: IncomingMessage) => Promise<{ user: UserRecord | null; profile: Profile; principal: string; groups: string[]; } | null>>>>, toolId: string) => Promise<boolean>;
  readonly renderTool: (deps: RenderDeps, req: RenderRequest, submitter?: UserRecord | null | undefined) => Promise<RenderOutput>;
  readonly resolveProvenance: (refs: string[], scopedGroups?: string[]) => Promise<ProvenanceIngredient[]>;
  readonly renderPrincipal: (user: { groups: string[]; role?: string; } | null | undefined, groups?: string[]) => { role?: string | undefined; groups: string[]; };
  readonly bindingResolverFor: (groups: string[]) => BindingResolverDeps;
  readonly executeDurableAutomation: (job: AutomationJob, signal: AbortSignal) => Promise<{ mime: string; bytes: Buffer<ArrayBuffer>; } | { mime: string; bytes: Uint8Array<ArrayBufferLike>; }>;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly principalOf: (req: IncomingMessage) => Promise<Principal | null>;
  readonly automationMayUse: (caller: NonNullable<Awaited<ReturnType<(req: IncomingMessage) => Promise<{ user: UserRecord | null; profile: Profile; principal: string; groups: string[]; } | null>>>>, toolId: string) => Promise<boolean>;
  readonly renderProfileOf: (user: UserRecord | null) => Profile;
  readonly provenanceHeader: (doc: ProvenanceDoc | undefined) => Record<string, string>;
  readonly partnerBrandRevision: () => string;
}

export function registerRenderJobRoutes(wiring: RenderJobRoutesWiring) {
  const { tokenLimits, automationJobs, automationCaller, store, config, brand, servedIndex, instanceCatalogVersion, companyOverlayFor, licenceAssetGate, publishedTemplateFor, companyContextFor, templatesOnlyOf, renderCaps, getC2paSigner, renderWorker, fetchImpl, deps, presentedServiceToken, instanceToolsFor, providersReady, providerReach, configuredAssetOrigins, router, brandPages, serveShell, brandEdits, appNow, memberOf, serviceAccountOf, audit, feedHolds, catalogBytesGate, blobs, kitVisible, automationBody, requireAutomationTools, hostedAssetResolverFor, publishedToolFiles, automationUploadReader, automationFiles, automationPolicy, automationAssetGate, enqueueAutomation, automationWire, automationMayRender, renderTool, resolveProvenance, renderPrincipal, bindingResolverFor, executeDurableAutomation, linkVerify, principalOf, automationMayUse, renderProfileOf, provenanceHeader } = wiring;

  /** Count renders on the job routes against a token's budget. False means the
   *  refusal was sent; a keyed replay of an existing job counts nothing. */
  const chargeAutomation = async (res: ServerResponse, principal: string, n: number, idempotencyKey?: string): Promise<(() => Promise<void>) | undefined | false> => {
    try {
      return await tokenLimits.chargeRenders(principal, n, idempotencyKey === undefined ? undefined : async () => !!(await automationJobs.findByKey(principal, idempotencyKey)));
    } catch (error) {
      if (!(error instanceof TokenLimitRefusal)) throw error;
      sendTokenLimitRefusal(res, error);
      return false;
    }
  };

  const discoveryDeps: DiscoveryDeps = {
    caller: automationCaller, overlays: () => store.listOverlays(), grants: () => store.listGrants(),
    accessMode: config.policy.defaultAccessMode, pack: () => config.instance.pack,
    toolIds: () => brand.current()!.source.toolIds, tokens: () => !!brand.current()!.source.tokensHead,
    designRevision: (groups, role) => isProgrammeScoped(groups, role) ? wiring.partnerBrandRevision() : brand.current()!.revision,
    catalogVersion: async (groups, role) => isProgrammeScoped(groups, role) ? (await servedIndex.forCaller({ groups })).version.slice(0, 16) : instanceCatalogVersion(),
    managedRules: (toolId, format) => requestRuleContext(brand.current()!, toolId, format),
    companyOverlay: (toolId, groups, overlay) => companyOverlayFor(overlay, toolId, groups),
    // Published templates as candidates for an intent (plans/82 M7), from the caller's own feed.
    intentTemplates: async (groups, role) => {
      const feed = (await servedIndex.forCaller({ groups })).index.assets ?? [];
      const declaring = feed.filter((a) => a.type === 'template' && Array.isArray((a.meta as { intents?: unknown } | undefined)?.intents) && !(a.meta as { retired?: unknown }).retired);
      // A template whose fixed values name a file this caller's render would hold back
      // is not one they can make, so it is never offered.
      const gate = await licenceAssetGate(groups, role);
      return (await Promise.all(declaring.map((a) => publishedTemplateFor(groups, a.id))))
        .filter((t): t is RenderTemplate => !!t && !t.retired && templateDrawable(t, gate));
    },
    templateFor: (groups, id) => publishedTemplateFor(groups, id),
    templateCompanyValues: async (template, groups) => {
      const overlay = (await store.listOverlays()).get(template.toolId);
      if (!template.bindings && !overlay?.bindings) return {};
      const { ctx, ambiguous } = await companyContextFor(groups, template.groups);
      const plan = planBindings({
        ...(overlay?.bindings ? { overlayBindings: overlay.bindings } : {}), ...(template.bindings ? { templateBindings: template.bindings } : {}),
        ...(template.editable ? { templateEditable: template.editable } : {}),
        overlayLocks: (id) => resolveInputAccess(overlay, id, groups).level === 'locked', ctx, ambiguous, theme: 'light',
      });
      return { ...plan.values };
    },
    templatesOnly: async (groups, role) => new Set((await templatesOnlyOf(groups, role)).keys()),
    caps: renderCaps, allowHooksInFastPath: config.render.allowHooksInFastPath,
    contentCredentials: async () => !!(await getC2paSigner()),
    ...(renderWorker ? { workerState: createWorkerProbe(renderWorker, fetchImpl) } : {}),
    liveCollab: deps.liveCollab !== false, documentAgents: !!deps.agentRooms, exportReview: approvalArtifactPolicy(config).enabled, brandPages: brandPagesConfig(config).enabled, fileReferences: uploadPolicy(config).enabled, durableRenders: !!deps.onRenderRunner,
    tokenLimits: async (req) => {
      const token = await presentedServiceToken(req);
      return token ? tokenLimits.ownView(token.record) : null;
    },
    // Published rules tools are used, described and rendered from the caller's own feed (plans/82 M2, M7).
    publishedTools: (groups) => instanceToolsFor(groups),
    providerRefs: async (groups) => {
      await providersReady;
      const enabled = (await store.listProviders()).filter(provider => provider.enabled);
      return { cms: (await Promise.all(enabled.map(provider => providerReach(provider, groups)))).some(Boolean), net: configuredAssetOrigins.length > 0 };
    },
  };
  registerDiscoveryRoutes(router, discoveryDeps);
  registerIntentRoutes(router, discoveryDeps);
  const recordIntent = async (req: IncomingMessage, render: { toolId: string; inputs?: Record<string, unknown> }, raw: unknown) => {
    const caller = await discoveryDeps.caller(req);
    if (!caller) throw new RenderResourceError('UNAUTHORIZED', 401, 'this deployment is sign-in gated');
    try { return await intentRecordForRender(discoveryDeps, caller, render, raw); }
    catch (error) {
      if (error instanceof IntentRefusal) throw new RenderResourceError(error.code, error.status, error.message, error.detail);
      throw error;
    }
  };
  brandPages.register(router, { shell: serveShell });
  brandEdits.register(router);
  registerBrandedServiceRoutes(router, {
    config,
    now: appNow,
    initialPacks: deps.brandedServicesInitialPacks,
    currentWorkAdmin: async (req) => {
      const user = (await memberOf(req)) ?? (await serviceAccountOf(req));
      if (!user) return null;
      const grants = await store.listGrants();
      const pctx = { userId: user.id, groups: user.groups, role: user.role as Role };
      return {
        id: user.id,
        role: user.role,
        canConfigure: evaluate(pctx, 'instance.config', ['*'], grants),
        canEditBrand: evaluate(pctx, 'brand.edit', ['*'], grants),
      };
    },
    audit,
  });
  // Brand context for a service token (plans/82 M7): the lead brand, the caller's
  // company and its templates, read as GET /api/v1/context/* and as MCP resources.
  const tokensFileOf = (snap: { source: { root: string; tokensHead: string | null; assets: Array<{ id: string; formats?: Array<{ format?: string; url?: string }> }> } }): string | null => {
    const head = snap.source.assets.find((a) => a.id === snap.source.tokensHead);
    const url = (head?.formats?.find((f) => f.format === 'json') ?? head?.formats?.[0])?.url;
    return url && url.startsWith('/catalog/') && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(url) ? join(snap.source.root, url.slice(1)) : null;
  };
  const designMdMemo = new Map<string, Promise<string | null>>();
  registerContextRoutes(router, {
    tokenOf: presentedServiceToken,
    programmeName: async (id) => (await store.getProgramme(id))?.name ?? null,
    companyName: async (id) => (await store.listCompanies()).find((c) => c.id === id)?.name ?? null,
    ownLimits: (record) => tokenLimits.ownView(record),
    brand: async () => {
      const snap = brand.current() ?? await brand.snapshot();
      return { id: snap.source.id, name: snap.source.label || snap.source.name, revision: snap.revision };
    },
    page: async () => {
      // Only a page the public can read right now: its current, published revision,
      // while brand pages are on. A staged revision, one awaiting approval, an
      // unpublished page or a page on an instance with pages off never reaches a
      // token, so nothing is published by this route that is not already public.
      if (!brandPages.enabled()) return null;
      const snap = brand.current() ?? await brand.snapshot();
      // A page's id is its design system's name, the profile name a source carries.
      const live = await brandPages.live(snap.source.name);
      if ('missing' in live || live.revision.state !== 'live') return null;
      return {
        slug: live.revision.slug, revision: live.revision.n, manifest: live.revision.manifest,
        url: brandPages.pageUrl(live.revision.slug),
        read: async (path) => {
          const file = live.files.get(path);
          const bytes = file ? await brandPages.readFile(live.revision, file) : null;
          return bytes ? { bytes, mediaType: brandPageFileType(path) } : null;
        },
      };
    },
    tokens: async () => {
      const file = tokensFileOf(brand.current() ?? await brand.snapshot());
      return file ? readFile(file).catch(() => null) : null;
    },
    generatedDesignMd: async (groups) => {
      const snap = brand.current() ?? await brand.snapshot();
      const served = await servedIndex.forCaller({ groups });
      // One file per design-system revision and feed: what it names is what this caller may see.
      const key = `${snap.revision}:${served.version}`;
      if (!designMdMemo.has(key)) {
        if (designMdMemo.size > 32) designMdMemo.delete(designMdMemo.keys().next().value as string);
        designMdMemo.set(key, (async () => {
          const engine = await loadEngine() as unknown as { writeDesignMd?: (input: Record<string, unknown>) => string };
          const file = tokensFileOf(snap);
          if (typeof engine.writeDesignMd !== 'function' || !file) return null;
          const doc = JSON.parse(await readFile(file, 'utf8')) as unknown;
          const assets = (served.index.assets ?? []).map((a) => ({ id: a.id, name: a.name, type: a.type, tags: a.tags, formats: a.formats, meta: a.meta }));
          return engine.writeDesignMd({ doc, name: snap.source.label || snap.source.name, catalog: { ...(snap.source.tokensHead ? { tokensAsset: snap.source.tokensHead } : {}), assets } });
        })().catch((error) => { console.error(`context: DESIGN.md was not written: ${(error as Error).message}`); return null; }));
      }
      return designMdMemo.get(key)!;
    },
    company: async (groups) => {
      const { ctx } = await companyContextFor(groups);
      return ctx ? { id: ctx.company.id, name: ctx.company.name, programme: ctx.programme ?? null, revision: ctx.revision, profile: ctx.profile as unknown as Record<string, unknown> } : null;
    },
    companyLogo: async (groups, id) => {
      const rec = id.startsWith(INST_PREFIX) ? await store.getInstanceAsset(id) : null;
      // The same answer as the logo's bytes route: what the caller's feed holds, through
      // the lifecycle gate, so a scheduled, expired or revoked logo stays put.
      if (!rec || !submissionServable(rec) || !(await feedHolds(groups, id)) || (await catalogBytesGate(id, false)).blocked) return null;
      const [format, blobId] = Object.entries(rec.blobs)[0] ?? [];
      const blob = blobId ? await blobs.get(blobId) : null;
      if (!format || !blob) return null;
      return { bytes: await readBlobBody(blob.body, 4 * 1024 * 1024), mediaType: format === 'svg' ? 'image/svg+xml' : 'image/png' };
    },
    companyKit: async (groups, companyId) => {
      const view = await readCompanyKit(store, blobs, companyId);
      return view && await kitVisible(groups, view.assetId) ? view : null;
    },
    companyKitLogo: async (groups, companyId, pin) => {
      const rec = pin.id.startsWith(INST_PREFIX) ? await store.getInstanceAsset(pin.id) : null;
      if (!rec || (rec.entry.meta as { company?: unknown })?.company !== companyId || !(rec.entry.tags as string[] | undefined)?.includes('logo')
        || !submissionServable(rec) || !(await feedHolds(groups, rec.id)) || (await catalogBytesGate(rec.id, false)).blocked) return null;
      // The head's blobs are authoritative at the head. An older pin reads only
      // its version row, even when that version's bytes are no longer stored.
      const blobId = pin.version === headVersionOf(rec) ? Object.values(rec.blobs)[0] : (await store.getAssetVersion(rec.id, pin.version))?.formats[0]?.blobId;
      const blob = blobId ? await blobs.get(blobId) : null;
      return blob ? { bytes: await readBlobBody(blob.body, 4 * 1024 * 1024), mediaType: blob.stat.contentType } : null;
    },
    templates: async (groups) => {
      const feed = (await servedIndex.forCaller({ groups })).index.assets ?? [];
      const out = [];
      for (const entry of feed.filter((a) => a.type === 'template')) {
        const rec = await store.getInstanceAsset(entry.id);
        const toolId = (entry.meta as { toolId?: unknown } | undefined)?.toolId;
        if (!rec || typeof toolId !== 'string') continue;
        out.push({ id: entry.id, name: typeof entry.name === 'string' ? entry.name : entry.id, toolId, version: rec.headVersion ?? 1,
          editable: rec.publication?.editable ?? [], bindings: (rec.publication?.bindings as Record<string, unknown> | undefined) ?? null, retired: templateRetired(rec) });
      }
      return out;
    },
    skills: async (groups) => {
      const snap = brand.current() ?? await brand.snapshot();
      // A partner's agent reads public skills only, whatever else its feed carries.
      // A context caller is a service token, and a token in a programme is never an admin's.
      const partner = isProgrammeScoped(groups, undefined);
      const feed = (await servedIndex.forCaller({ groups })).index.assets ?? [];
      const inPack = (url: unknown): string | null => typeof url === 'string' && url.startsWith('/catalog/') && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(url) ? join(snap.source.root, url.slice(1)) : null;
      const out: ContextSkill[] = [];
      for (const entry of feed.filter((a) => a.type === 'skill')) {
        const meta = (entry.meta as { skill?: { name?: unknown; description?: unknown; discipline?: unknown; audience?: unknown; files?: Array<{ path?: unknown; url?: unknown }> } } | undefined)?.skill;
        if (!meta || typeof meta.name !== 'string' || (partner && meta.audience !== 'public')) continue;
        const files = new Map<string, string>();
        const main = inPack(entry.formats?.[0]?.url);
        if (main) files.set('SKILL.md', main);
        for (const f of meta.files ?? []) { const at = inPack(f.url); if (typeof f.path === 'string' && at) files.set(f.path, at); }
        out.push({ slug: meta.name, name: typeof entry.name === 'string' ? entry.name : meta.name, description: typeof meta.description === 'string' ? meta.description : '',
          discipline: typeof meta.discipline === 'string' ? meta.discipline : 'other', files: [...files.keys()],
          read: async (path) => {
            const at = files.get(path);
            const bytes = at ? await readFile(at).catch(() => null) : null;
            return bytes ? { bytes, mediaType: path.endsWith('.json') ? 'application/json' : path.endsWith('.csv') ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8' } : null;
          } });
      }
      return out;
    },
  });
  registerOrgMcp({ router, origin: config.instance.baseUrl, durableRenders: !!deps.onRenderRunner, tokenOf: presentedServiceToken, audit,
    spendCall: (record) => tokenLimits.spendCall(record), limitsSentence: async (record) => limitsSentence((await tokenLimits.resolve(record)).limits) });

  for (const verb of ['compile', 'validate', 'inspect', 'diff', 'measure', 'optimize'] as const) {
    router.add('POST', `/api/v1/${verb}`, async (req, res, ctx) => {
      const caller = await automationCaller(req);
      if (!caller) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
      const body = await automationBody(req, res); if (!body) return;
      if (!(await requireAutomationTools(res, caller, body, body.document, body.a, body.b))) return;
      const hostedResolver = hostedAssetResolverFor(caller.groups);
      const automationContext = { pack: config.instance.pack, profile: caller.profile, toolFiles: publishedToolFiles(caller), hostedResolver, readUpload: automationUploadReader(caller.principal), ...automationFiles(caller),
        policy: await automationPolicy(caller, verb === 'compile' || verb === 'validate' ? body.toolId : undefined, body.format), ...await automationAssetGate(caller) };
      const execute = async (): Promise<unknown> => {
        let result: unknown;
        if (verb === 'compile') result = await compileVerb(automationContext, body as unknown as Parameters<typeof compileVerb>[1]);
        else if (verb === 'validate') result = await validateVerb(automationContext, body);
        else if (verb === 'diff') result = await diffVerb(body.a, body.b);
        else result = await documentVerb(automationContext, verb, body as unknown as Parameters<typeof documentVerb>[2]);
        return result;
      };
      const wantsAsync = ctx.url.searchParams.get('async') === '1' || /respond-async/i.test(String(req.headers.prefer ?? ''));
      if (wantsAsync) {
        const queued = await enqueueAutomation(res, caller, verb, body, async () => {
          const value = await execute();
          return { mime: 'application/json', bytes: new TextEncoder().encode(JSON.stringify(value)), value };
        }, String(req.headers['idempotency-key'] ?? '') || undefined);
        if (!queued) return;
        const { job, reused } = queued;
        return sendJson(res, reused && job.state === 'done' ? 200 : 202, automationWire(job), { location: `/api/v1/jobs/${job.id}` });
      }
      try { return sendJson(res, 200, await execute()); }
      catch (e) {
        if (e instanceof UploadReferenceError) return sendError(res, e.status, e.code, e.message);
        if (e instanceof PolicyRefusal) return sendPolicyRefusal(res, e);
        if (e instanceof ToolLoadRefusal) return sendError(res, e.status, e.code, e.message);
        if (e instanceof AssetHeldError) { const r = e.report('document'); return sendError(res, 422, 'ASSET_HELD', r.message, { assets: r.assets, ...(r.more ? { more: r.more } : {}) }); }
        if (e instanceof AssetScanBoundExceeded) return sendError(res, 422, 'VALUES_TOO_LARGE', e.message);
        return sendError(res, 400, 'DOCUMENT_API_ERROR', withoutServerPaths((e as Error).message));
      }
    });
  }

  router.add('POST', '/api/v1/package', async (req, res, ctx) => {
    const caller = await automationCaller(req);
    if (!caller) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    const body = await automationBody(req, res); if (!body) return;
    if (body.document === undefined && typeof body.toolId !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'document or toolId is required');
    if (!(await requireAutomationTools(res, caller, body, body.document))) return;
    const execute = async () => {
      const document = body.document ?? (await compileVerb(
        { pack: config.instance.pack, profile: caller.profile, toolFiles: publishedToolFiles(caller), hostedResolver: hostedAssetResolverFor(caller.groups), policy: await automationPolicy(caller, body.toolId, body.format), ...await automationAssetGate(caller) },
        body as unknown as Parameters<typeof compileVerb>[1],
      ) as { document: unknown }).document;
      return packageVerb(document);
    };
    const wantsAsync = ctx.url.searchParams.get('async') === '1' || /respond-async/i.test(String(req.headers.prefer ?? ''));
    if (wantsAsync) {
      const queued = await enqueueAutomation(res, caller, 'package', body, async () => {
        const packed = await execute();
        return { mime: 'application/vnd.lolly+zip', bytes: packed.bytes };
      }, String(req.headers['idempotency-key'] ?? '') || undefined);
      if (!queued) return;
      const { job, reused } = queued;
      return sendJson(res, reused && job.state === 'done' ? 200 : 202, automationWire(job), { location: `/api/v1/jobs/${job.id}` });
    }
    try {
      const packed = await execute();
      res.writeHead(200, { 'content-type': 'application/vnd.lolly+zip', 'content-length': String(packed.bytes.byteLength), 'content-disposition': 'attachment; filename="document.lolly"' });
      res.end(Buffer.from(packed.bytes));
    } catch (e) {
      if (e instanceof PolicyRefusal) return sendPolicyRefusal(res, e);
      if (e instanceof ToolLoadRefusal) return sendError(res, e.status, e.code, e.message);
      if (e instanceof AssetHeldError) { const r = e.report('document'); return sendError(res, 422, 'ASSET_HELD', r.message, { assets: r.assets, ...(r.more ? { more: r.more } : {}) }); }
      if (e instanceof AssetScanBoundExceeded) return sendError(res, 422, 'VALUES_TOO_LARGE', e.message);
      return sendError(res, 400, 'DOCUMENT_API_ERROR', withoutServerPaths((e as Error).message));
    }
  });

  router.add('POST', '/api/v1/render', async (req, res, ctx) => {
    const caller = await automationCaller(req);
    if (!caller) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    const body = await automationBody(req, res); if (!body) return;
    if (typeof body.toolId !== 'string' || typeof body.format !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'toolId and format are required');
    const toolId = body.toolId; const format = body.format;
    if (!(await automationMayRender(caller, toolId))) return sendError(res, 403, 'FORBIDDEN', 'export.server required');
    // The record replaces the request it came from, so a stored job never holds the request's words.
    let intent: Awaited<ReturnType<typeof recordIntent>> | undefined;
    if (body.intent !== undefined) {
      try { intent = await recordIntent(req, { toolId, inputs: (body.inputs ?? {}) as Record<string, unknown> }, body.intent); }
      catch (error) {
        if (error instanceof RenderResourceError) return sendError(res, error.status, error.code, error.message, error.detail);
        throw error;
      }
      body.intent = intent;
    }
    const execute = async () => {
      const result = await renderTool({ config, resolveProvenance, instanceCatalogVersion, worker: renderWorker, signer: await getC2paSigner(), hostedResolver: hostedAssetResolverFor(caller.groups) }, {
        toolId, format, query: queryFromInputs((body.inputs ?? {}) as Record<string, unknown>),
        principal: renderPrincipal(caller.user), profile: caller.profile,
        overlays: await store.listOverlays(), ...(intent ? { intent } : {}),
      }, caller.user);
      return result;
    };
    const wantsAsync = ctx.url.searchParams.get('async') === '1' || /respond-async/i.test(String(req.headers.prefer ?? ''));
    const idempotencyKey = String(req.headers['idempotency-key'] ?? '') || undefined;
    // One render counted against a token's budget when accepted (plans/82 M7).
    const giveBack = await chargeAutomation(res, caller.principal, 1, idempotencyKey);
    if (giveBack === false) return;
    if (wantsAsync) {
      const queued = await enqueueAutomation(res, caller, 'render', body, async () => {
        const result = await execute();
        return { mime: result.mime, bytes: result.bytes };
      }, idempotencyKey);
      if (!queued || queued.reused) await giveBack?.();
      if (!queued) return;
      const { job, reused } = queued;
      return sendJson(res, reused && job.state === 'done' ? 200 : 202, automationWire(job), { location: `/api/v1/jobs/${job.id}` });
    }
    try {
      const result = await execute();
      res.writeHead(200, { ...INERT_BYTE_HEADERS, 'content-type': result.mime, 'x-lolly-cache-key': result.cacheKey, 'x-lolly-brand-check': result.evidence?.brandRules?.disposition ?? 'not-requested',
        ...(result.watermarkNote ? { 'x-lolly-watermark': result.watermarkNote } : {}),
        ...(intent ? { 'x-lolly-intent': result.intentRecorded ? 'recorded' : 'not-recorded' } : {}) });
      res.end(Buffer.from(result.bytes));
    } catch (e) {
      if (!(e instanceof RenderError)) throw e;
      // A request refused for what it asked never ran, so it counts nothing.
      if (e.status < 500) await giveBack?.();
      if (e.retryAfter !== undefined) res.setHeader('retry-after', String(e.retryAfter));
      // Name the refused input, as the GET route does, so an agent knows which one.
      const v = e.violations?.[0];
      return sendError(res, e.status, e.code, e.message, v
        ? { input: v.param, ...(v.by ? { by: v.by } : {}), ...(v.reason ? { reason: v.reason } : {}) }
        : e.details);
    }
  });

  router.add('POST', '/api/v1/batch', async (req, res) => {
    const caller = await automationCaller(req);
    if (!caller) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    const body = await automationBody(req, res); if (!body) return;
    if (typeof body.toolId !== 'string' || typeof body.format !== 'string' || (!Array.isArray(body.rows) && !body.bind)) return sendError(res, 400, 'INVALID_INPUT', 'toolId, format and rows or bind are required');
    if (!(await automationMayRender(caller, body.toolId))) return sendError(res, 403, 'FORBIDDEN', 'export.server required');
    let rows: Array<Record<string, unknown>>;
    try {
      rows = Array.isArray(body.rows)
        ? body.rows as Array<Record<string, unknown>>
        : await resolveBindingRows(body.bind as DataBinding, bindingResolverFor(caller.groups));
    } catch (e) {
      return sendError(res, 400, 'DATA_BINDING_ERROR', (e as Error).message);
    }
    if (!rows.length || rows.length > BATCH_LIMITS.rows || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) return sendError(res, 400, 'INVALID_INPUT', 'batch rows must be a non-empty array of objects');
    const rowPolicy = await automationPolicy(caller, body.toolId, body.format);
    for (let index = 0; index < rows.length; index++) {
      const check = await validateVerb(
        { pack: config.instance.pack, profile: caller.profile, toolFiles: publishedToolFiles(caller), hostedResolver: hostedAssetResolverFor(caller.groups), policy: rowPolicy },
        { toolId: body.toolId, inputs: rows[index] },
      ) as { ok: boolean; errors?: unknown[] };
      if (!check.ok) return sendError(res, 422, 'ROW_VALIDATION_FAILED', `batch row ${index} does not satisfy the tool input schema`, { row: index, errors: check.errors ?? [] });
    }
    const idempotencyKey = String(req.headers['idempotency-key'] ?? '') || undefined;
    // Every row counted at once; a batch the budget cannot hold is refused whole (plans/82 M7).
    const giveBack = await chargeAutomation(res, caller.principal, rows.length, idempotencyKey);
    if (giveBack === false) return;
    const queued = await enqueueAutomation(res, caller, 'batch', { ...body, rows }, async record => {
      return executeDurableAutomation(record, new AbortController().signal);
    }, idempotencyKey);
    if (!queued || queued.reused) await giveBack?.();
    if (!queued) return;
    const { job, reused } = queued;
    return sendJson(res, reused && job.state === 'done' ? 200 : 202, automationWire(job), { location: `/api/v1/jobs/${job.id}` });
  });

  router.add('GET', '/api/v1/jobs', async (req, res) => {
    const caller = await automationCaller(req);
    if (!caller) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    return sendJson(res, 200, { jobs: (await automationJobs.list(caller.principal)).map((job) => automationWire(job)) });
  });
  router.add('GET', '/api/v1/jobs/:id', async (req, res, ctx) => {
    const caller = await automationCaller(req);
    if (!caller) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    const job = await automationJobs.get(ctx.params.id!, caller.principal);
    return job ? sendJson(res, 200, automationWire(job)) : sendError(res, 404, 'NOT_FOUND', 'job not found');
  });
  router.add('GET', '/api/v1/jobs/:id/result', async (req, res, ctx) => {
    const header = req.headers[JOB_TOKEN_HEADER];
    const queryToken = ctx.url.searchParams.get('token');
    if (queryToken !== null) res.setHeader('deprecation', QUERY_CREDENTIAL_DEPRECATION);
    const token = (typeof header === 'string' && header) || queryToken;
    const signed = token ? verifyToken<{ jobId: string; principal: string }>('lw/job', token, linkVerify) : null;
    const caller = signed ? null : await automationCaller(req);
    if (!signed && !caller) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    if (signed && signed.jobId !== ctx.params.id) return sendError(res, 403, 'FORBIDDEN', 'result token does not match this job');
    const principal = signed?.principal ?? caller!.principal;
    const job = await automationJobs.get(ctx.params.id!, principal);
    if (!job) return sendError(res, 404, 'NOT_FOUND', 'job not found');
    const output = await automationJobs.result(job.id, principal);
    if (!output) return sendError(res, 409, 'JOB_NOT_DONE', 'job has not completed');
    res.writeHead(200, { ...INERT_BYTE_HEADERS, 'content-type': output.mime, 'content-length': String(output.bytes.byteLength), 'cache-control': 'private, no-store' });
    res.end(Buffer.from(output.bytes));
  });

  router.add('DELETE', '/api/v1/jobs/:id', async (req, res, ctx) => {
    const caller = await automationCaller(req);
    if (!caller) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    const job = await automationJobs.get(ctx.params.id!, caller.principal);
    if (!job) return sendError(res, 404, 'NOT_FOUND', 'job not found');
    const deliveryPrincipal = caller.user ? `user:${caller.user.id}` : caller.principal;
    if (await store.findDeliveryBySourceJob(deliveryPrincipal, job.id)) {
      return sendError(res, 409, 'JOB_OUTPUT_IN_USE', 'a delivery retains this immutable job output');
    }
    if (await automationJobs.remove(job.id, caller.principal)) return sendJson(res, 200, { ok: true });
    // A delivery may have won the race after the preflight. The store-level
    // reference guard keeps the blob intact; report the real conflict.
    if (await automationJobs.get(job.id, caller.principal)) {
      return sendError(res, 409, 'JOB_OUTPUT_IN_USE', 'a delivery retains this immutable job output');
    }
    return sendError(res, 404, 'NOT_FOUND', 'job not found');
  });

  router.add('GET', '/render/:spec', async (req, res, ctx) => {
    const spec = ctx.params.spec as string;
    const dot = spec.lastIndexOf('.');
    if (dot <= 0 || dot === spec.length - 1) {
      return sendError(res, 400, 'INVALID_INPUT', 'render path must be <toolId>.<format>');
    }
    const toolId = spec.slice(0, dot);
    const format = spec.slice(dot + 1);

    const user = await memberOf(req);
    const p = await principalOf(req);
    if (!user) {
      const guestOk = p?.kind === 'guest' && p.guest.toolId === toolId;
      if (p?.kind === 'guest' && !guestOk) return sendError(res, 403, 'FORBIDDEN', 'this guest link targets another tool');
      if (config.policy.defaultAccessMode !== 'open' && !guestOk) return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    } else {
      if (!await automationMayUse({ user, groups: user.groups, profile: {}, principal: `user:${user.id}` }, toolId)) return sendError(res, 403, 'FORBIDDEN', 'you cannot use this tool');
      // Server-side rendering is a privileged action (admin default; grantable).
      const grants = await store.listGrants();
      const selectors = [`tool:${toolId}`, '*'];
      if (!evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'export.server', selectors, grants)) {
        return sendError(res, 403, 'FORBIDDEN', 'export.server required');
      }
    }

    const overlays = await store.listOverlays();
    if (!user && !toolVisibleWithGrants(overlays.get(toolId), toolId, { groups: [] }, await store.listGrants())) return sendError(res, 403, 'FORBIDDEN', 'this tool is not visible');
    const query = ctx.url.search.replace(/^\?/, '');
    const canonical = canonicalRenderQuery(query);
    if (query !== canonical) { res.writeHead(308, { location: ctx.url.pathname + (canonical ? '?' + canonical : '') }); res.end(); return; }
    try {
      const signer = await getC2paSigner();
      const result = await renderTool({ config, resolveProvenance, instanceCatalogVersion, worker: renderWorker, signer }, {
        toolId, format, query,
        principal: renderPrincipal(user),
        profile: renderProfileOf(user),
        overlays,
      }, user);
      if (result.evidence?.brandRules || result.watermarkNote) setDeliveryClass(res, 'person-private');
      const etag = signer ? `W/"r-${result.cacheKey.slice(0, 16)}"` : `"r-${sha256Hex(Buffer.from(result.bytes)).slice(0, 32)}"`;
      if (!result.evidence?.brandRules && !result.watermarkNote && matchesEtag(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { ...INERT_BYTE_HEADERS, etag, 'cache-control': cachePolicy('instance-private').cacheControl });
        res.end();
        return;
      }
      res.writeHead(200, {
        ...INERT_BYTE_HEADERS, 'content-type': result.mime, etag, 'x-lolly-cache-key': result.cacheKey, 'cache-control': result.evidence?.brandRules || result.watermarkNote ? 'private, no-store' : cachePolicy('instance-private').cacheControl,
        'x-lolly-brand-check': result.evidence?.brandRules?.disposition ?? 'not-requested',
        ...(result.watermarkNote ? { 'x-lolly-watermark': result.watermarkNote } : {}),
        ...provenanceHeader(result.provenance),
      });
      res.end(Buffer.from(result.bytes));
    } catch (err) {
      if (err instanceof RenderError) {
        // Audit sparingly: only a policy-violation refusal (probing) is worth a row.
        if (err.violations?.length) {
          const actor = user ? `user:${user.id}` : p?.kind === 'guest' ? `guest:${toolId}` : 'anon';
          await audit(actor, 'render.denied', `tool:${toolId}`, { code: err.code, params: err.violations.map((v) => v.param) });
        }
        if (err.retryAfter !== undefined) res.setHeader('retry-after', String(err.retryAfter));
        // A policy refusal names the input and the overlay that refused it, so an
        // agent driving the render reads the same explanation the shell puts
        // beside the control instead of asking a human what changed.
        const v = err.violations?.[0];
        return sendError(res, err.status, err.code, err.message, v
          ? { input: v.param, ...(v.by ? { by: v.by } : {}), ...(v.reason ? { reason: v.reason } : {}) }
          : err.details);
      }
      throw err;
    }
  }, { delivery: 'instance-private' });
  return { recordIntent };
}
