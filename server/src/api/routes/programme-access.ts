/** Who a request goes to, programme people, folders and rights. */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { noticeContext } from '../../access/messages.ts';
import { createProjectRequests } from '../../agents/project-requests.ts';
import type { ApprovalRecorder } from '../../approvals/approval-recorder.ts';
import { createApproval, currentStep, isEligible, normalizeChain, stepOf } from '../../approvals/engine.ts';
import {
  registerExportReviewMatch, templateFixedValues, templateOpenInputs, templateVariantDigest,
} from '../../approvals/export-review-match.ts';
import {
  type ApprovedFileDeps, type ExportReviewSubject, approvalArtifactPolicy, describeExportReview,
  describeRenderReview, freezeRenderBytes, heldArtifactBytes, parseExportReview,
} from '../../approvals/export-review.ts';
import type { AuditEvent, AuditEventBody } from '../../audit/chain.ts';
import { mayUseTool } from '../../automation/effective-contract.ts';
import { type TemplateIntentManifest, checkTemplateIntents } from '../../automation/intents.ts';
import { type BlobStore, readBlobBody } from '../../blobs/types.ts';
import { createBrandChrome } from '../../brand/chrome.ts';
import { managedRuleContext, projectRuleOverlay } from '../../brand/rules.ts';
import type { BrandService } from '../../brand/service.ts';
import { MAX_MEMBERS as COLLECTION_MAX_MEMBERS } from '../../catalog/collections.ts';
import type { Federation } from '../../catalog/federation.ts';
import { type InstanceAssetRecord, instanceAssetVisible, submissionServable } from '../../catalog/instance-assets.ts';
import type { AssetIndexEntry, AssetState } from '../../catalog/lifecycle.ts';
import type { PartnerRightsState } from '../../catalog/rights-mode.ts';
import { registerCatalogRightsRoutes } from '../../catalog/rights-routes.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import type { InstanceTool } from '../../catalog/signing.ts';
import { type SourceReviewSubject, sourceReviewFormat } from '../../catalog/source-review.ts';
import { MAX_DATA_SUBMISSION_BYTES } from '../../catalog/submit-data.ts';
import { type RulesToolSubmitter, submitAsset } from '../../catalog/submit.ts';
import {
  type RenderTemplate, isPublishedTemplateRef, templateOverlay, templateSeed, templateValues,
} from '../../catalog/templates.ts';
import type { AssetVersionRecord } from '../../catalog/versions.ts';
import type { RoomSnapshot } from '../../collab/rooms.ts';
import { type InstanceConfig, type Secrets, type SubmitPolicy, type SubmitScanHook, sessionKeys } from '../../config/instance.ts';
import { displayName, resolveMember } from '../../iam/member.ts';
import { serviceAccountFor, tokenPlacement } from '../../iam/service-tokens.ts';
import { readPrincipal } from '../../iam/sessions.ts';
import { randomId, sha256Hex } from '../../lib/crypto.ts';
import type { Notifier } from '../../notify/notify.ts';
import type { PeopleNotifier } from '../../notify/people.ts';
import { lockedValues, toolVisibleWithGrants } from '../../policy/overlay.ts';
import { defaultsFor } from '../../programmes/company-values.ts';
import { registerContainmentRoutes } from '../../programmes/containment-routes.ts';
import { registerDomainRoutes } from '../../programmes/domain-routes.ts';
import { type TxtLookup, domainOfEmail, hostDomains } from '../../programmes/domains.ts';
import { registerFolderRoutes } from '../../programmes/folder-routes.ts';
import { registerCompanyKitRoutes } from '../../programmes/kit-routes.ts';
import { DEFAULT_SURFACES, type LogoSurfaces, surfacesFromTokens } from '../../programmes/logo-checks.ts';
import { createOwnerMarks } from '../../programmes/owner-mark.ts';
import { registerProgrammePeopleRoutes } from '../../programmes/people-routes.ts';
import { createCompanyProfiles } from '../../programmes/profile-routes.ts';
import { registerRightsRoutes } from '../../programmes/rights-routes.ts';
import { exitRightsChoices } from '../../programmes/rights.ts';
import { registerProgrammeRoutes } from '../../programmes/routes.ts';
import { registerTemplateRoutes } from '../../programmes/template-routes.ts';
import {
  PARTNER_GROUP, PROGRAMME_GROUP_PREFIX, isProgrammeGroup, isProgrammeScoped, programmeGroupsOf,
  setCompanyProgrammes,
} from '../../programmes/types.ts';
import { createViewAs } from '../../programmes/view-as.ts';
import { type Role, evaluate, grantDecision } from '../../rbac/evaluate.ts';
import { type Profile, loadEngine } from '../../render/contract.ts';
import { renderInputsDigest } from '../../render/inputs-digest.ts';
import { RenderResourceError, type RenderSpec } from '../../renders/types.ts';
import type { ApiTokenRecord, InvitationProject, Store, UserRecord } from '../../store/types.ts';
import { type UploadRecord, liveUpload, uploadOwner } from '../../uploads/scoped.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import type { IssueResult } from './invitations.ts';
import { serializeApproval, type ActorInfo } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface ProgrammeAccessRoutesWiring {
  readonly store: Store;
  readonly presentedServiceToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | false | null>;
  readonly instanceToolsFor: (groups: string[]) => Promise<Map<string, InstanceTool>>;
  readonly config: InstanceConfig;
  readonly router: ReturnType<typeof createRouter>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly blobs: BlobStore;
  readonly publishedTemplateFor: (groups: string[], id: string) => Promise<RenderTemplate | null>;
  readonly templateFromRecord: (id: string, entry: AssetIndexEntry, rec: Awaited<ReturnType<(id: string) => Promise<InstanceAssetRecord | null>>>) => Promise<RenderTemplate | null>;
  readonly brand: BrandService;
  readonly approvalRecorder: ApprovalRecorder;
  readonly agentRequests: ReturnType<typeof createProjectRequests>;
  readonly notifier: Notifier;
  readonly listCollabRooms: (() => RoomSnapshot[]) | undefined;
  readonly secrets: Secrets;
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly viewAs: ReturnType<typeof createViewAs>;
  readonly auditBody: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => AuditEventBody;
  readonly kitVisible: (groups: string[], assetId: string) => Promise<boolean>;
  readonly people: PeopleNotifier;
  readonly issueInvitation: (actor: UserRecord, input: { email: string; groups: string[]; projects: InvitationProject[]; expiresAt?: string; createdVia: 'console' | 'project' | 'request'; passwordSetup?: boolean; accountsChecked?: boolean; reinviteOf?: string; }) => Promise<IssueResult>;
  readonly inviteProviders: () => string[];
  readonly resolveTxt: TxtLookup;
  readonly providersReady: Promise<void>;
  readonly federation: Federation;
  readonly servedIndex: ServedIndexer;
  readonly partnerRightsReady: Promise<PartnerRightsState>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly scopedCaller: (user: { groups: string[]; role?: string; } | null | undefined) => boolean;
  readonly notAvailable: (res: ServerResponse) => void;
  readonly callerSeesAsset: (user: UserRecord, rawId: string) => Promise<boolean>;
  readonly catalogBytesGate: (govId: string, useWindow: boolean) => Promise<{ state: AssetState; blocked: boolean; }>;
  readonly assetVersionRows: (rec: InstanceAssetRecord) => Promise<AssetVersionRecord[]>;
  readonly renderProfileOf: (user: UserRecord | null) => Profile;
  readonly automationMayUse: (caller: NonNullable<Awaited<ReturnType<(req: IncomingMessage) => Promise<{ user: UserRecord | null; profile: Profile; principal: string; groups: string[]; } | null>>>>, toolId: string) => Promise<boolean>;
  readonly currentRenderCaller: (principal: string, request: RenderSpec) => Promise<{ user: UserRecord; principal: string; groups: string[]; profile: Profile; }>;
  readonly brandChrome: ReturnType<typeof createBrandChrome>;
  readonly submitDeps: (submitter: { id: string; groups: string[]; role?: string; }) => { toolLookup: (toolId: string) => Promise<{ name?: string | undefined; inputs: string[]; } | null>; rulesTools: RulesToolSubmitter; fetchImpl?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined; scanHook?: SubmitScanHook | undefined; store: Store; blobs: BlobStore; policy: SubmitPolicy; mayPublishDirect: () => Promise<boolean>; onHeadMoved: (rec: InstanceAssetRecord, submitter: { id: string; }) => Promise<void>; mayMoveHead: (rec: InstanceAssetRecord, submitter: { id: string; }) => Promise<boolean>; duplicateVisible: (submitter: { groups: string[]; role?: string; }, rec: InstanceAssetRecord) => Promise<boolean>; };
  readonly trimVersionHistory: (rec: InstanceAssetRecord) => Promise<number>;
  readonly loadAssetIndexById: (pack: string) => Promise<Map<string, AssetIndexEntry>>;
  readonly COLLECTION_ZIP_MAX_BYTES: number;
}

