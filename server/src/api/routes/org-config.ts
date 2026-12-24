/** The org-config document every client polls, and telemetry intake. */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { ApprovalRecorder } from '../../approvals/approval-recorder.ts';
import { approvalArtifactPolicy } from '../../approvals/export-review.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { queryFromInputs } from '../../automation/verbs.ts';
import { brandEditsCapability } from '../../brand/edit-routes.ts';
import { createBrandRuleService } from '../../brand/rule-service.ts';
import type { BrandService } from '../../brand/service.ts';
import type { HostedAssetResult, HostedProviderRef } from '../../catalog/providers/asset-resolver.ts';
import type { PartnerRightsState } from '../../catalog/rights-mode.ts';
import { loadRightsEngine, rightsAnswer } from '../../catalog/rights.ts';
import { RULES_TOOL_TYPE } from '../../catalog/rules-tools.ts';
import { type ServedIndexer, licenceGate } from '../../catalog/served-index.ts';
import type { RenderTemplate } from '../../catalog/templates.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import { parseClientHeader } from '../../fleet/client-header.ts';
import type { Principal } from '../../iam/sessions.ts';
import { accessibleNotices } from '../../inbox/comment-notices.ts';
import type { Message } from '../../inbox/target.ts';
import type { Metrics } from '../../observability/metrics.ts';
import { resolveAiPolicy } from '../../policy/ai.ts';
import type { OfrepResolver } from '../../policy/ofrep.ts';
import { type OrgConfigPartner, assembleOrgConfig } from '../../policy/org-config.ts';
import {
  type AccessWhy, type ToolOverlay, explainInputAccess, resolveInputAccess, toolVisibleWithGrants,
} from '../../policy/overlay.ts';
import { readToolInputs } from '../../policy/tool-inputs.ts';
import { type Bindings, type CompanyContext, FIELD_LABELS, fieldValue } from '../../programmes/company-values.ts';
import { accessEndsFor } from '../../programmes/exit-schedule.ts';
import type { CompanyRecord } from '../../programmes/people.ts';
import { type PinLookup, currentFingerprint } from '../../programmes/rights.ts';
import type { TemplatesOnly } from '../../programmes/templates-only.ts';
import {
  PARTNER_GROUP, type ProgrammeRecord, isCompanyGroup, isPartnerGroup, isProgrammeScoped, partnerGroupsOf,
  setCompanyProgrammes,
} from '../../programmes/types.ts';
import { createViewAs } from '../../programmes/view-as.ts';
import { projectFilesEnabled } from '../../projects/files.ts';
import { type Grant, type Role, evaluate, roleFromGroups } from '../../rbac/evaluate.ts';
import type { RenderCapabilities } from '../../render/capabilities.ts';
import { type RenderDeps, RenderError, type RenderOutput, type RenderRequest } from '../../render/pipeline.ts';
import type { WorkerConfig } from '../../render/worker-client.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { type RawEvent, sanitizeEvent } from '../../telemetry/ingest.ts';
import type { AppDeps } from '../app.ts';
import { INERT_BYTE_HEADERS } from '../file-delivery.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import { COLOURWAY_ROW, isTokenRef } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface OrgConfigRoutesWiring {
  readonly flagService: OfrepResolver | null;
  readonly store: Store;
  readonly brand: BrandService;
  readonly brandRules: ReturnType<typeof createBrandRuleService>;
  readonly companyContextFor: (groups: string[], publishedTo?: string[]) => Promise<{ ctx: CompanyContext | null; ambiguous: boolean; }>;
  readonly companyOverlayFor: (overlay: ToolOverlay | undefined, toolId: string, groups: string[], company?: { ctx: CompanyContext | null; ambiguous: boolean; }) => Promise<{ overlay: ToolOverlay | undefined; defaults: Record<string, unknown>; bindings?: undefined; } | { overlay: ToolOverlay | undefined; defaults: { [x: string]: unknown; }; bindings: Record<string, string>; }>;
  readonly servedIndex: ServedIndexer;
  readonly partnerBlock: (ctx: CompanyContext | null, groups: string[], companies: CompanyRecord[], programmes: ProgrammeRecord[]) => Promise<OrgConfigPartner | undefined>;
  readonly config: InstanceConfig;
  readonly approvalRecorder: ApprovalRecorder;
  readonly renderCaps: RenderCapabilities;
  readonly deps: AppDeps;
  readonly router: ReturnType<typeof createRouter>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly metrics: Metrics;
  readonly viewAs: ReturnType<typeof createViewAs>;
  readonly partnerRightsReady: Promise<PartnerRightsState>;
  readonly providersReady: Promise<void>;
  readonly templatesOnlyOf: (groups: string[], role?: string) => Promise<TemplatesOnly>;
  readonly publishedTemplateFor: (groups: string[], id: string) => Promise<RenderTemplate | null>;
  readonly renderTool: (deps: RenderDeps, req: RenderRequest, submitter?: UserRecord | null | undefined) => Promise<RenderOutput>;
  readonly instanceCatalogVersion: () => Promise<string>;
  readonly renderWorker: WorkerConfig | undefined;
  readonly hostedAssetResolverFor: (groups: string[]) => ((ref: HostedProviderRef) => Promise<HostedAssetResult | null>);
  readonly principalOf: (req: IncomingMessage) => Promise<Principal | null>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly inboxMessages: (user: UserRecord, grants: Grant[], client?: { shell?: string; engine?: string; }) => Promise<Message[]>;
  readonly pinsNow: () => Promise<PinLookup>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly readToolManifestInputs: (toolId: string) => Promise<Array<Record<string, unknown>> | null>;
}