export function registerProgrammeAccessRoutes(wiring: ProgrammeAccessRoutesWiring) {
  const { store, presentedServiceToken, instanceToolsFor, config, router, memberOf, requireAction, audit, blobs, publishedTemplateFor, templateFromRecord, brand, approvalRecorder, agentRequests, notifier, listCollabRooms, secrets, sessionVerify, viewAs, auditBody, kitVisible, people, issueInvitation, inviteProviders, resolveTxt, providersReady, federation, servedIndex, partnerRightsReady, serviceAccountOf } = wiring;

  // ── approvals (plans/05) ──────────────────────────────────────────────────
  const userGroupsMap = async (): Promise<Map<string, string[]>> => {
    const map = new Map<string, string[]>();
    for (const u of await store.listUsers()) map.set(u.id, u.groups);
    return map;
  };

  // id → {name,email} so serializeApproval can resolve opaque actor ids to
  // display names for the console's stepper.
  const actorsMap = async (): Promise<Map<string, ActorInfo>> => {
    const map = new Map<string, ActorInfo>();
    for (const u of await store.listUsers()) {
      map.set(u.id, { name: displayName(u), email: u.email });
    }
    // A token that asked (plans/82 M7) reads as the agent it is, never as a person.
    for (const t of await store.listApiTokens()) map.set(`svc_${t.id}`, { name: await askerOf(serviceAccountFor(t)), email: '' });
    return map;
  };
  /** The longest token label an approver's notice prints, in characters. */
  const ASKER_LABEL_MAX = 40;
  /** Who asked, as an approver reads it: a person's address, or a token as the agent
   *  it is ("Northwind IT's agent (Rita's agent)"), with its label and company or
   *  programme. Never a person behind a token. */
  const askerOf = async (user: UserRecord): Promise<string> => {
    if (!user.id.startsWith('svc_')) return user.email;
    const token = await store.getApiToken(user.id.slice('svc_'.length));
    if (!token) return 'A service token';
    // The label in brackets, cut short so a long one cannot swamp the notice, and left out when there is none.
    const label = token.label.replace(/\s+/g, ' ').trim();
    const named = label.length > ASKER_LABEL_MAX ? `${label.slice(0, ASKER_LABEL_MAX - 3).trimEnd()}...` : label;
    const inBrackets = named ? ` (${named})` : '';
    const placed = tokenPlacement(token);
    if (placed.companyId) {
      const company = (await store.listCompanies()).find((c) => c.id === placed.companyId);
      if (company) return `${company.name}'s agent${inBrackets}`;
    }
    if (placed.programmeId) {
      const programme = await store.getProgramme(placed.programmeId);
      if (programme) return `An agent for ${programme.name}${inBrackets}`;
    }
    return named ? `The service token ${named}` : 'A service token';
  };
  /** The service token on this request when it holds approvals.request, else null. */
  const approvalAskingToken = async (req: IncomingMessage): Promise<{ record: ApiTokenRecord; user: UserRecord } | null> => {
    const token = await presentedServiceToken(req);
    return token && token.record.scopes?.includes('approvals.request') ? token : null;
  };

  /**
   * The approval chains that belong to a partner programme member (plans/357 W1):
   * the chain bound to each tool they may use, and the chains their programmes
   * list. A programme token asks through the same two (submitTokenReview), so a
   * partner, in person or as an agent, never reaches an internal chain by name.
   * `partnerActionClosed` cannot draw this line, because reading a chain and
   * asking for review are not actions a role or grant names. A rules tool their
   * feed carries counts as one they may use, with no grant, by the rule
   * automationMayUse applies when they render or ask about one.
   */
  const partnerChains = async (user: UserRecord): Promise<ReadonlySet<string>> => {
    const [overlays, grants, published] = await Promise.all([store.listOverlays(), store.listGrants(), instanceToolsFor(user.groups)]);
    const own = new Set<string>();
    for (const [toolId, overlay] of overlays) {
      const bound = overlay.enforce?.escalation;
      if (bound && mayUseTool(user, toolId, overlays, grants, config.policy.defaultAccessMode, published.has(toolId))) own.add(bound);
    }
    for (const group of programmeGroupsOf(user.groups)) {
      for (const id of (await store.getProgramme(group.slice(PROGRAMME_GROUP_PREFIX.length)))?.approvalChains ?? []) own.add(id);
    }
    return own;
  };

  // Chains: any member may read the catalogue of chains; editing one is policy.edit.
  // A partner programme member reads only the chains of their own programme, the
  // way a partner's catalog list holds only what their feed holds.
  router.add('GET', '/api/v1/chains', async (req, res) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const chains = await store.listChains();
    if (!wiring.scopedCaller(user)) return sendJson(res, 200, { chains });
    const own = await partnerChains(user);
    sendJson(res, 200, { chains: chains.filter((chain) => own.has(chain.id)) });
  });

  router.add('PUT', '/api/v1/chains/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'policy.edit');
    if (!user) return;
    const chain = normalizeChain(ctx.params.id as string, await readJson(req));
    if (!chain) return sendError(res, 400, 'INVALID_INPUT', 'a chain needs at least one step, each with approver groups and a valid rule');
    chain.version = ((await store.getChain(chain.id))?.version ?? 0) + 1;
    await store.putChain(chain);
    await audit(`user:${user.id}`, 'chain.edit', `chain:${chain.id}`, { steps: chain.steps.length });
    sendJson(res, 200, chain);
  });

  router.add('POST', '/api/v1/chains/preview', async (req, res) => {
    const actor = await requireAction(req, res, 'policy.edit');
    if (!actor) return;
    const body = await readJson(req) as { id?: string } | null;
    const chain = normalizeChain(typeof body?.id === 'string' ? body.id : 'preview', body);
    if (!chain) return sendError(res, 400, 'INVALID_INPUT', 'Enter a valid chain before previewing.');
    const [users, grants] = await Promise.all([store.listUsers(), store.listGrants()]);
    const steps = chain.steps.map(step => {
      const eligible = users.filter(user => !user.disabledAt && isEligible(step, user.groups)
        && evaluate({ userId: user.id, role: user.role as Role, groups: user.groups }, 'approval.act', [`chain:${chain.id}`, '*'], grants));
      const required = typeof step.rule === 'object' ? step.rule.quorum : 1;
      const otherEligibleCount = eligible.filter(user => user.id !== actor.id).length;
      return { name: step.name, eligibleCount: eligible.length, otherEligibleCount,
        required, viable: otherEligibleCount >= required };
    });
    sendJson(res, 200, { steps, viable: steps.every(step => step.viable) }, { 'cache-control': 'no-store' });
  });

  // Nominatable approvers for a chain step - what the shell's "Request approval"
  // dialog searches. Member-accessible: it reveals ONLY people already designated
  // as approvers for that step (id + display name), never the wider directory, so
  // a requester can nominate without `catalog`/admin visibility into everyone.
  // A partner programme member asks only about their own programme's chains
  // (partnerChains); any other chain answers as missing, so the reply never says
  // which internal chains exist.
  router.add('GET', '/api/v1/approvals/approvers', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const chainId = ctx.url.searchParams.get('chainId');
    if (!chainId) return sendError(res, 400, 'INVALID_INPUT', 'chainId required');
    if (wiring.scopedCaller(user) && !(await partnerChains(user)).has(chainId)) return wiring.notAvailable(res);
    const chain = await store.getChain(chainId);
    if (!chain) return sendError(res, 404, 'NOT_FOUND', 'no such chain');
    const stepIndex = Math.max(0, Number(ctx.url.searchParams.get('step') ?? 0) || 0);
    const step = stepOf(chain, stepIndex);
    if (!step) return sendError(res, 404, 'NOT_FOUND', 'no such step');
    const grants = await store.listGrants();
    const subjectRef = ctx.url.searchParams.get('subjectRef') ?? '';
    const approvers = (await store.listUsers())
      .filter((u) => !u.disabledAt && u.id !== user.id && isEligible(step, u.groups)
        && evaluate({ userId: u.id, role: u.role as Role, groups: u.groups }, 'approval.act', [`chain:${chain.id}`, subjectRef, '*'], grants))
      .map((u) => ({ id: u.id, name: displayName(u) }));
    sendJson(res, 200, { chainId, step: stepIndex, stepName: step.name, groups: step.approvers.groups, approvers });
  });

  // Source subjects are checked as a whole. Omitting a hidden member, even from
  // a count, would disclose the membership of a private proof.
  const seesSourceReview = async (user: UserRecord, subject: SourceReviewSubject): Promise<boolean> => {
    for (const file of subject.files) if (!await wiring.callerSeesAsset(user, file.assetId)) return false;
    return true;
  };
  const sourceReviewAvailable = async (user: UserRecord, subject: SourceReviewSubject): Promise<boolean> => {
    let total = 0;
    for (const file of subject.files) {
      if (!await wiring.callerSeesAsset(user, file.assetId) || (await wiring.catalogBytesGate(file.assetId, false)).blocked) return false;
      const rec = await store.getInstanceAsset(file.assetId);
      if (!rec || rec.origin || !submissionServable(rec) || !instanceAssetVisible(rec, user.groups)
        || (rec.entry.formats ?? []).some(format => format.format === file.format && format.rendition)) return false;
      const format = sourceReviewFormat(file, await wiring.assetVersionRows(rec));
      if (!format || format.size > 64 * 1024 * 1024 || total + format.size > 128 * 1024 * 1024) return false;
      const blob = await blobs.get(format.blobId);
      if (!blob) return false;
      const bytes = await readBlobBody(blob.body, Math.min(64 * 1024 * 1024, 128 * 1024 * 1024 - total));
      total += bytes.length;
      if (sha256Hex(bytes) !== file.sha256) return false;
    }
    return seesSourceReview(user, subject);
  };

  // The server's own reading of the values a request reports: the version it
  // serves, and the digest under the render path's normalisation. The values go
  // no further than this function, and a digest from the client is never read.
  /** A published template as a request about it reads it: from the asker's own feed,
   *  or, for the brand team that manages a programme it is published to, from its
   *  record, because they publish it without being in the programme (plans/82 M7). */
  const templateForReview = async (user: UserRecord, id: string): Promise<RenderTemplate | null> => {
    const own = await publishedTemplateFor(user.groups, id);
    if (own) return own;
    const rec = await store.getInstanceAsset(id);
    if (!rec || rec.entry.type !== 'template' || !submissionServable(rec)) return null;
    const programmes = (Array.isArray(rec.groups) ? rec.groups : []).filter(isProgrammeGroup).map((g) => `programme:${g.slice(PROGRAMME_GROUP_PREFIX.length)}`);
    if (!evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'programme.manage', [...programmes, '*'], await store.listGrants())) return null;
    return templateFromRecord(id, rec.entry, rec);
  };
  const exportReviewInputs = async (user: UserRecord, toolId: string, format: string, query: string | undefined) => {
    const engine = await loadEngine();
    let tool: Awaited<ReturnType<typeof engine.loadTool>>;
    try { tool = await engine.loadTool(toolId, (path: string) => readFile(join(config.instance.pack, 'tools', path), 'utf8')); }
    catch { return { toolVersion: null, inputsDigest: null, inputsGap: 'tool-not-in-pack' as const }; }
    const toolVersion = String(tool.manifest.version);
    if (query === undefined) return { toolVersion, inputsDigest: null, inputsGap: 'values-not-sent' as const };
    try {
      const expanded = await engine.expandQuery(query);
      const state = engine.parseUrlState(expanded, tool.manifest);
      const rules = await managedRuleContext(brand.current() ?? await brand.snapshot(), toolId, format);
      const original = (await store.listOverlays()).get(toolId);
      // One approval for a template's variants (plans/82 M7): a request or a match that
      // names a published template of this tool is keyed on the template's fixed inputs,
      // as the render will be.
      const templateRef = new URLSearchParams(expanded).get('template');
      const overlay = rules ? projectRuleOverlay(original, rules, user.groups) : original;
      if (original?.enforce?.approvalCovers === 'template-variants' && isPublishedTemplateRef(templateRef)) {
        const template = await templateForReview(user, templateRef);
        const open = template && template.toolId === toolId ? templateOpenInputs(template, original.bindings) : null;
        if (template && open) {
          const ids = (tool.manifest.inputs as { id: string }[]).map((input) => input.id);
          const start = { ...templateSeed(defaultsFor(original, user.groups), ids), ...templateSeed(template.values, ids) };
          const fixed = templateFixedValues(ids, open, start, lockedValues(templateOverlay(overlay, template, user.groups, ids), user.groups));
          return { toolVersion, inputsDigest: templateVariantDigest(template, open, fixed), covers: 'template-variants' as const, templateRef: { id: template.id, version: template.version, name: template.name } };
        }
      }
      return { toolVersion, inputsDigest: renderInputsDigest(engine, tool.manifest, state.values as Record<string, unknown>, overlay, user.groups, wiring.renderProfileOf(user)) };
    } catch { return { toolVersion, inputsDigest: null, inputsGap: 'values-unreadable' as const }; }
  };
  const approvedFileDeps: ApprovedFileDeps = {
    blobs, store, policy: approvalArtifactPolicy(config), recorder: approvalRecorder,
    onSettled: async (settled) => {
      const record = settled.exportReview!.credentialRecord!;
      await audit('system', 'approval.credential', `approval:${settled.id}`, record.state === 'recorded'
        ? { state: record.state, reviewedSha256: settled.exportReview!.sha256, approvedSha256: record.sha256 }
        : { state: record.state, reason: record.reason, reviewedSha256: settled.exportReview!.sha256 });
    },
  };

  /** Check an export-review request and describe its subject, writing nothing. */
  const prepareExportReview = async (req: IncomingMessage, res: ServerResponse, user: UserRecord, chainId: string, raw: unknown): Promise<{ subject: ExportReviewSubject; upload: UploadRecord } | null> => {
    const refuse = (status: number, code: string, message: string) => { sendError(res, status, code, message); return null; };
    const policy = approvalArtifactPolicy(config);
    if (!policy.enabled) return refuse(404, 'NOT_FOUND', 'This instance does not take a file with a request.');
    const request = parseExportReview(raw);
    if (!request) return refuse(400, 'INVALID_INPUT', 'An export review needs uploadId, checksum, toolId and format.');
    const grants = await store.listGrants();
    if (!evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'export.request', [`tool:${request.toolId}`, '*'], grants)) return refuse(403, 'FORBIDDEN', 'export.request required');
    if (!await wiring.automationMayUse({ user, groups: user.groups, profile: {}, principal: `user:${user.id}` }, request.toolId)) return refuse(403, 'FORBIDDEN', 'You cannot use this tool.');
    const bound = (await store.listOverlays()).get(request.toolId)?.enforce?.escalation;
    if (bound && bound !== chainId) return refuse(400, 'CHAIN_NOT_BOUND', 'This tool goes through a different approval chain.');
    const upload = await store.getUpload(request.uploadId);
    if (!upload || upload.scope !== 'approval-artifact' || upload.owner !== uploadOwner(user)) return refuse(404, 'NOT_FOUND', 'no such upload');
    if (!upload.ready || !liveUpload(upload)) return refuse(409, 'UPLOAD_NOT_READY', 'Finish sending the file first.');
    if (upload.checksum !== request.checksum) return refuse(409, 'UPLOAD_CHANGED', 'That upload holds a different file.');
    if (upload.size > policy.maxFileBytes) return refuse(413, 'UPLOAD_TOO_LARGE', `A request can carry at most ${policy.maxFileBytes} bytes.`);
    if (heldArtifactBytes(await store.listApprovals()) + upload.size > policy.instanceBudgetBytes) return refuse(413, 'APPROVAL_ARTIFACT_BUDGET', 'This instance has no room for another request file.');
    const inputs = await exportReviewInputs(user, request.toolId, request.format, request.query);
    const subject = await describeExportReview(blobs, upload, request, inputs, agentRequests.principal(req) ? 'agent-delegated' : 'member-session', new Date().toISOString());
    if (!subject) return refuse(422, 'ARTIFACT_FORMAT_MISMATCH', `That file is not a ${request.format} file.`);
    return { subject, upload };
  };

  /**
   * A service token's export review of one of its own finished renders (plans/82
   * M7). Nobody is nominated: the chain's eligible approvers decide. The chain is
   * the tool's bound escalation chain; with none, a chain the token's programme
   * lists; a partner's agent never reaches an internal chain by name. An internal
   * token may name any chain, as a person may.
   */
  const submitTokenReview = async (res: ServerResponse, asking: { record: ApiTokenRecord; user: UserRecord },
    body: { subjectType?: string; title?: string; chainId?: string; nominees?: unknown; exportReview?: unknown } | null): Promise<void> => {
    const { user, record } = asking;
    const actor = `service:${user.id}`;
    if (body?.subjectType !== 'export-review') return sendError(res, 400, 'INVALID_INPUT', 'A service token asks only for an export review of one of its own renders.');
    if (body.nominees !== undefined && (!Array.isArray(body.nominees) || body.nominees.length)) return sendError(res, 400, 'NOMINEES_NOT_FOR_TOKEN', 'A service token nominates nobody. The chain\'s approvers decide.');
    const renderId = (body.exportReview as { renderId?: unknown } | undefined)?.renderId;
    if (typeof renderId !== 'string' || !/^rnd_[A-Za-z0-9_-]{1,64}$/.test(renderId)) return sendError(res, 400, 'INVALID_INPUT', 'exportReview needs the renderId of one of this token\'s finished renders.');
    const policy = approvalArtifactPolicy(config);
    if (!policy.enabled) return sendError(res, 404, 'NOT_FOUND', 'This instance does not take a file with a request.');
    const render = await store.getRender(renderId, actor);
    if (!render) return sendError(res, 404, 'NOT_FOUND', 'no such render');
    if (render.state !== 'succeeded' || !render.output) return sendError(res, 409, 'RENDER_NOT_SUCCEEDED', 'render has no successful output');
    if (render.output.revokedAt) return sendError(res, 410, 'OUTPUT_REVOKED', 'Output access ended');
    if (render.output.expiredAt) return sendError(res, 410, 'OUTPUT_EXPIRED', 'output retention has removed this output');
    try { await wiring.currentRenderCaller(actor, render.request); }
    catch (error) { if (error instanceof RenderResourceError) return sendError(res, error.status, error.code, error.message); throw error; }
    const toolId = render.request.toolId, format = render.request.format;
    // The approvals.request scope is what lets a token ask, so no allow grant is
    // needed; an explicit export.request deny still refuses, as it refuses a person.
    if (grantDecision({ userId: user.id, groups: user.groups }, 'export.request', [`tool:${toolId}`, '*'], await store.listGrants()) === 'deny') {
      return sendError(res, 403, 'FORBIDDEN', 'export.request is denied for this tool');
    }
    // The chain: bound to the tool, else one the programme lists.
    const placed = tokenPlacement(record);
    const bound = (await store.listOverlays()).get(toolId)?.enforce?.escalation;
    let chainId: string | undefined;
    if (bound) {
      if (body.chainId !== undefined && body.chainId !== bound) return sendError(res, 400, 'CHAIN_NOT_BOUND', 'This tool goes through a different approval chain.');
      chainId = bound;
    } else if (placed.partner) {
      const listed = placed.programmeId ? (await store.getProgramme(placed.programmeId))?.approvalChains ?? [] : [];
      chainId = typeof body.chainId === 'string' ? (listed.includes(body.chainId) ? body.chainId : undefined) : listed.length === 1 ? listed[0] : undefined;
      if (!chainId) return sendError(res, 403, 'CHAIN_NOT_FOR_PROGRAMME', listed.length > 1 && body.chainId === undefined
        ? `Name one of this programme's chains: ${listed.join(', ')}.` : 'This programme lists no approval chain this token may ask through.');
    } else chainId = typeof body.chainId === 'string' ? body.chainId : undefined;
    if (!chainId) return sendError(res, 400, 'INVALID_INPUT', 'chainId required');
    const chain = await store.getChain(chainId);
    if (!chain) return sendError(res, 404, 'NOT_FOUND', 'no such chain');
    const blob = await blobs.get(render.output.ref);
    if (!blob) return sendError(res, 410, 'OUTPUT_UNAVAILABLE', 'retained render output is unavailable');
    const bytes = await readBlobBody(blob.body, render.output.size).catch(() => null);
    if (!bytes || bytes.byteLength !== render.output.size || sha256Hex(bytes) !== render.output.sha256) return sendError(res, 409, 'OUTPUT_INTEGRITY', 'retained output no longer matches its receipt');
    if (bytes.byteLength > policy.maxFileBytes) return sendError(res, 413, 'UPLOAD_TOO_LARGE', `A request can carry at most ${policy.maxFileBytes} bytes.`);
    if (heldArtifactBytes(await store.listApprovals()) + bytes.byteLength > policy.instanceBudgetBytes) return sendError(res, 413, 'APPROVAL_ARTIFACT_BUDGET', 'This instance has no room for another request file.');
    // Only the render's own receipt says what these bytes were made from: the tool
    // version that ran and, under until-approved, the digest the render took. The
    // tool's current version and policy are never read here, so an approval of an
    // older file cannot clear renders from a newer tool. A render made without
    // until-approved has no digest, and its approval is of this file alone.
    const evidence = render.output.evidence;
    // A render keyed on its template's variants (plans/82 M7) asks for the template,
    // and the request records it with the template's name, for the reviewer's card.
    const variant = evidence?.untilApproved?.covers === 'template-variants' ? evidence.untilApproved.template : undefined;
    const variantName = variant ? (await store.getInstanceAsset(variant.id))?.entry.name : undefined;
    const exportReview = describeRenderReview(bytes, { toolId, format, name: `${render.id}.${format}`,
      toolVersion: evidence?.tool?.version ?? null, inputsDigest: evidence?.untilApproved?.inputsDigest ?? null,
      ...(variant ? { covers: 'template-variants' as const, templateRef: { id: variant.id, version: variant.version, ...(typeof variantName === 'string' ? { name: variantName } : {}) } } : {}),
    }, new Date().toISOString());
    if (!exportReview) return sendError(res, 422, 'ARTIFACT_FORMAT_MISMATCH', `That file is not a ${format} file.`);
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : `${toolId} (${format})`;
    const approval = createApproval({ id: `apr_${randomId(8)}`, subjectType: 'export-review', subjectRef: `export-review:${exportReview.fingerprint}`, title, chain, nominees: [], createdBy: user.id, now: new Date().toISOString() });
    try { await freezeRenderBytes(blobs, bytes, approval.id, exportReview); }
    catch { return sendError(res, 503, 'ARTIFACT_STORE_FAILED', 'The file could not be kept with the request. Nothing was asked.'); }
    approval.exportReview = exportReview;
    await store.putApproval(approval);
    await audit(actor, 'approval.submit', `approval:${approval.id}`, {
      chainId: chain.id, subjectType: approval.subjectType, renderId: render.id, sha256: exportReview.sha256, size: exportReview.size, format, toolId,
    });
    const step0 = currentStep(approval);
    const asker = await askerOf(user);
    const [users, grants] = await Promise.all([store.listUsers(), store.listGrants()]);
    const reviewers = users.filter((candidate) => !candidate.disabledAt && !!step0 && isEligible(step0, candidate.groups)
      && evaluate({ userId: candidate.id, groups: candidate.groups, role: candidate.role as Role }, 'approval.act', [`chain:${chain.id}`, approval.subjectRef, '*'], grants));
    if (step0) {
      await store.putMessage({
        id: `msg_${randomId(8)}`, kind: 'approval', severity: 'action', audience: { groups: step0.approvers.groups },
        title: `Approval requested: ${approval.title}`,
        body: `${asker} asked for your review on the “${step0.name}” step.`,
        cta: { label: 'Review', url: '/admin#/approvals' },
        data: { kind: 'export-review', approvalId: approval.id, stepIndex: String(approval.stepIndex) },
        dismissible: true,
      });
    }
    notifier.email(reviewers.map((u) => u.email), `Approval requested: ${approval.title}`,
      `${asker} asked for review on the “${step0?.name ?? 'first'}” step.\n\nReview it: ${config.instance.baseUrl}/admin#/approvals`);
    notifier.event('approval.requested', { id: approval.id, title: approval.title, chainId: chain.id, by: actor });
    sendJson(res, 201, serializeApproval(approval, user.id, 'mine', await actorsMap()));
  };

  registerContainmentRoutes(router, {
    store, instance: config.instance.name + ' (' + config.instance.baseUrl + ')', rooms: listCollabRooms,
    allowNew: process.env.LW_PARTNER_HOLDS !== 'off', secret: secrets.session,
    recent: req => {
      const principal = readPrincipal(req.headers.cookie, sessionVerify);
      if (principal?.kind !== 'member') return false;
      const at = principal.user.authenticatedAt ?? (config.dev.enabled && principal.user.sub.startsWith('dev:') ? principal.user.authAt : undefined);
      return typeof at === 'number' && at <= Date.now() && at > Date.now() - 10 * 60_000;
    },
    session: req => req.headers.authorization || agentRequests.principal(req) || viewAs.viewing(req)
      ? Promise.resolve(null) : resolveMember(store, req.headers.cookie, sessionVerify),
  });
  registerProgrammeRoutes(router, {
    store, requireAction, audit, instanceTokenLimits: config.automation.tokenLimits, rightsChoices: exitRightsChoices(store, auditBody),
    toolIds: async () => {
      try {
        const index = JSON.parse(await readFile(join(config.instance.pack, 'catalog', 'tools', 'index.json'), 'utf8')) as { tools?: Array<{ id?: unknown }> };
        return (index.tools ?? []).flatMap((t) => typeof t?.id === 'string' ? [t.id] : []);
      } catch { return []; }
    },
  });

  // The company-to-programme map input rules read (programmes/types.ts):
  // loaded now, kept by the company routes, reloaded by the minute sweep.
  void store.listCompanies().then(setCompanyProgrammes, () => undefined);
  // Partner company profiles (plans/82 M3): the guest brand a partner's pieces
  // carry. The contrast check reads the lead brand's surfaces from the active
  // design system's tokens, once per tokens document.
  const surfaceCache = new WeakMap<object, Promise<LogoSurfaces>>();
  const companyProfiles = createCompanyProfiles({
    store, blobs, notifier, baseUrl: config.instance.baseUrl, requireAction, memberOf, audit,
    surfaces: async () => {
      const tokens = (await wiring.brandChrome.public().catch(() => null))?.tokens;
      if (!tokens || typeof tokens !== 'object') return DEFAULT_SURFACES;
      let read = surfaceCache.get(tokens);
      if (!read) { read = surfacesFromTokens(tokens).catch(() => DEFAULT_SURFACES); surfaceCache.set(tokens, read); }
      return read;
    },
    submitLogo: async (submitter, input) => {
      const outcome = await submitAsset(wiring.submitDeps(submitter), { ...input, submitter });
      if (outcome.ok) await wiring.trimVersionHistory(outcome.record).catch(() => 0);
      return outcome;
    },
  });
  companyProfiles.register(router);
  const companyKits = registerCompanyKitRoutes(router, {
    store, blobs, notifier, baseUrl: config.instance.baseUrl, requireAction, memberOf, audit,
    kitVisible,
    submitKit: async (input) => {
      const outcome = await submitAsset(wiring.submitDeps(input.submitter), input);
      if (outcome.ok) await wiring.trimVersionHistory(outcome.record).catch(() => 0);
      return outcome;
    },
  });
  registerProgrammePeopleRoutes(router, {
    store, requireAction, audit, people, noticeContext: (now) => noticeContext(config, now),
    // Ending a partnership, or deleting a company, withdraws its share anyway
    // choices (plans/82 M4 and M5), each with its audit row in one transaction.
    rightsChoices: exitRightsChoices(store, auditBody),
    forgetCompanyProfile: async (companyId) => {
      await companyKits.forgetCompany(companyId);
      await companyProfiles.forgetCompany(companyId);
    },
    invite: async (actor, email, groups, endsAt) => {
      // The invitation can be accepted until the membership ends, and never for
      // more than the 366 days any invitation may stay open.
      const cap = Date.now() + 366 * 24 * 3600 * 1000;
      const expiresAt = endsAt ? new Date(Math.min(Date.parse(endsAt), cap)).toISOString() : undefined;
      const issued = await issueInvitation(actor, { email, groups, projects: [], ...(expiresAt ? { expiresAt } : {}), createdVia: 'console' });
      if (issued.status === 'refused') return { status: 'refused', reason: issued.reason };
      if (issued.status === 'already-member') return { status: 'already-member' };
      return { status: issued.status === 'created' ? 'created' : 'existing', invitationId: issued.invitation.id, groups: issued.invitation.groups };
    },
    signIn: () => ({ workspace: config.instance.name, url: config.instance.baseUrl, providers: inviteProviders(), note: config.instance.inviteNote ?? null }),
    resolveTxt,
  });

  // The workspace's own mark on what it publishes (plans/82 M6, programmes/owner-mark.ts).
  const ownerMarks = createOwnerMarks({ store, audit, workspaceName: () => config.instance.name });
  /** Staff who may edit the catalog state or withdraw that mark; never a partner. */
  const mayStateMark = async (user: UserRecord): Promise<boolean> => !isProgrammeScoped(user.groups, user.role)
    && evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'catalog.edit', ['*'], await store.listGrants());

  // Templates published to a programme (plans/82 M2).
  viewAs.register(router);
  registerTemplateRoutes(router, {
    store, blobs, requireAction, audit, ownerMarks, mayStateMark,
    toolFacts: async (toolId) => {
      if (!/^[a-z0-9-]+$/i.test(toolId)) return null;
      try {
        const manifest = JSON.parse(await readFile(join(config.instance.pack, 'tools', toolId, 'tool.json'), 'utf8')) as { name?: unknown; inputs?: Array<{ id?: unknown; label?: unknown; type?: unknown }> };
        return {
          name: typeof manifest.name === 'string' ? manifest.name : toolId,
          inputs: (manifest.inputs ?? []).flatMap((i) => typeof i?.id === 'string'
            ? [{ id: i.id, label: typeof i.label === 'string' && i.label ? i.label : i.id, ...(typeof i.type === 'string' ? { type: i.type } : {}) }] : []),
        };
      } catch { return null; }
    },
    toolOpenTo: async (group, toolId) => toolVisibleWithGrants((await store.listOverlays()).get(toolId), toolId, { groups: [group, PARTNER_GROUP], role: 'member' }, await store.listGrants()),
    // A template's purposes (plans/82 M7), held by the engine's own intents.json check
    // against the base tool, with every input the template fixes set by its rules.
    checkTemplateIntents: async (toolId, raw, rules) => {
      const engine = await loadEngine();
      let manifest: TemplateIntentManifest;
      try { manifest = JSON.parse(await readFile(join(config.instance.pack, 'tools', toolId, 'tool.json'), 'utf8')); }
      catch { return { errors: [{ path: '', message: `this workspace no longer has the tool "${toolId}"` }] }; }
      return checkTemplateIntents(engine, { ...manifest, id: toolId }, raw, rules, (await store.listOverlays()).get(toolId)?.bindings);
    },
    submitVersion: async (actor, target, bytes, from) => {
      const outcome = await submitAsset(wiring.submitDeps(actor), {
        bytes, target, name: String(target.entry.name ?? target.id).slice(0, 200), submitter: { id: actor.id, groups: actor.groups, role: actor.role },
        ...(from ? { from } : {}),
      });
      if (!outcome.ok) {
        const status = outcome.code === 'QUOTA_EXCEEDED' ? 409 : outcome.code === 'SCAN_UNAVAILABLE' ? 503 : outcome.code === 'MARKED_HEAD' ? 403 : 422;
        return { ok: false, status, code: outcome.code, detail: outcome.detail };
      }
      await wiring.trimVersionHistory(outcome.record).catch(() => 0);
      return { ok: true, ...(outcome.version ? { version: outcome.version } : {}) };
    },
    submitRulesFile: async (actor, bytes, groups) => {
      const outcome = await submitAsset(wiring.submitDeps(actor), {
        bytes, type: 'rules-tool', groups, name: 'Share with rules file', submitter: { id: actor.id, groups: actor.groups, role: actor.role },
      });
      if (!outcome.ok) {
        const status = outcome.code === 'QUOTA_EXCEEDED' ? 409 : outcome.code === 'SCAN_UNAVAILABLE' || outcome.code === 'SUBMIT_CHAIN_MISSING' ? 503 : 422;
        return { ok: false, status, code: outcome.code, detail: outcome.detail };
      }
      return { ok: true, id: outcome.record.id, state: outcome.record.submission?.state ?? 'live', duplicate: outcome.duplicate };
    },
  });

  registerFolderRoutes(router, {
    store, requireAction, audit,
    fragments: async () => { await providersReady; return federation.fragments({ background: true }); },
  });
  /** Each catalog entry a caller with these groups is served, by id (plans/82 M4). */
  const entriesSeenBy = async (groups: string[]): Promise<Map<string, AssetIndexEntry>> => {
    await providersReady;
    const feed = (await servedIndex.forCaller({ groups })).index;
    return new Map((feed.assets ?? []).map((entry) => [entry.id, entry]));
  };
  // Licences (plans/82 M4): every catalog entry as its source records it, before any mark.
  const catalogEntriesForRights = async (): Promise<AssetIndexEntry[]> => {
    await providersReady;
    const frags = await federation.fragments({ background: true });
    return [...(await wiring.loadAssetIndexById(config.instance.pack)).values(), ...frags.flatMap((f) => f.fragment.assets), ...(await store.listInstanceAssets()).map((r) => r.entry)];
  };
  registerRightsRoutes(router, {
    store, requireAction, audit, auditBody, catalogEntries: catalogEntriesForRights, rightsMode: () => partnerRightsReady,
    // The report and a choice read what the audience would get with no gate,
    // so a held file is still there to count and to choose.
    feedFor: async (groups) => { await providersReady; return (await servedIndex.forCaller({ groups, ungated: true })).index; },
    extraLimits: () => ({ collectionZipBytes: wiring.COLLECTION_ZIP_MAX_BYTES, collectionMembers: COLLECTION_MAX_MEMBERS }),
    templateValues: async (id) => {
      const rec = await store.getInstanceAsset(id);
      const blob = rec?.blobs.json ? await blobs.get(rec.blobs.json) : null;
      return blob ? templateValues(await readBlobBody(blob.body, MAX_DATA_SUBMISSION_BYTES)) : null;
    },
  });
  registerCatalogRightsRoutes(router, {
    store, requireAction, audit, workspaceName: () => config.instance.name, catalogEntries: catalogEntriesForRights, mayStateMark,
    holdsAny: async (req, actions) => {
      const user = (await memberOf(req)) ?? (await serviceAccountOf(req));
      if (!user) return null;
      const grants = await store.listGrants();
      return actions.some((action) => evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, action, ['*'], grants)) ? user : null;
    },
  });

  registerDomainRoutes(router, {
    store, requireAction, audit, resolveTxt,
    // The workspace's own domains, which never feed a programme: its own
    // address, the domains a sign-in provider is limited to, and the domains
    // of the owners' and admins' addresses.
    ownDomains: async () => {
      const own = new Map<string, string>();
      for (const d of [...hostDomains(config.instance.baseUrl), ...hostDomains(config.instance.appUrl)]) own.set(d, "this workspace's address");
      for (const c of [config.idp, ...config.idp.additional]) if (c.hostedDomain && !own.has(c.hostedDomain)) own.set(c.hostedDomain, 'a sign-in provider is limited to it');
      for (const e of config.idp.bootstrapOwners ?? []) { const d = domainOfEmail(e); if (d && !own.has(d)) own.set(d, "an owner's address"); }
      for (const u of await store.listUsers()) {
        if (u.disabledAt || u.id.startsWith('svc_') || (u.role !== 'admin' && u.role !== 'owner')) continue;
        const d = domainOfEmail(u.email);
        if (d && !own.has(d)) own.set(d, "an admin's or owner's address");
      }
      return own;
    },
  });

  registerExportReviewMatch(router, {
    store, memberOf, enabled: () => approvalArtifactPolicy(config).enabled,
    mayUse: async (user, toolId) => mayUseTool(user, toolId, await store.listOverlays(), await store.listGrants(), config.policy.defaultAccessMode),
    readInputs: exportReviewInputs,
  });
  return { catalogEntriesForRights, entriesSeenBy, approvalAskingToken, askerOf, submitTokenReview, partnerChains, userGroupsMap, sourceReviewAvailable, seesSourceReview, prepareExportReview, actorsMap, approvedFileDeps, companyProfiles, companyKits, ownerMarks, mayStateMark };
}