export function registerOrgConfigRoutes(wiring: OrgConfigRoutesWiring) {
  const { flagService, store, brand, brandRules, companyContextFor, companyOverlayFor, servedIndex, partnerBlock, config, approvalRecorder, renderCaps, deps, router, memberOf, metrics, viewAs, partnerRightsReady, providersReady, templatesOnlyOf, publishedTemplateFor, renderTool, instanceCatalogVersion, renderWorker, hostedAssetResolverFor, principalOf, audit } = wiring;

  // ── org-config: the one polled document ───────────────────────────────────
  // Assembled once, here, for BOTH the caller's own poll and the admin
  // preview-as-group tool - so a preview can never drift from what a member
  // actually receives (the projection is the same function, same store reads).
  const buildOrgConfigFor = async (subject: UserRecord, client: { shell?: string; engine?: string } = {}) => {
    // Asked first so the flag service's round trip overlaps the store reads.
    // It never rejects: a failure leaves each flag on Work's governed value.
    const flagServiceAnswers = flagService?.evaluate({ groups: subject.groups, role: subject.role });
    // Which programme each company is in, fresh, so a company's input rule
    // overrides its own programme's here (policy/overlay.ts).
    if (subject.groups.some(isPartnerGroup)) setCompanyProgrammes(await store.listCompanies());
    const brandSnapshot = brand.current() ?? await brand.snapshot();
    const projectedOverlays = await brandRules.project(brandSnapshot, subject.groups);
    // A partner's company values (plans/82 M3): bound inputs the overlay locks
    // are locked to the company's value, and each tool's starting values ride
    // `tools[id].defaults`. Admins and owners are never a partner here.
    const scoped = isProgrammeScoped(subject.groups, subject.role);
    const company = scoped ? await companyContextFor(subject.groups) : { ctx: null, ambiguous: false };
    const overlays = new Map(projectedOverlays);
    const toolStarts = new Map<string, { defaults: Record<string, unknown>; bindings?: Record<string, string> }>();
    for (const [toolId, overlay] of projectedOverlays) {
      const bound = await companyOverlayFor(overlay, toolId, subject.groups, company);
      if (bound.overlay) overlays.set(toolId, bound.overlay);
      if (Object.keys(bound.defaults).length || bound.bindings) toolStarts.set(toolId, { defaults: bound.defaults, ...(bound.bindings ? { bindings: bound.bindings } : {}) });
    }
    // A Share with rules file that takes company values (plans/82 M3) has no
    // overlay, so its bound inputs ride the same lock path as one: each is locked
    // to the company's value. It reaches the caller through their feed, not a
    // tool grant, so it is listed for them whatever the grants say.
    const publishedTools = new Set<string>();
    if (scoped && subject.groups.some(isCompanyGroup)) {
      for (const entry of (await servedIndex.forCaller({ groups: subject.groups })).index.assets ?? []) {
        const meta = (entry.meta ?? {}) as { toolId?: unknown; bindings?: unknown; retired?: unknown };
        if (entry.type !== RULES_TOOL_TYPE || typeof meta.toolId !== 'string' || !meta.bindings || meta.retired || projectedOverlays.has(meta.toolId)) continue;
        const bound = await companyOverlayFor(undefined, meta.toolId, subject.groups, company);
        if (!bound.overlay) continue;
        overlays.set(meta.toolId, bound.overlay);
        publishedTools.add(meta.toolId);
        toolStarts.set(meta.toolId, { defaults: bound.defaults, ...(bound.bindings ? { bindings: bound.bindings } : {}) });
      }
    }
    const partnerBase = scoped ? await partnerBlock(company.ctx, subject.groups, await store.listCompanies(), await store.listProgrammes()) : undefined;
    // When their access through a programme ends (plans/82 M5): the earliest
    // membership end date or scheduled end they would be told about.
    const ends = scoped ? await accessEndsFor(store, subject) : null;
    const partner = partnerBase || ends ? { ...partnerBase, ...(ends ? { accessEndsAt: ends.at, accessEndsThrough: ends.programme } : {}) } : undefined;
    const grants = await store.listGrants();
    // The inbox's own count for the same client (its shell and engine
    // selectors): the messages it shows and the comment notices that pass
    // `mayReceiveNotices` now (plan 76 M4).
    const unread = (await wiring.inboxMessages(subject, grants, client)).length + (await accessibleNotices({ store, config }, subject, { grants })).length;
    const flagGovernance = await store.listFlagGovernance();
    const firstExperience = await store.getFirstExperience();
    const injectables = new Map((await store.listInjectables()).map((r) => [r.id, r]));
    const toolInputs = new Map<string, Array<{ id: string }> | null>();
    for (const toolId of overlays.keys()) {
      // A rules tool is not in the pack; its bound inputs stand in for the list.
      toolInputs.set(toolId, publishedTools.has(toolId) ? null : await readToolInputs(config.instance.pack, toolId));
    }
    const flagServiceMap = flagServiceAnswers ? await flagServiceAnswers : undefined;
    return assembleOrgConfig({ config, user: subject, overlays, grants, toolInputs, flagGovernance, ...(firstExperience ? { firstExperience } : {}), ...(partner ? { partner } : {}), ...(toolStarts.size ? { toolStarts } : {}),
      ...(publishedTools.size ? { publishedTools } : {}), brandEdits: brandEditsCapability(brandSnapshot, brand.mutable), approvalRecording: approvalArtifactPolicy(config).recordInCredentials && !await approvalRecorder.unavailable(), ...(flagServiceMap ? { flagService: flagServiceMap } : {}), injectables, render: renderCaps, inboxUnread: unread, ...(deps.liveCollab === false ? { liveCollab: false } : {}), projectFiles: projectFilesEnabled(config, store) });
  };

  // A small, uncached lease renewal. Resolve membership on every request so a
  // disabled account or revoked session cannot renew AI permission.
  router.add('GET', '/api/v1/policy/ai', async (req, res) => {
    if (!(await memberOf(req))) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, 200, resolveAiPolicy(config.policy.ai, await store.listFlagGovernance()));
  });

  router.add('GET', '/api/v1/org-config', async (req, res) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    metrics.orgConfigPoll(); // the fleet heartbeat - counts 200 and 304
    const client = parseClientHeader(req.headers['x-lolly-client'] as string | undefined);
    let payload;
    try {
      payload = viewAs.decorate(req, { ...await buildOrgConfigFor(user, { ...(client?.shell ? { shell: client.shell } : {}), ...(client?.engine ? { engine: client.engine } : {}) }),
        branding: { revision: brand.current()!.revision, sourceId: brand.current()!.source.id } });
    } catch (err) {
      metrics.orgConfigError();
      throw err;
    }
    const etag = `"oc-${payload.policyVersion}-${payload.inboxUnread}-${payload.branding.revision}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...INERT_BYTE_HEADERS, etag });
      res.end();
      return;
    }
    sendJson(res, 200, payload, { etag, 'cache-control': 'private, max-age=60' });
  });

  // Preview-as-group (plans/03): what would a member in these groups receive?
  // A read-only projection - no session minted, nothing stored - gated on
  // policy.edit so the brand/admin team authoring governance can verify it.
  // Role is derived by the SAME roleFromGroups sign-in uses, so previewing
  // `groups=admin` honestly shows admin escalation. The synthetic id can't
  // collide with a real user id, so only group:/`*` grants apply - never some
  // specific person's user: grants (correct for a group projection).
  /** What the licence gate does to one partner group set (plans/82 M4), for Preview. */
  const previewLicence = async (groups: string[]) => {
    const state = await partnerRightsReady;
    const engine = await loadRightsEngine();
    const partner = new Set(partnerGroupsOf(groups));
    const choices = (await store.listRightsChoices()).filter((c) => partner.has(c.group));
    const pins = await wiring.pinsNow();
    const keep = licenceGate(engine, partner, choices, pins);
    const all = (await servedIndex.forCaller({ groups, ungated: true })).index.assets ?? [];
    const companies = new Set([...partner].filter((g) => g.startsWith('company-')).map((g) => g.slice('company-'.length)));
    const users = new Map((await store.listUsers()).map((u) => [u.id, u]));
    let heldBack = 0, sharedAnyway = 0, needsChoosing = 0;
    const shared: Array<Record<string, unknown>> = [];
    for (const entry of all) {
      const answer = rightsAnswer(engine, entry, companies);
      if (answer.state !== 'held') continue;
      const mine = choices.filter((c) => c.assetId === entry.id);
      if (keep(entry)) {
        sharedAnyway++;
        const c = mine.find((x) => currentFingerprint(engine, entry, x.group, pins) === x.fingerprint)!;
        const who = users.get(c.chosenBy);
        shared.push({ id: entry.id, name: typeof entry.name === 'string' ? entry.name : entry.id, licence: answer.licence || 'licence not recorded', group: c.group,
          chosenBy: who ? [who.firstname, who.lastname].filter(Boolean).join(' ') || who.email : c.chosenBy, chosenAt: c.chosenAt });
      } else {
        heldBack++;
        if (mine.length) needsChoosing++;
      }
    }
    return { mode: state.mode, line: state.line, total: all.length, onceGated: all.length - heldBack, heldBack, sharedAnyway, needsChoosing, shared: shared.slice(0, 50) };
  };

  router.add('GET', '/api/v1/org-config/preview', async (req, res, ctx) => {
    const groups = (ctx.url.searchParams.get('groups') ?? '')
      .split(',').map((g) => g.trim()).filter(Boolean);
    // Someone who manages partner programmes sees what a programme gets, without
    // policy.edit (plans/82 M2): for a group set made only of programme and company
    // groups and the partner marker. Anything else is the policy editor's Preview.
    const partnerOnly = groups.length > 0 && groups.every((g) => isPartnerGroup(g) || g === PARTNER_GROUP);
    const viewer = (await memberOf(req)) ?? (await wiring.serviceAccountOf(req));
    const grantsNow = await store.listGrants();
    const managesProgrammes = !!viewer && partnerOnly
      && evaluate({ userId: viewer.id, groups: viewer.groups, role: viewer.role as Role }, 'programme.manage', ['*'], grantsNow);
    if (!managesProgrammes && !(await wiring.requireAction(req, res, 'policy.edit'))) return;
    const now = new Date().toISOString();
    const subject: UserRecord = {
      id: '(preview)',
      sub: '(preview)',
      email: 'preview@example',
      firstname: 'Preview',
      lastname: groups.length ? `member of ${groups.join(', ')}` : 'member (no groups)',
      idpGroups: groups,
      localGroups: [],
      groups,
      role: roleFromGroups(groups, config.idp.roleGroups),
      sessionEpoch: 0,
      createdAt: now,
      lastSeenAt: now,
    };
    const orgConfig = await buildOrgConfigFor(subject);
    // Tools this group would NOT see - omitted from the member projection
    // (absent = hidden) but exactly what an admin needs to verify. Every tool
    // in the pack is asked, not only governed ones, because a tool.use deny
    // hides a tool that has no overlay. The decision is the one the tool feed
    // and the tool files ask (toolVisibleWithGrants), so this list is what the
    // app leaves out.
    const overlays = await store.listOverlays();
    const grants = await store.listGrants();
    const toolIds = new Set<string>(overlays.keys());
    try {
      const index = JSON.parse(await readFile(join(config.instance.pack, 'catalog', 'tools', 'index.json'), 'utf8')) as { tools?: Array<{ id?: unknown }> };
      for (const tool of index.tools ?? []) if (typeof tool?.id === 'string') toolIds.add(tool.id.toLowerCase());
    } catch { /* no readable index: the governed tools still answer */ }
    const hiddenTools = [...toolIds].filter((id) => !toolVisibleWithGrants(overlays.get(id), id, { userId: subject.id, groups, role: subject.role }, grants)).sort();
    const visibleTools = [...toolIds].filter((id) => !hiddenTools.includes(id)).sort();
    // What the group set would be served from the catalog: the same composed
    // feed a member reads, so a partner programme's preview shows exactly the
    // assets and collections its people get (plans/82 M1).
    await providersReady;
    const feed = (await servedIndex.forCaller({ groups })).index;
    const feedAssets = feed.assets ?? [];
    const assets = {
      count: feedAssets.length,
      byType: Object.fromEntries([...feedAssets.reduce((m, a) => m.set(String(a.type ?? 'other'), (m.get(String(a.type ?? 'other')) ?? 0) + 1), new Map<string, number>())].sort()),
      sample: feedAssets.slice(0, 24).map((a) => ({ id: a.id, name: typeof a.name === 'string' ? a.name : a.id, type: a.type ?? null })),
      collections: ((feed.collections ?? []) as Array<{ id: string; name: string; members: string[] }>).map((c) => ({ id: c.id, name: c.name, members: c.members.length })),
      // Licences (plans/82 M4), for the admin reading Preview only: what the
      // gate holds back from these groups, in either mode, and what was shared
      // anyway, by whom. Never on org-config.
      ...(isProgrammeScoped(groups, subject.role) ? { licence: await previewLicence(groups) } : {}),
    };
    // Which partner rule decided each governed input, for the admin reading
    // this (plans/82): a company's rule over its programme's, or the stricter
    // of two programmes. It is never on org-config, so a partner never sees it.
    const projected = await brandRules.project(brand.current() ?? await brand.snapshot(), groups);
    const why: Record<string, Record<string, AccessWhy>> = {};
    // The overlay's name and the rule's reason, which org-config leaves off so
    // a person making an asset never reads policy notes (plans/82 M0). The
    // admin reading Preview is who they are written for.
    const attribution: Record<string, Record<string, { by?: string; reason?: string }>> = {};
    for (const [toolId, entry] of Object.entries(orgConfig.tools as Record<string, { inputs?: Array<{ id: string }>; hidden?: string[] }>)) {
      // Every input a rule names, editable ones included: an exception that
      // leaves an input editable is exactly what the admin wants to see.
      const named = Object.keys(projected.get(toolId)?.inputAccess ?? {}).filter((k) => k !== '*');
      for (const inputId of new Set([...(entry.inputs ?? []).map((i) => i.id), ...(entry.hidden ?? []), ...named])) {
        const explained = explainInputAccess(projected.get(toolId), inputId, groups);
        if (explained) (why[toolId] ??= {})[inputId] = explained;
        const { by, reason } = resolveInputAccess(projected.get(toolId), inputId, groups);
        if (by || reason) (attribution[toolId] ??= {})[inputId] = { ...(by ? { by } : {}), ...(reason ? { reason } : {}) };
      }
    }
    // The templates these groups get (plans/82 M2): what each lets them change,
    // what it fixes, and for the admin reading this, why. The app is told only
    // which inputs it may offer.
    const templates: Array<Record<string, unknown>> = [];
    // Tools these groups use only through templates, and which programme said so.
    const onlyTemplates = await templatesOnlyOf(groups, subject.role);
    const setByLine = (toolName: string, setBy: Array<{ name: string }>) =>
      `These groups use ${toolName} only through its published templates, set by ${setBy.map((p) => p.name).join(' and ')}.`;
    for (const entry of feedAssets.filter((a) => a.type === 'template' || a.type === RULES_TOOL_TYPE)) {
      const meta = (entry.meta ?? {}) as { toolId?: string; version?: number; toolVersion?: string; editable?: string[]; fixedTheme?: boolean; inputs?: Array<{ id: string; label: string }>; rebuilt?: boolean; retired?: boolean; replacedBy?: string };
      const replacement = meta.replacedBy ? feedAssets.find((a) => a.id === meta.replacedBy) ?? await store.getInstanceAsset(meta.replacedBy).then((r) => r?.entry ?? null) : null;
      const base = {
        id: entry.id, name: typeof entry.name === 'string' ? entry.name : entry.id, kind: entry.type, version: meta.version ?? 1,
        ...(meta.toolVersion ? { toolVersion: meta.toolVersion } : {}),
        ...(meta.retired ? { retired: true, ...(meta.replacedBy ? { replacedBy: { id: meta.replacedBy, name: String(replacement?.name ?? meta.replacedBy) } } : {}) } : {}),
      };
      // Company values (plans/82 M3): which inputs take the company's details,
      // and for a company's groups, what they hold. Admin-only, like every why line.
      const bindings = (entry.meta as { bindings?: Bindings } | undefined)?.bindings;
      const companyLines = async (labelOf: (id: string) => string, locks: (id: string) => boolean): Promise<{ lines: string[]; locked: Set<string> }> => {
        const locked = new Set<string>();
        if (!bindings || !Object.keys(bindings).length) return { lines: [], locked };
        const audience = (await store.getInstanceAsset(entry.id))?.groups;
        const { ctx, ambiguous } = await companyContextFor(groups, Array.isArray(audience) ? audience : undefined);
        if (ambiguous) return { lines: ['These groups are in more than one company, so no company details are filled in and the inputs that take them stay open.'], locked };
        const lines: string[] = [];
        for (const [id, field] of Object.entries(bindings)) {
          const label = labelOf(id);
          if (!ctx) { lines.push(`${label} takes ${FIELD_LABELS[field].toLowerCase()} from each company\u2019s details.`); continue; }
          const value = fieldValue(field, ctx, 'light');
          if (value === undefined) { lines.push(`${label} takes ${FIELD_LABELS[field].toLowerCase()} from ${ctx.company.name}\u2019s details, which have none yet, so the template\u2019s value stays.`); continue; }
          if (locks(id)) locked.add(id);
          lines.push(`${label}: set from ${ctx.company.name}\u2019s details (${FIELD_LABELS[field].toLowerCase()})${locks(id) ? ', and fixed' : ', and they may change it'}.`);
        }
        return { lines, locked };
      };
      if (entry.type === RULES_TOOL_TYPE) {
        // Design's rules say nothing about colourway and mode, so the app offers
        // them, and Preview says so (plans/82 M2 review).
        const ruleInputs = meta.inputs ?? [];
        const fromCompany = await companyLines((id) => ruleInputs.find((i) => i.id === id)?.label ?? id, () => true);
        templates.push({ ...base, canChange: [...ruleInputs.filter((i) => !fromCompany.locked.has(i.id)).map((i) => i.label), COLOURWAY_ROW],
          fixed: [...ruleInputs.filter((i) => fromCompany.locked.has(i.id)).map((i) => i.label), 'Everything else in the design'],
          why: ['The Share with rules file\u2019s own rules.', 'Colourway and mode: Design\u2019s rules leave them open, so colours from the design system follow what partners pick.',
            ...(meta.rebuilt ? ['Rebuilt with this workspace\u2019s Design.'] : []), ...fromCompany.lines] });
        continue;
      }
      const toolId = String(meta.toolId ?? '');
      const manifestInputs = await wiring.readToolManifestInputs(toolId) ?? [];
      const inputs = manifestInputs.map((i) => ({ id: String(i.id), label: typeof i.label === 'string' && i.label ? i.label : String(i.id) }));
      const toolName = await readFile(join(config.instance.pack, 'tools', toolId, 'tool.json'), 'utf8').then((t) => String((JSON.parse(t) as { name?: unknown }).name ?? toolId)).catch(() => toolId);
      const canChange: string[] = [], fixed: string[] = [], whyLines: string[] = [];
      whyLines.push(meta.editable ? 'Fixed by the template\u2019s rules.' : 'No rules: every input stays editable unless the tool\u2019s own rules say otherwise.');
      const fromCompany = await companyLines((id) => inputs.find((i) => i.id === id)?.label ?? id, (id) => !!meta.editable && !meta.editable.includes(id));
      for (const input of inputs) {
        const theirs = (!meta.editable || meta.editable.includes(input.id)) && !fromCompany.locked.has(input.id);
        const own = resolveInputAccess(projected.get(toolId), input.id, groups);
        if (theirs && (own.level === 'editable' || own.level === 'choice')) canChange.push(input.label);
        else fixed.push(input.label);
        if (theirs && own.level !== 'editable') {
          whyLines.push(`${input.label}: ${own.level === 'choice' ? 'a choice only' : own.level} for these groups by the ${toolName} rule${own.by ? ` \u201c${own.by}\u201d` : ''}, which is stricter.`);
        }
      }
      // Colourway and mode, shown only when the template draws a colour from the
      // design system: a token reference, in its own values or the tool's defaults.
      const values = (await publishedTemplateFor(groups, entry.id))?.values ?? {};
      const followers = manifestInputs.filter((i) => isTokenRef(Object.hasOwn(values, String(i.id)) ? values[String(i.id)] : i.default))
        .map((i) => inputs.find((x) => x.id === String(i.id))?.label ?? String(i.id));
      if (followers.length && meta.fixedTheme) {
        fixed.push(COLOURWAY_ROW);
        whyLines.push('Colourway and mode: fixed by the template\u2019s rules.');
      } else if (followers.length) {
        canChange.push(COLOURWAY_ROW);
        whyLines.push(`${followers.join(', ')} ${followers.length === 1 ? 'follows' : 'follow'} the colourway and mode partners pick.`);
      }
      whyLines.push(...fromCompany.lines);
      const setBy = onlyTemplates.get(toolId);
      if (setBy) whyLines.push(setByLine(toolName, setBy));
      else if (visibleTools.includes(toolId)) whyLines.push(`These groups can also open ${toolName} on its own, outside these rules.`);
      templates.push({ ...base, toolId, toolName, canChange, fixed, why: whyLines });
    }
    const templatesOnly = await Promise.all([...onlyTemplates].map(async ([toolId, setBy]) => ({ toolId,
      toolName: await readFile(join(config.instance.pack, 'tools', toolId, 'tool.json'), 'utf8').then((t) => String((JSON.parse(t) as { name?: unknown }).name ?? toolId)).catch(() => toolId),
      setBy: setBy.map((p) => p.name) })));
    sendJson(res, 200, { preview: { groups, role: subject.role, scoped: isProgrammeScoped(groups, subject.role), hiddenTools, visibleTools, assets, templates, templatesOnly, ...(Object.keys(why).length ? { why } : {}), ...(Object.keys(attribution).length ? { attribution } : {}) }, orgConfig }, { 'cache-control': 'no-store' });
  });

  // Preview draws a template as these groups get it (plans/82 M3): the same
  // render path and the same company resolver a partner's render takes, with
  // the preview mark on and no credential signed. Same gate as Preview.
  router.add('POST', '/api/v1/org-config/preview/render', async (req, res) => {
    const body = (await readJson(req)) as { groups?: unknown; template?: unknown } | null;
    const groups = Array.isArray(body?.groups) ? body!.groups.filter((g): g is string => typeof g === 'string').map((g) => g.trim()).filter(Boolean) : [];
    const partnerOnly = groups.length > 0 && groups.every((g) => isPartnerGroup(g) || g === PARTNER_GROUP);
    const viewer = (await memberOf(req)) ?? (await wiring.serviceAccountOf(req));
    const managesProgrammes = !!viewer && partnerOnly
      && evaluate({ userId: viewer.id, groups: viewer.groups, role: viewer.role as Role }, 'programme.manage', ['*'], await store.listGrants());
    if (!managesProgrammes && !(await wiring.requireAction(req, res, 'policy.edit'))) return;
    const id = typeof body?.template === 'string' ? body.template : '';
    const entry = (await servedIndex.forCaller({ groups })).index.assets?.find((a) => a.id === id && (a.type === 'template' || a.type === RULES_TOOL_TYPE));
    const toolId = (entry?.meta as { toolId?: unknown } | undefined)?.toolId;
    if (!entry || typeof toolId !== 'string') return sendError(res, 404, 'NOT_FOUND', 'these groups do not get that template');
    try {
      const out = await renderTool({ config, instanceCatalogVersion, worker: renderWorker, signer: null, hostedResolver: hostedAssetResolverFor(groups) }, {
        toolId, format: 'svg', query: entry.type === 'template' ? queryFromInputs({ template: id }) : '',
        principal: { groups, role: roleFromGroups(groups, config.idp.roleGroups) }, profile: {}, overlays: await store.listOverlays(), watermarkPreview: true,
      });
      res.writeHead(200, { ...INERT_BYTE_HEADERS, 'content-type': out.mime, 'cache-control': 'no-store' });
      res.end(Buffer.from(out.bytes));
    } catch (e) {
      if (!(e instanceof RenderError)) throw e;
      sendError(res, e.status, e.code, e.message);
    }
  });

  // ── telemetry ─────────────────────────────────────────────────────────────
  router.add('POST', '/api/v1/telemetry', async (req, res) => {
    if (config.policy.telemetry === 'off') return sendJson(res, 202, { accepted: 0 });
    const user = await memberOf(req);
    const p = await principalOf(req);
    if (!user && p?.kind !== 'guest') return sendError(res, 401, 'UNAUTHORIZED', 'telemetry is session-scoped');
    const body = (await readJson(req)) as { events?: RawEvent[] } | null;
    const raw = Array.isArray(body?.events) ? body.events.slice(0, 500) : [];
    const policy = { level: config.policy.telemetry, attribution: config.policy.telemetryAttribution };
    const userCtx = user ? { id: user.id, ...(user.telemetryConsent !== undefined ? { telemetryConsent: user.telemetryConsent } : {}) } : null;
    const events = raw
      .map((e) => sanitizeEvent(e, policy, userCtx))
      .filter((e): e is NonNullable<typeof e> => e !== null);
    await store.putEvents(events);
    sendJson(res, 202, { accepted: events.length });
  });

  router.add('POST', '/api/v1/telemetry/consent', async (req, res) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const body = (await readJson(req)) as { consent?: boolean } | null;
    await store.setTelemetryConsent(user.id, body?.consent === true);
    await audit(`user:${user.id}`, 'telemetry.consent', 'profile', { consent: body?.consent === true });
    sendJson(res, 200, { consent: body?.consent === true });
  });
}
