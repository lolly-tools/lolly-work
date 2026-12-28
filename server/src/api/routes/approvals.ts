/** Asking for a review and deciding one. */
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createProjectRequests } from '../../agents/project-requests.ts';
import {
  REVIEW_CONVERSATION_CAPABILITIES, checkDuplicateRequest, checkReminderAllowed, hasActiveOwnerNotice,
  parseFeedbackAnchor, parseIdempotencyKey, parseIsoDate, parseRevisionChanges, parseScopeChange,
  summarizeChanges,
} from '../../approvals/conversation.ts';
import {
  type Approval, type ApprovalMode, type ReviewerActionKind, type SubjectType, addReviewComment, applyAction,
  approvalRevision, createApproval, currentStep, currentSubjectRevision, eligibleForCurrentStep, isEligible,
  isEligibleForAnyStep, isTerminal, isWaitingOnRequester, nextOwnerOf, submitRevision, validateNominees,
  withdraw,
} from '../../approvals/engine.ts';
import {
  type ApprovedFileDeps, type ExportReviewSubject, approvedArtifactBytes, artifactRefusal, artifactRelation,
  artifactReviewToken, checkArtifactReviewToken, finishArtifactRemoval, freezeArtifactBytes, markArtifactRemoved,
  removeStagedArtifactParts, reviewedArtifactBytes, reviewedArtifactBytesForRevision, settleApprovedFile,
} from '../../approvals/export-review.ts';
import { APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE, replaceApproval } from '../../approvals/revision.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { createBrandPages } from '../../brand-pages/routes.ts';
import { createBrandEdits } from '../../brand/edit-routes.ts';
import type { CampaignService } from '../../campaigns/routes.ts';
import type { Federation } from '../../catalog/federation.ts';
import { type AssetIndex, type AssetIndexEntry, type AssetState, buildPathMap, combinedState } from '../../catalog/lifecycle.ts';
import { extAssetId } from '../../catalog/providers/types.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import { type SourceReviewSubject, freezeSourceReview, parseSourceReview } from '../../catalog/source-review.ts';
import type { InstanceConfig, Secrets } from '../../config/instance.ts';
import type { DeliveryReviews } from '../../delivery/review.ts';
import { displayName } from '../../iam/member.ts';
import { retireApprovalNotices } from '../../inbox/target.ts';
import { randomId } from '../../lib/crypto.ts';
import type { Notifier } from '../../notify/notify.ts';
import { registerCompanyKitRoutes } from '../../programmes/kit-routes.ts';
import { createCompanyProfiles } from '../../programmes/profile-routes.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import type { ProvenanceDoc, ProvenanceIngredient } from '../../render/provenance.ts';
import type { ApiTokenRecord, Store, UserRecord } from '../../store/types.ts';
import { type UploadRecord, removeUpload } from '../../uploads/scoped.ts';
import { INERT_BYTE_HEADERS } from '../file-delivery.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import { PARTNER_SUBJECT_TYPES, SUBJECT_TYPES, actorName, approvalStatus, serializeApproval, type ActorInfo } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface ApprovalRoutesWiring {
  readonly router: ReturnType<typeof createRouter>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly approvalAskingToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | null>;
  readonly submitTokenReview: (res: ServerResponse, asking: { record: ApiTokenRecord; user: UserRecord; }, body: { subjectType?: string; title?: string; chainId?: string; nominees?: unknown; exportReview?: unknown; } | null) => Promise<void>;
  readonly partnerChains: (user: UserRecord) => Promise<ReadonlySet<string>>;
  readonly store: Store;
  readonly userGroupsMap: () => Promise<Map<string, string[]>>;
  readonly agentRequests: ReturnType<typeof createProjectRequests>;
  readonly sourceReviewAvailable: (user: UserRecord, subject: SourceReviewSubject) => Promise<boolean>;
  readonly seesSourceReview: (user: UserRecord, subject: SourceReviewSubject) => Promise<boolean>;
  readonly prepareExportReview: (req: IncomingMessage, res: ServerResponse, user: UserRecord, chainId: string, raw: unknown) => Promise<{ subject: ExportReviewSubject; upload: UploadRecord; } | null>;
  readonly blobs: BlobStore;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly notifier: Notifier;
  readonly config: InstanceConfig;
  readonly actorsMap: () => Promise<Map<string, ActorInfo>>;
  readonly approvedFileDeps: ApprovedFileDeps;
  readonly secrets: Secrets;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly deliveryReviews: DeliveryReviews;
  readonly settleDeliveryApproval: (approval: Approval, actorId: string) => Promise<boolean>;
  readonly brandPages: ReturnType<typeof createBrandPages>;
  readonly brandEdits: ReturnType<typeof createBrandEdits>;
  readonly companyProfiles: ReturnType<typeof createCompanyProfiles>;
  readonly companyKits: ReturnType<typeof registerCompanyKitRoutes>;
  readonly providersReady: Promise<void>;
  readonly federation: Federation;
  readonly servedIndex: ServedIndexer;
  readonly scopedCaller: (user: { groups: string[]; role?: string; } | null | undefined) => boolean;
  readonly notAvailable: (res: ServerResponse) => void;
  readonly settleAssetSubmission: (approval: Approval, actorId: string) => Promise<boolean>;
  readonly campaignService: CampaignService | null;
}

export function registerApprovalRoutes(wiring: ApprovalRoutesWiring) {
  const { router, memberOf, approvalAskingToken, submitTokenReview, partnerChains, store, userGroupsMap, agentRequests, sourceReviewAvailable, seesSourceReview, prepareExportReview, blobs, audit, notifier, config, actorsMap, approvedFileDeps, secrets, requireAction, settleDeliveryApproval, brandPages, brandEdits, companyProfiles, companyKits, providersReady, federation, servedIndex, deliveryReviews } = wiring;

  router.add('POST', '/api/v1/approvals', async (req, res) => {
    const member = await memberOf(req);
    // A service token asks only with `approvals.request` (plans/82 M7), and only
    // for an export review of its own finished render.
    const asking = member ? null : await approvalAskingToken(req);
    const user = member ?? asking?.user ?? null;
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const body = (await readJson(req)) as {
      subjectType?: string; subjectRef?: string; title?: string; chainId?: string; nominees?: unknown;
      sourceReview?: unknown; exportReview?: unknown;
      objectName?: unknown; destination?: unknown; dueAt?: unknown; approvalMode?: unknown; policyDecision?: unknown;
    } | null;
    if (asking) return submitTokenReview(res, asking, body);
    if (!SUBJECT_TYPES.includes(body?.subjectType as never)) {
      return sendError(res, 400, 'INVALID_INPUT', 'subjectType must be asset|tool-change|config|guest-link|source-review|export-review');
    }
    if (!body?.title || typeof body.title !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'title required');
    if (!body?.chainId || typeof body.chainId !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'chainId required');
    const objectName = typeof body.objectName === 'string' && body.objectName.trim() ? body.objectName.trim().slice(0, 200) : undefined;
    const destination = typeof body.destination === 'string' && body.destination.trim() ? body.destination.trim().slice(0, 200) : undefined;
    const dueAt = parseIsoDate(body.dueAt);
    if (dueAt === null) return sendError(res, 400, 'INVALID_INPUT', 'dueAt must be a valid ISO timestamp');
    let approvalMode: ApprovalMode | undefined;
    if (body.approvalMode !== undefined) {
      if (body.approvalMode !== 'visual' && body.approvalMode !== 'policy-only') {
        return sendError(res, 400, 'INVALID_INPUT', 'approvalMode must be visual or policy-only');
      }
      approvalMode = body.approvalMode;
    }
    const policyDecision = typeof body.policyDecision === 'string' && body.policyDecision.trim()
      ? body.policyDecision.trim().slice(0, 400)
      : undefined;
    // A partner programme member asks about their own work, through a chain of
    // their own programme (plans/357 W1), as a programme token does. The check
    // comes before the chain is read, so a missing chain and an internal one get
    // the same refusal.
    if (wiring.scopedCaller(user)) {
      if (!PARTNER_SUBJECT_TYPES.has(body.subjectType as SubjectType)) {
        return sendError(res, 403, 'FORBIDDEN', 'A partner asks for review of their own export, file or source, never of settings, tool changes or guest links.');
      }
      if (!(await partnerChains(user)).has(body.chainId)) {
        return sendError(res, 403, 'CHAIN_NOT_FOR_PROGRAMME', 'Ask through the chain your tool names, or one your programme lists.');
      }
    }
    const chain = await store.getChain(body.chainId);
    if (!chain) return sendError(res, 404, 'NOT_FOUND', 'no such chain');
    if (body.nominees !== undefined && (!Array.isArray(body.nominees) || body.nominees.some(id => typeof id !== 'string' || !id))) {
      return sendError(res, 400, 'INVALID_INPUT', 'nominees must be an array of user IDs');
    }
    const nominees = Array.isArray(body.nominees) ? body.nominees.filter((n): n is string => typeof n === 'string') : [];
    const check = validateNominees(chain, 0, nominees, await userGroupsMap());
    if (!check.ok) return sendError(res, 400, 'NOMINEE_NOT_ELIGIBLE', `not eligible for the first step: ${check.ineligible.join(', ')}`);
    const [users, grants] = await Promise.all([store.listUsers(), store.listGrants()]);
    let sourceReview: SourceReviewSubject | undefined;
    if (body.subjectType === 'source-review') {
      const parsed = parseSourceReview(body.sourceReview);
      if (!parsed) return sendError(res, 400, 'INVALID_INPUT', 'A source review needs a purpose, target and exact original file versions with SHA-256 digests.');
      sourceReview = freezeSourceReview(parsed, new Date().toISOString(), agentRequests.principal(req) ? 'agent-delegated' : 'member-session');
      if (!await sourceReviewAvailable(user, sourceReview)) return sendError(res, 409, 'SOURCE_UNAVAILABLE', 'The complete selected source subject is not available for review.');
      for (const id of nominees) {
        const nominee = users.find(candidate => candidate.id === id);
        if (!nominee || !await seesSourceReview(nominee, sourceReview)) return sendError(res, 400, 'NOMINEE_NOT_ELIGIBLE', 'Every nominated reviewer must have current access to the complete subject.');
      }
    } else if (body.sourceReview !== undefined) return sendError(res, 400, 'INVALID_INPUT', 'Use the source-review subject type for source evidence.');
    let exportReview: ExportReviewSubject | undefined;
    let exportUpload: UploadRecord | undefined;
    if (body.subjectType === 'export-review') {
      const prepared = await prepareExportReview(req, res, user, chain.id, body.exportReview);
      if (!prepared) return;
      ({ subject: exportReview, upload: exportUpload } = prepared);
    } else if (body.exportReview !== undefined) return sendError(res, 400, 'INVALID_INPUT', 'Use the export-review subject type for an exported file.');
    const subjectRef = sourceReview ? `source-review:${sourceReview.fingerprint}`
      : exportReview ? `export-review:${exportReview.fingerprint}`
      : typeof body.subjectRef === 'string' ? body.subjectRef.slice(0, 300) : '';
    const canReview = (candidate: typeof user) => !candidate.disabledAt && candidate.id !== user.id
      && evaluate({ userId: candidate.id, groups: candidate.groups, role: candidate.role as Role }, 'approval.act', [`chain:${chain.id}`, subjectRef, '*'], grants);
    if (nominees.some(id => !users.some(candidate => candidate.id === id && canReview(candidate)))) {
      return sendError(res, 400, 'NOMINEE_NOT_ELIGIBLE', 'Nominees must be active reviewers with approval.act permission and cannot include the requester.');
    }
    const approval = createApproval({
      id: `apr_${randomId(8)}`,
      subjectType: body.subjectType as SubjectType,
      subjectRef,
      title: body.title.slice(0, 200),
      ...(objectName ? { objectName } : {}),
      ...(destination ? { destination } : {}),
      ...(dueAt ? { dueAt } : {}),
      ...(approvalMode ? { approvalMode } : {}),
      ...(policyDecision ? { policyDecision } : {}),
      chain, nominees, createdBy: user.id, now: new Date().toISOString(),
    });
    if (sourceReview) approval.sourceReview = sourceReview;
    if (exportReview && exportUpload) {
      // The bytes move last, once every check that could refuse has passed. An
      // interrupted move leaves the upload to expire and no request.
      try { await freezeArtifactBytes(blobs, exportUpload, approval.id, exportReview); }
      catch { return sendError(res, 422, 'CHECKSUM_MISMATCH', 'The file did not arrive whole. Send it again.'); }
      approval.exportReview = exportReview;
    }
    await store.putApproval(approval);
    if (exportUpload) await removeUpload(store, blobs, exportUpload).catch(() => false);
    await audit(`user:${user.id}`, 'approval.submit', `approval:${approval.id}`, {
      chainId: chain.id, subjectType: approval.subjectType,
      ...(exportReview ? { sha256: exportReview.sha256, size: exportReview.size, format: exportReview.format, toolId: exportReview.toolId } : {}),
    });
    if (nominees.length) {
      await store.putMessage({
        id: `msg_${randomId(8)}`,
        kind: 'approval', severity: 'action',
        audience: { users: nominees },
        title: `Approval requested: ${approval.title}`,
        body: `${user.email} asked for your review on the “${currentStep(approval)?.name ?? 'first'}” step.`,
        cta: { label: 'Review', url: '/admin#/approvals' },
        data: { ...(approval.exportReview ? { kind: 'export-review' } : {}), approvalId: approval.id, stepIndex: String(approval.stepIndex) },
        dismissible: true,
      });
    }
    // Egress (plans/35 wave 1): the step's eligible approvers plus the
    // nominees, minus the requester - the same audience the inbox targets,
    // reached where they actually are.
    const step0 = currentStep(approval);
    const reviewers = [];
    for (const candidate of users) if (canReview(candidate) && (nominees.includes(candidate.id) || (step0 ? isEligible(step0, candidate.groups) : false))
      && (!sourceReview || await seesSourceReview(candidate, sourceReview))) reviewers.push(candidate);
    notifier.email(reviewers.map((u) => u.email), `Approval requested: ${approval.title}`,
      `${user.email} asked for review on the “${step0?.name ?? 'first'}” step.\n\nReview it: ${config.instance.baseUrl}/admin#/approvals`);
    notifier.event('approval.requested', { id: approval.id, title: approval.title, chainId: chain.id, by: user.email });
    sendJson(res, 201, serializeApproval(approval, user.id, undefined, await actorsMap()));
  });

  // List: ?mine=1 (raised by me) | ?inbox=1 (open on a step my groups may act on) |
  // ?includeWaiting=1 (capability-aware clients also receive open waiting_for_proof /
  // changes_requested conversations tagged relation:'waiting', never 'inbox').
  router.add('GET', '/api/v1/approvals', async (req, res, ctx) => {
    const member = await memberOf(req);
    const asking = member ? null : await approvalAskingToken(req);
    if (asking) {
      const actors = await actorsMap();
      const own = (await store.listApprovals({ createdBy: asking.user.id })).map((a) => serializeApproval(a, asking.user.id, 'mine', actors));
      return sendJson(res, 200, {
        approvals: own.sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1)),
        capabilities: { reviewConversations: REVIEW_CONVERSATION_CAPABILITIES },
      });
    }
    const user = member;
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const wantMine = ctx.url.searchParams.get('mine') === '1';
    const wantInbox = ctx.url.searchParams.get('inbox') === '1';
    const includeWaiting = ctx.url.searchParams.get('includeWaiting') === '1';
    const both = !wantMine && !wantInbox;
    const actors = await actorsMap();
    const out = new Map<string, { approval: Approval; relation: 'mine' | 'inbox' | 'waiting' }>();
    if (wantMine || both) {
      for (const a of await store.listApprovals({ createdBy: user.id })) {
        if (a.sourceReview && !await seesSourceReview(user, a.sourceReview)) continue;
        out.set(a.id, { approval: a, relation: 'mine' });
      }
    }
    if (wantInbox || both) {
      const grants = await store.listGrants();
      const subject = { userId: user.id, groups: user.groups, role: user.role as Role };
      for (const a of await store.listApprovals({ eligibleGroups: user.groups })) {
        if (a.sourceReview && !await seesSourceReview(user, a.sourceReview)) continue;
        if (a.createdBy === user.id) continue; // separation of duties - never review your own
        if (!evaluate(subject, 'approval.act', [`approval:${a.id}`, `chain:${a.chainId}`, a.subjectRef, '*'], grants)) continue;
        out.set(a.id, { approval: a, relation: 'inbox' });
      }
      if (includeWaiting && !wiring.scopedCaller(user)) {
        for (const a of await store.listApprovals({})) {
          if (out.has(a.id) || a.createdBy === user.id || !isWaitingOnRequester(a.state)) continue;
          if (!isEligibleForAnyStep(a, user.groups)) continue;
          if (a.sourceReview && !await seesSourceReview(user, a.sourceReview)) continue;
          if (!evaluate(subject, 'approval.act', [`approval:${a.id}`, `chain:${a.chainId}`, a.subjectRef, '*'], grants)) continue;
          out.set(a.id, { approval: a, relation: 'waiting' });
        }
      }
    }
    const rows = await Promise.all([...out.values()].map(async ({ approval, relation }) =>
      serializeApproval(await deliveryReviews.withSubject(approval), user.id, relation, actors)));
    const approvals = rows.sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1));
    sendJson(res, 200, { approvals, capabilities: { reviewConversations: REVIEW_CONVERSATION_CAPABILITIES } });
  });

  /** One request, read by the requester, a token holding approvals.request, or an
   *  authorised reviewer arriving by link (plans/82 M7, review conversations). */
  router.add('GET', '/api/v1/approvals/:id', async (req, res, ctx) => {
    const member = await memberOf(req);
    const asking = member ? null : await approvalAskingToken(req);
    const user = member ?? asking?.user ?? null;
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const approval = await store.getApproval(ctx.params.id as string);
    if (!approval) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    if (approval.sourceReview && !await seesSourceReview(user, approval.sourceReview)) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    if (approval.createdBy === user.id) {
      return sendJson(res, 200, serializeApproval(await deliveryReviews.withSubject(approval), user.id, 'mine', await actorsMap()), { 'cache-control': 'no-store' });
    }
    // Service tokens and partner-scoped members only ever read their own requests.
    if (!member || wiring.scopedCaller(member)) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    const grants = await store.listGrants();
    const mayAct = evaluate(
      { userId: member.id, groups: member.groups, role: member.role as Role },
      'approval.act',
      [`approval:${approval.id}`, `chain:${approval.chainId}`, approval.subjectRef, '*'],
      grants,
    );
    const involved = isEligibleForAnyStep(approval, member.groups);
    if (!mayAct || !involved) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    const relation: 'inbox' | 'waiting' | 'reviewed' = eligibleForCurrentStep(approval, member.groups)
      ? 'inbox'
      : isWaitingOnRequester(approval.state)
        ? 'waiting'
        : 'reviewed';
    sendJson(res, 200, serializeApproval(await deliveryReviews.withSubject(approval), member.id, relation, await actorsMap()), { 'cache-control': 'no-store' });
  }, { delivery: 'person-private' });

  // The file a request carries. Reviewers and people who acted read it; the
  // requester reads it only once approved, through approvedArtifactBytes. Inert
  // whatever it holds, never watermarked, and checked as it streams. Optional
  // ?revision=<n> streams an earlier revision for Previous vs Current comparison
  // and never issues a review token for an older revision.
  router.add('GET', '/api/v1/approvals/:id/artifact', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const approval = await store.getApproval(ctx.params.id as string);
    if (!approval?.exportReview) return sendError(res, 404, 'NOT_FOUND', 'no such file');
    const subject = { userId: user.id, groups: user.groups, role: user.role as Role };
    const mayAct = evaluate(subject, 'approval.act', [`approval:${approval.id}`, `chain:${approval.chainId}`, approval.subjectRef, '*'], await store.listGrants());
    const relation = artifactRelation(approval, user, mayAct);
    // A partner programme member reads only the file of their own request. An
    // action recorded before they joined a programme opens nothing, and the
    // refusal reads as a missing file (plans/357 W1).
    if (!relation || (wiring.scopedCaller(user) && relation !== 'requester')) return sendError(res, 404, 'NOT_FOUND', 'no such file');
    const refusal = artifactRefusal(approval, relation);
    if (refusal) return sendError(res, refusal.status, refusal.code, refusal.message);
    const query = new URL(req.url ?? '/', 'http://local').searchParams;
    const asked = query.get('file');
    const revParam = query.get('revision');
    const currentRev = currentSubjectRevision(approval);
    let requestedRev = currentRev;
    let fileSubject = approval.exportReview;
    if (revParam !== null) {
      const parsedRev = Number(revParam);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 1 || parsedRev > currentRev) {
        return sendError(res, 404, 'NOT_FOUND', 'no such revision file');
      }
      requestedRev = parsedRev;
      if (requestedRev !== currentRev) {
        const snap = approval.revisions?.find((r) => r.revision === requestedRev);
        if (!snap?.exportReview) return sendError(res, 404, 'NOT_FOUND', 'no such revision file');
        if (snap.exportReview.removedAt) return sendError(res, 410, 'ARTIFACT_REMOVED', 'This revision no longer holds its file.');
        fileSubject = snap.exportReview;
      }
    }
    const isCurrentRevision = requestedRev === currentRev;
    // An approved request hands out the approved file, and `?file=reviewed` the bytes
    // as they were reviewed. Before a decision there is only the reviewed file.
    let file = isCurrentRevision
      ? reviewedArtifactBytes(blobs, approval)
      : reviewedArtifactBytesForRevision(blobs, approval, fileSubject, requestedRev);
    let record = isCurrentRevision ? approval.exportReview.credentialRecord : undefined;
    if (isCurrentRevision && approval.state === 'approved' && asked !== 'reviewed') {
      file = await approvedArtifactBytes(approvedFileDeps, approval);
      record = (await store.getApproval(approval.id))?.exportReview?.credentialRecord ?? record;
    }
    await audit(`user:${user.id}`, 'approval.artifact.read', `approval:${approval.id}`, {
      relation, sha256: file.sha256, state: approval.state, subjectRevision: requestedRev,
      file: !isCurrentRevision || asked === 'reviewed' || approval.state !== 'approved' ? 'reviewed' : 'approved',
    });
    res.writeHead(200, {
      ...(isCurrentRevision && approval.state === 'approved' && asked !== 'reviewed' && record ? { 'x-lolly-approval-record': record.state === 'recorded' ? 'recorded' : `not-recorded; reason=${record.reason}` } : {}),
      ...INERT_BYTE_HEADERS, 'content-type': file.mediaType, 'content-length': String(file.size),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`, 'cache-control': 'private, no-store',
      etag: `"${file.sha256}"`, 'repr-digest': `sha-256=:${Buffer.from(file.sha256, 'hex').toString('base64')}:`,
      'x-lolly-subject-revision': String(requestedRev),
      // Never issue a review token for an older revision or a waiting item.
      ...(isCurrentRevision && relation !== 'requester' && mayAct && eligibleForCurrentStep(approval, user.groups) ? { 'x-lolly-review-token': artifactReviewToken(secrets.session, approval, user.id) } : {}),
    });
    Readable.from(file.chunks).on('error', () => res.destroy()).pipe(res);
  }, { delivery: 'person-private' });

  // The file a waiting delivery would send. The people who may read the request may
  // read the file, which stays inert and is checked before a byte is sent.
  router.add('GET', '/api/v1/approvals/:id/delivery-file', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const approval = await store.getApproval(ctx.params.id as string);
    if (approval?.subjectType !== 'delivery') return sendError(res, 404, 'NOT_FOUND', 'no such file');
    const subject = { userId: user.id, groups: user.groups, role: user.role as Role };
    const mayAct = evaluate(subject, 'approval.act', [`approval:${approval.id}`, `chain:${approval.chainId}`, approval.subjectRef, '*'], await store.listGrants());
    const relation = artifactRelation(approval, user, mayAct);
    if (!relation || (wiring.scopedCaller(user) && relation !== 'requester')) return sendError(res, 404, 'NOT_FOUND', 'no such file');
    const file = await deliveryReviews.file(approval);
    if (!file) return sendError(res, 410, 'ARTIFACT_REMOVED', 'This request no longer holds its file.');
    const { delivery, bytes } = file;
    await audit(`user:${user.id}`, 'approval.artifact.read', `approval:${approval.id}`, { relation, sha256: delivery.sha256, state: approval.state, deliveryId: delivery.id });
    const ending = `.${delivery.format}`;
    const name = delivery.name.toLowerCase().endsWith(ending) ? delivery.name : `${delivery.name}${ending}`;
    res.writeHead(200, {
      ...INERT_BYTE_HEADERS, 'content-type': delivery.contentType, 'content-length': String(bytes.byteLength),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'cache-control': 'private, no-store',
      etag: `"${delivery.sha256}"`, 'repr-digest': `sha-256=:${Buffer.from(delivery.sha256, 'hex').toString('base64')}:`,
    });
    res.end(bytes);
  }, { delivery: 'person-private' });

  // Act: approve, reject (close), request_proof (waiting_for_proof), or
  // request_changes (changes_requested) on the current step.
  router.add('POST', '/api/v1/approvals/:id/act', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    // A partner never decides a request, so nothing about one is said to them:
    // an existing id, a missing one and a source review all get one answer
    // (plans/357 W1), as the catalog review queue's act already does.
    if (wiring.scopedCaller(user)) return wiring.notAvailable(res);
    const stored = await store.getApproval(ctx.params.id as string);
    if (!stored) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    // Read again here, so a decision is about the delivery as it stands now.
    const approval = await deliveryReviews.withSubject(stored);
    if (approval.sourceReview && !await sourceReviewAvailable(user, approval.sourceReview)) return sendError(res, 404, 'NOT_FOUND', 'no available source subject');
    if (approval.createdBy === user.id) return sendError(res, 403, 'SEPARATION_OF_DUTIES', 'A requester cannot act on their own approval.');
    if (!(await requireAction(req, res, 'approval.act', [`approval:${approval.id}`, `chain:${approval.chainId}`, approval.subjectRef, '*']))) return;
    const body = (await readJson(req)) as {
      action?: string; comment?: string; anchor?: unknown;
      subjectRevision?: unknown; approvalRevision?: unknown; renditionDigest?: unknown; idempotencyKey?: unknown;
      sourceFingerprint?: string; artifactFingerprint?: string; reviewToken?: string; brandPageDigest?: string; brandEditDigest?: string; deliveryDigest?: string;
    } | null;
    if (body?.action !== 'approve' && body?.action !== 'reject' && body?.action !== 'request_proof' && body?.action !== 'request_changes') {
      return sendError(res, 400, 'INVALID_INPUT', 'action must be approve, reject, request_proof or request_changes');
    }
    const action: ReviewerActionKind = body.action;
    const anchor = body.anchor !== undefined ? parseFeedbackAnchor(body.anchor) : undefined;
    if (anchor === null) return sendError(res, 400, 'INVALID_ANCHOR', 'Anchor must be general, object, page or time_range.');
    const idempotencyKey = parseIdempotencyKey(body.idempotencyKey);
    if (idempotencyKey === null) return sendError(res, 400, 'INVALID_INPUT', 'Invalid idempotencyKey.');

    if (body.approvalRevision !== undefined) {
      if (typeof body.approvalRevision !== 'number' || !Number.isSafeInteger(body.approvalRevision)) {
        return sendError(res, 400, 'INVALID_INPUT', 'approvalRevision must be an integer');
      }
      if (body.approvalRevision !== approvalRevision(approval)) {
        return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
      }
    }
    let expectedSubjectRevision: number | undefined;
    if (body.subjectRevision !== undefined) {
      if (typeof body.subjectRevision !== 'number' || !Number.isSafeInteger(body.subjectRevision) || body.subjectRevision < 1) {
        return sendError(res, 400, 'INVALID_INPUT', 'subjectRevision must be a positive integer');
      }
      expectedSubjectRevision = body.subjectRevision;
      if (expectedSubjectRevision !== currentSubjectRevision(approval)) {
        return sendError(res, 409, 'SUBJECT_REVISION_CHANGED', 'A newer revision was submitted. Reopen and inspect the latest version before deciding.');
      }
    }
    if (body.renditionDigest !== undefined) {
      if (typeof body.renditionDigest !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'renditionDigest must be a string');
      const liveDigest = approval.currentRenditionDigest ?? approval.exportReview?.sha256;
      if (liveDigest && body.renditionDigest !== liveDigest) {
        return sendError(res, 409, 'RENDITION_CHANGED', 'The proof rendition changed. Reopen and inspect the latest version before deciding.');
      }
    }
    if (action === 'approve') {
      if (approval.state === 'waiting_for_proof') {
        return sendError(res, 409, 'WAITING_FOR_PROOF', 'This request is waiting for a preview from the requester and cannot be approved yet.');
      }
      if (approval.state === 'changes_requested') {
        return sendError(res, 409, 'CHANGES_REQUESTED', 'Changes were requested on this piece. Wait for the revised submission before approving.');
      }
      const hasBeenRevised = currentSubjectRevision(approval) > 1 || (approval.revisions?.length ?? 0) > 1;
      if (hasBeenRevised && expectedSubjectRevision === undefined) {
        return sendError(res, 409, 'SUBJECT_REVISION_CHANGED', 'This request has been revised. Reopen and confirm the current revision before approving.');
      }
    }
    if (approval.brandPage && (action === 'approve' || action === 'reject' || body.brandPageDigest !== undefined) && body.brandPageDigest !== approval.brandPage.digest) {
      return sendError(res, 409, 'BRAND_PAGE_SUBJECT_CHANGED', 'Reopen this request before you decide.');
    }
    if (approval.brandEdit && (action === 'approve' || action === 'reject' || body.brandEditDigest !== undefined) && body.brandEditDigest !== approval.brandEdit.digest) {
      return sendError(res, 409, 'BRAND_EDIT_SUBJECT_CHANGED', 'Reopen this request before you decide.');
    }
    if (approval.subjectType === 'delivery') {
      if (action === 'request_proof') return sendError(res, 409, 'FILE_ATTACHED', 'This request already holds the file that will be sent. Open the file to review it.');
      if (approval.deliveryReview && (action === 'approve' || action === 'reject' || body.deliveryDigest !== undefined) && body.deliveryDigest !== approval.deliveryReview.digest) {
        return sendError(res, 409, 'DELIVERY_SUBJECT_CHANGED', 'Reopen this request before you decide.');
      }
      if (action === 'approve' && approval.deliveryReview?.postUnreadable) {
        return sendError(res, 409, 'DELIVERY_TEXT_UNREADABLE', 'The text of this post could not be read, so you cannot approve this request yet. Try again later.');
      }
    }
    if (approval.exportReview) {
      const mustMatchFingerprint = action === 'approve' || action === 'reject' || body.artifactFingerprint !== undefined;
      if (mustMatchFingerprint && body.artifactFingerprint !== approval.exportReview.fingerprint) {
        return sendError(res, 409, 'ARTIFACT_SUBJECT_CHANGED', 'Reopen this request before you decide.');
      }
      if (action === 'approve') {
        if (approval.exportReview.removedAt) return sendError(res, 410, 'ARTIFACT_REMOVED', 'This request no longer holds its file.');
        if (!checkArtifactReviewToken(body.reviewToken, [secrets.session, secrets.sessionPrevious], approval, user.id)) {
          return sendError(res, 409, 'ARTIFACT_NOT_LOADED', 'Open the file before you approve it.');
        }
      }
    }
    if (approval.sourceReview && (action === 'approve' || action === 'reject' || body.sourceFingerprint !== undefined) && body.sourceFingerprint !== approval.sourceReview.fingerprint) {
      return sendError(res, 409, 'SOURCE_SUBJECT_CHANGED', 'Reopen this review and confirm its exact source subject.');
    }

    const comment = typeof body.comment === 'string' && body.comment.trim() ? body.comment.slice(0, 2000) : undefined;

    // Deduplicate repeated proof/change requests against the active chain, step and revision.
    const dup = checkDuplicateRequest(approval, action, { idempotencyKey, comment, anchor });
    if (dup.deduplicated) {
      // Ensure caller is still eligible before acknowledging the duplicate request.
      const step = currentStep(approval);
      if (!step || !isEligible(step, user.groups)) {
        return sendError(res, 403, 'NOT_ELIGIBLE', 'your groups are not among this step’s approvers');
      }
      return sendJson(res, 200, {
        ...serializeApproval(approval, user.id, isWaitingOnRequester(approval.state) ? 'waiting' : undefined, await actorsMap()),
        deduplicated: true,
        deduplicatedReason: dup.reason,
      });
    }

    const nowIso = new Date().toISOString();
    let next: Approval;
    try {
      next = applyAction(approval, { id: user.id, groups: user.groups }, action, comment, nowIso, {
        ...(anchor ? { anchor } : {}),
        ...(expectedSubjectRevision !== undefined ? { expectedSubjectRevision } : {}),
        ...(approval.exportReview ? { renditionFingerprint: approval.exportReview.fingerprint } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      if (approval.sourceReview || approval.exportReview) next.actions[next.actions.length - 1]!.origin = agentRequests.principal(req) ? 'agent-delegated' : 'member-session';
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'INVALID_INPUT';
      return sendError(res, approvalStatus(code), code, (err as Error).message);
    }
    // Written against the approval as read: a decision made by someone else in
    // the meantime wins, and this one settles nothing.
    const written = await replaceApproval(store, approval, next);
    if (!written) return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
    next = written;
    const auditAction = action === 'approve' ? 'approval.approve'
      : action === 'reject' ? 'approval.reject'
      : action === 'request_proof' ? 'approval.request_proof'
      : 'approval.request_changes';
    await audit(`user:${user.id}`, auditAction, `approval:${next.id}`, {
      state: next.state, step: approval.stepIndex, subjectRevision: currentSubjectRevision(next),
      ...(anchor ? { anchorKind: anchor.kind } : {}),
    });

    if (isWaitingOnRequester(next.state)) {
      await retireApprovalNotices(store, next.id);
      const creator = await store.getUser(next.createdBy);
      const currentMessages = await store.listMessages();
      const revNum = currentSubjectRevision(next);
      // Send only authorised notifications (active requester, deduplicated per state+revision).
      if (creator && !creator.disabledAt && !hasActiveOwnerNotice(currentMessages, next.id, next.state, revNum, Date.now())) {
        const isProof = next.state === 'waiting_for_proof';
        const title = isProof ? `Preview requested: ${next.title}` : `Changes requested: ${next.title}`;
        const bodyText = isProof
          ? `${displayName(user)} asked for a preview before approving${comment ? `: “${comment}”` : '.'}`
          : `${displayName(user)} requested changes on revision ${revNum}${comment ? `: “${comment}”` : '.'}`;
        await store.putMessage({
          id: `msg_${randomId(8)}`,
          kind: 'approval',
          severity: 'action',
          audience: { users: [next.createdBy] },
          title,
          body: bodyText,
          cta: { label: isProof ? 'Attach preview' : 'Submit revision', url: `/admin#/approvals?focus=${encodeURIComponent(next.id)}` },
          data: {
            ...(next.exportReview ? { kind: 'export-review' } : {}),
            approvalId: next.id,
            state: next.state,
            subjectRevision: String(revNum),
            nextOwner: 'requester',
          },
          dismissible: true,
        });
        notifier.email([creator.email], title, `${bodyText}\n\nRespond on the same thread: ${config.instance.baseUrl}/admin#/approvals?focus=${encodeURIComponent(next.id)}`);
        notifier.event(isProof ? 'approval.proof_requested' : 'approval.changes_requested', {
          id: next.id, title: next.title, state: next.state, subjectRevision: revNum, by: user.email,
        });
      }
      return sendJson(res, 200, serializeApproval(next, user.id, 'waiting', await actorsMap()));
    }

    await retireApprovalNotices(store, next.id, isTerminal(next.state) ? {} : { completedBeforeStep: next.stepIndex, actorId: user.id });
    // The decision stands whatever happens next. A failure here leaves the file
    // unsettled, and the first download settles it.
    if (next.state === 'approved' && next.exportReview && !next.exportReview.removedAt) {
      try { next = await settleApprovedFile(approvedFileDeps, next); }
      catch (error) { console.error(`[approvals] could not settle the file for ${next.id}: ${(error as Error).message}`); }
    }
    // A catalog submission's approval carries the asset with it: approved means
    // live, rejected means returned (plans/31 §3). Settled HERE as well as in
    // the catalog review queue, so an approver who works from the approvals
    // inbox does not leave the asset stuck behind a closed approval. It sends
    // the submitter its own, more specific message, so the generic one below is
    // skipped rather than doubled up.
    const wasDomainSubject = isTerminal(next.state)
      ? (await wiring.settleAssetSubmission(next, user.id) || await settleDeliveryApproval(next, user.id) || await brandPages.settleApproval(next, user.id) || await brandEdits.settleApproval(next, user.id)
        || await companyProfiles.settleApproval(next, user.id) || await companyKits.settleApproval(next) || (wiring.campaignService ? await wiring.campaignService.settleSliceApproval(next, user.id) : false))
      : false;
    if (isTerminal(next.state) && !wasDomainSubject) {
      await store.putMessage({
        id: `msg_${randomId(8)}`,
        kind: 'approval', severity: next.state === 'approved' ? 'info' : 'action',
        audience: { users: [next.createdBy] },
        title: `Approval ${next.state}: ${next.title}`,
        body: `${displayName(user)} ${next.state} your request${comment ? `: “${comment}”` : '.'}`,
        cta: { label: next.exportReview && next.state === 'approved' ? 'Get the approved file' : 'View', url: '/admin#/approvals' },
        data: { ...(next.exportReview ? { kind: 'export-review' } : {}), approvalId: next.id, state: next.state },
        dismissible: true,
      });
      const creator = await store.getUser(next.createdBy);
      if (creator && !creator.disabledAt) {
        notifier.email([creator.email], `Approval ${next.state}: ${next.title}`,
          `${user.email} ${next.state} your request${comment ? ` - “${comment}”` : ''}.\n\nView it: ${config.instance.baseUrl}/admin#/approvals`);
      }
      notifier.event('approval.decided', { id: next.id, title: next.title, state: next.state, by: user.email });
    }
    sendJson(res, 200, serializeApproval(next, user.id, undefined, await actorsMap()));
  });

  // Revise: requester submits a replacement or updated revision on the same open
  // thread, recording a structured change summary and reassessing earlier approvals.
  router.add('POST', '/api/v1/approvals/:id/revise', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const approval = await store.getApproval(ctx.params.id as string);
    if (wiring.scopedCaller(user)) {
      if (!approval || approval.createdBy !== user.id) return wiring.notAvailable(res);
    }
    if (!approval) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    if (approval.sourceReview && !await seesSourceReview(user, approval.sourceReview)) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    if (approval.createdBy !== user.id) return sendError(res, 403, 'FORBIDDEN', 'only the submitter can submit a revision on this request');
    if (isTerminal(approval.state)) return sendError(res, 409, 'TERMINAL', `this approval is already ${approval.state}`);

    const body = (await readJson(req)) as {
      summary?: unknown; changes?: unknown; scopeChanged?: unknown; subjectType?: unknown;
      subjectRef?: unknown; title?: unknown; objectName?: unknown; destination?: unknown; dueAt?: unknown;
      exportReview?: unknown; renditionDigest?: unknown; idempotencyKey?: unknown;
    } | null;
    if (!body || typeof body !== 'object') return sendError(res, 400, 'INVALID_INPUT', 'Revision body required.');
    if (body.subjectType !== undefined && body.subjectType !== approval.subjectType) {
      return sendError(res, 409, 'SUBJECT_IMMUTABLE', 'An approval subjectType cannot be changed on a revision.');
    }
    const idempotencyKey = parseIdempotencyKey(body.idempotencyKey);
    if (idempotencyKey === null) return sendError(res, 400, 'INVALID_INPUT', 'Invalid idempotencyKey.');
    if (idempotencyKey && approval.revisions?.some((r) => r.idempotencyKey === idempotencyKey)) {
      return sendJson(res, 200, {
        ...serializeApproval(approval, user.id, 'mine', await actorsMap()),
        deduplicated: true,
      });
    }

    const changes = parseRevisionChanges(body.changes);
    if (changes === null) return sendError(res, 400, 'INVALID_INPUT', 'changes must be an array of up to 50 structured change objects.');
    const scopeChanged = parseScopeChange(body.scopeChanged);
    if (scopeChanged === null) return sendError(res, 400, 'INVALID_INPUT', 'scopeChanged must be proof_only, copy, visual, scope or metadata.');
    const dueAt = parseIsoDate(body.dueAt);
    if (dueAt === null) return sendError(res, 400, 'INVALID_INPUT', 'dueAt must be a valid ISO timestamp.');
    const explicitSummary = typeof body.summary === 'string' ? body.summary.trim() : '';
    const summary = summarizeChanges(changes, explicitSummary);
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : undefined;
    const objectName = typeof body.objectName === 'string' && body.objectName.trim() ? body.objectName.trim().slice(0, 200) : undefined;
    const destination = typeof body.destination === 'string' && body.destination.trim() ? body.destination.trim().slice(0, 200) : undefined;
    const subjectRef = typeof body.subjectRef === 'string' && body.subjectRef.trim() ? body.subjectRef.trim().slice(0, 300) : undefined;
    const renditionDigest = typeof body.renditionDigest === 'string' && /^[a-f0-9]{64}$/.test(body.renditionDigest) ? body.renditionDigest : undefined;
    if (body.renditionDigest !== undefined && !renditionDigest) {
      return sendError(res, 400, 'INVALID_INPUT', 'renditionDigest must be a 64-character hex SHA-256 digest.');
    }

    // Catalog asset submissions (inst/*) are bound to their catalog record; refuse
    // replacing their subject or attaching an unrelated exportReview via /revise.
    const isCatalogSubmission = approval.subjectType === 'asset' && approval.subjectRef.startsWith('inst/');
    if (isCatalogSubmission && (body.exportReview !== undefined || (subjectRef && subjectRef !== approval.subjectRef))) {
      return sendError(res, 409, 'SUBJECT_IMMUTABLE', 'Catalog submission subjects cannot be replaced through approval revisions.');
    }

    // A delivery sends the file and text it was made with, so a request about one
    // cannot show the reviewer another file, name or destination.
    if (approval.subjectType === 'delivery' && (body.exportReview !== undefined || title || objectName || destination || renditionDigest || (subjectRef && subjectRef !== approval.subjectRef))) {
      return sendError(res, 409, 'SUBJECT_IMMUTABLE', 'The file, text and destination of a delivery cannot be changed. Send a new one instead.');
    }

    // Answering waiting_for_proof requires an actual uploaded proof file, never text alone.
    if (approval.state === 'waiting_for_proof' && body.exportReview === undefined && approval.subjectType !== 'delivery') {
      return sendError(res, 400, 'PROOF_REQUIRED', 'Attach a visual preview file before returning this request for review.');
    }

    let nextExportReview: ExportReviewSubject | undefined;
    let exportUpload: UploadRecord | undefined;
    let stagedPrefix: string | undefined;
    const nextRev = currentSubjectRevision(approval) + 1;
    if (body.exportReview !== undefined) {
      const prepared = await prepareExportReview(req, res, user, approval.chainId, body.exportReview);
      if (!prepared) return;
      ({ subject: nextExportReview, upload: exportUpload } = prepared);
      // Scope staged parts with a unique attempt ID so concurrent revisions never
      // collide or corrupt a committed revision's bytes.
      stagedPrefix = `approval-artifact/${approval.id}/rev/${nextRev}/${randomId(8)}`;
      nextExportReview = { ...nextExportReview, blobPrefix: stagedPrefix };
      try {
        await freezeArtifactBytes(blobs, exportUpload, approval.id, nextExportReview);
      } catch {
        return sendError(res, 422, 'CHECKSUM_MISMATCH', 'The file did not arrive whole. Send it again.');
      }
    }

    const cleanupStaged = async () => {
      if (stagedPrefix && nextExportReview) {
        await removeStagedArtifactParts(blobs, stagedPrefix, nextExportReview.parts.length).catch(() => {});
      }
    };

    const nowIso = new Date().toISOString();
    let next: Approval;
    try {
      next = submitRevision(approval, user.id, {
        summary,
        changes,
        ...(scopeChanged ? { scopeChanged } : {}),
        ...(subjectRef ? { subjectRef } : {}),
        ...(title ? { title } : {}),
        ...(objectName ? { objectName } : {}),
        ...(destination ? { destination } : {}),
        ...(dueAt ? { dueAt } : {}),
        ...(nextExportReview ? { exportReview: nextExportReview } : {}),
        ...(renditionDigest ? { renditionDigest } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      }, nowIso);
    } catch (err) {
      await cleanupStaged();
      const code = (err as { code?: string }).code ?? 'INVALID_INPUT';
      return sendError(res, approvalStatus(code), code, (err as Error).message);
    }

    const written = await replaceApproval(store, approval, next);
    if (!written) {
      await cleanupStaged();
      return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
    }
    next = written;
    if (exportUpload) await removeUpload(store, blobs, exportUpload).catch(() => false);

    const latestSnap = next.revisions?.at(-1);
    await audit(`user:${user.id}`, 'approval.revise', `approval:${next.id}`, {
      subjectRevision: nextRev,
      state: next.state,
      step: next.stepIndex,
      scopeChanged: latestSnap?.scopeChanged,
      reassessment: latestSnap?.reassessment?.policy,
      ...(nextExportReview ? { sha256: nextExportReview.sha256, fingerprint: nextExportReview.fingerprint } : {}),
    });

    await retireApprovalNotices(store, next.id);
    const activeStep = currentStep(next);
    if (activeStep) {
      const [users, grants, currentMessages] = await Promise.all([store.listUsers(), store.listGrants(), store.listMessages()]);
      const reviewers = [];
      for (const candidate of users) {
        if (candidate.disabledAt || candidate.id === user.id || wiring.scopedCaller(candidate)) continue;
        if (!isEligible(activeStep, candidate.groups)) continue;
        if (!evaluate({ userId: candidate.id, groups: candidate.groups, role: candidate.role as Role }, 'approval.act', [`approval:${next.id}`, `chain:${next.chainId}`, next.subjectRef, '*'], grants)) continue;
        if (next.sourceReview && !await seesSourceReview(candidate, next.sourceReview)) continue;
        reviewers.push(candidate);
      }
      if (reviewers.length && !hasActiveOwnerNotice(currentMessages, next.id, next.state, nextRev, Date.now())) {
        await store.putMessage({
          id: `msg_${randomId(8)}`,
          kind: 'approval',
          severity: 'action',
          audience: { users: reviewers.map((u) => u.id) },
          title: `Revision ${nextRev} ready for review: ${next.title}`,
          body: `${displayName(user)} submitted revision ${nextRev}: ${summary}`,
          cta: { label: 'Review revision', url: `/admin#/approvals?focus=${encodeURIComponent(next.id)}` },
          data: {
            ...(next.exportReview ? { kind: 'export-review' } : {}),
            approvalId: next.id,
            state: next.state,
            stepIndex: String(next.stepIndex),
            subjectRevision: String(nextRev),
            nextOwner: 'approver',
          },
          dismissible: true,
        });
        notifier.email(reviewers.map((u) => u.email), `Revision ${nextRev} ready for review: ${next.title}`,
          `${displayName(user)} submitted revision ${nextRev} (${summary}).\n\nReview it: ${config.instance.baseUrl}/admin#/approvals?focus=${encodeURIComponent(next.id)}`);
      }
      notifier.event('approval.revised', { id: next.id, title: next.title, subjectRevision: nextRev, by: user.email });
    }
    sendJson(res, 200, serializeApproval(next, user.id, 'mine', await actorsMap()));
  });

  // Comments: post general or anchored feedback (object, page, or time_range) on
  // an open approval conversation without closing it.
  router.add('POST', '/api/v1/approvals/:id/comments', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const approval = await store.getApproval(ctx.params.id as string);
    if (!approval) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    if (approval.sourceReview && !await seesSourceReview(user, approval.sourceReview)) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    const isRequester = approval.createdBy === user.id;
    if (!isRequester) {
      if (wiring.scopedCaller(user)) return wiring.notAvailable(res);
      const grants = await store.listGrants();
      const mayAct = evaluate(
        { userId: user.id, groups: user.groups, role: user.role as Role },
        'approval.act',
        [`approval:${approval.id}`, `chain:${approval.chainId}`, approval.subjectRef, '*'],
        grants,
      );
      const involved = isEligibleForAnyStep(approval, user.groups);
      if (!mayAct || !involved) return sendError(res, 403, 'NOT_ELIGIBLE', 'You cannot comment on this approval.');
    }
    if (isTerminal(approval.state)) return sendError(res, 409, 'TERMINAL', `this approval is already ${approval.state}`);

    const body = (await readJson(req)) as { body?: unknown; comment?: unknown; anchor?: unknown; idempotencyKey?: unknown } | null;
    const rawText = typeof body?.body === 'string' ? body.body : typeof body?.comment === 'string' ? body.comment : '';
    const text = rawText.trim().slice(0, 2000);
    if (!text) return sendError(res, 400, 'INVALID_INPUT', 'Comment text is required.');
    const anchor = parseFeedbackAnchor(body?.anchor);
    if (!anchor) return sendError(res, 400, 'INVALID_ANCHOR', 'Anchor must be general, object, page or time_range.');
    const idempotencyKey = parseIdempotencyKey(body?.idempotencyKey);
    if (idempotencyKey === null) return sendError(res, 400, 'INVALID_INPUT', 'Invalid idempotencyKey.');

    const existing = idempotencyKey ? approval.comments?.find((c) => c.idempotencyKey === idempotencyKey) : undefined;
    if (existing) {
      const actors = await actorsMap();
      return sendJson(res, 200, {
        deduplicated: true,
        comment: { ...existing, actorName: actorName(actors, existing.actor), actorEmail: actors.get(existing.actor)?.email ?? null },
        approval: serializeApproval(approval, user.id, isRequester ? 'mine' : undefined, actors),
      });
    }

    const comment = {
      id: `cmt_${randomId(8)}`,
      actor: user.id,
      at: new Date().toISOString(),
      body: text,
      anchor,
      subjectRevision: currentSubjectRevision(approval),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
    const next = addReviewComment(approval, comment);
    const written = await replaceApproval(store, approval, next);
    if (!written) return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
    await audit(`user:${user.id}`, 'approval.comment', `approval:${written.id}`, {
      commentId: comment.id, anchorKind: anchor.kind, subjectRevision: comment.subjectRevision,
    });
    const actors = await actorsMap();
    sendJson(res, 201, {
      comment: { ...comment, actorName: actorName(actors, comment.actor), actorEmail: actors.get(comment.actor)?.email ?? null },
      approval: serializeApproval(written, user.id, isRequester ? 'mine' : undefined, actors),
    });
  });

  // Remind: send a deduplicated reminder to the current authorised next owner.
  router.add('POST', '/api/v1/approvals/:id/remind', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const approval = await store.getApproval(ctx.params.id as string);
    if (!approval) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    if (approval.sourceReview && !await seesSourceReview(user, approval.sourceReview)) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    const isRequester = approval.createdBy === user.id;
    if (!isRequester) {
      if (wiring.scopedCaller(user)) return wiring.notAvailable(res);
      const grants = await store.listGrants();
      const mayAct = evaluate(
        { userId: user.id, groups: user.groups, role: user.role as Role },
        'approval.act',
        [`approval:${approval.id}`, `chain:${approval.chainId}`, approval.subjectRef, '*'],
        grants,
      );
      if (!mayAct || !isEligibleForAnyStep(approval, user.groups)) return sendError(res, 403, 'NOT_ELIGIBLE', 'You cannot remind on this approval.');
    }
    if (isTerminal(approval.state)) return sendError(res, 409, 'TERMINAL', `this approval is already ${approval.state}`);

    const nowMs = Date.now();
    const check = checkReminderAllowed(approval, nowMs);
    if (!check.allowed) {
      return sendJson(res, 200, {
        reminded: false,
        deduplicated: true,
        nextAllowedAt: check.nextAllowedAt ?? null,
        approval: serializeApproval(approval, user.id, isRequester ? 'mine' : undefined, await actorsMap()),
      });
    }

    const nowIso = new Date(nowMs).toISOString();
    const written = await replaceApproval(store, approval, {
      ...approval,
      lastRemindedAt: nowIso,
      lastRemindedKey: check.key,
    });
    if (!written) return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);

    const owner = nextOwnerOf(written);
    const recipients: UserRecord[] = [];
    if (owner === 'requester') {
      const creator = await store.getUser(written.createdBy);
      if (creator && !creator.disabledAt) recipients.push(creator);
    } else if (owner === 'approver') {
      const step = currentStep(written);
      if (step) {
        const [users, grants] = await Promise.all([store.listUsers(), store.listGrants()]);
        for (const candidate of users) {
          if (candidate.disabledAt || candidate.id === written.createdBy || wiring.scopedCaller(candidate)) continue;
          if (!isEligible(step, candidate.groups)) continue;
          if (!evaluate({ userId: candidate.id, groups: candidate.groups, role: candidate.role as Role }, 'approval.act', [`approval:${written.id}`, `chain:${written.chainId}`, written.subjectRef, '*'], grants)) continue;
          if (written.sourceReview && !await seesSourceReview(candidate, written.sourceReview)) continue;
          recipients.push(candidate);
        }
      }
    }
    if (recipients.length) {
      const title = owner === 'requester' ? `Reminder: ${written.title} needs your update` : `Reminder: ${written.title} is waiting for review`;
      notifier.email(recipients.map((u) => u.email), title,
        `${displayName(user)} sent a reminder on "${written.title}" (revision ${currentSubjectRevision(written)}).\n\nOpen thread: ${config.instance.baseUrl}/admin#/approvals?focus=${encodeURIComponent(written.id)}`);
    }
    await audit(`user:${user.id}`, 'approval.remind', `approval:${written.id}`, {
      nextOwner: owner, subjectRevision: currentSubjectRevision(written), recipients: recipients.length,
    });
    sendJson(res, 200, {
      reminded: true,
      deduplicated: false,
      recipients: recipients.length,
      approval: serializeApproval(written, user.id, isRequester ? 'mine' : undefined, await actorsMap()),
    });
  });

  // Withdraw: submitter only, while not terminal.
  router.add('POST', '/api/v1/approvals/:id/withdraw', async (req, res, ctx) => {
    const user = (await memberOf(req)) ?? (await approvalAskingToken(req))?.user ?? null;
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const approval = await store.getApproval(ctx.params.id as string);
    // A partner programme member and a token only ever withdraw their own
    // request, so anyone else's reads exactly as a missing one (plans/357 W1).
    // Staff keep the plainer refusal below.
    if (wiring.scopedCaller(user) || user.id.startsWith('svc_')) {
      if (!approval || approval.createdBy !== user.id) return wiring.notAvailable(res);
    }
    if (!approval) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    if (approval.sourceReview && !await seesSourceReview(user, approval.sourceReview)) return sendError(res, 404, 'NOT_FOUND', 'no such approval');
    if (approval.createdBy !== user.id) return sendError(res, 403, 'FORBIDDEN', 'only the submitter can withdraw this request');
    let next: Approval;
    try {
      next = withdraw(approval, user.id, new Date().toISOString());
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'INVALID_INPUT';
      return sendError(res, approvalStatus(code), code, (err as Error).message);
    }
    // Nobody will decide on a withdrawn file, so the withdrawal also records
    // that its file is removed; the record and digest stay. Written against the
    // approval as read, so a decision made at the same moment is never
    // overwritten by the withdrawal, nor the other way round.
    if (next.exportReview) next = markArtifactRemoved(next, 'withdrawn', new Date().toISOString());
    const written = await replaceApproval(store, approval, next);
    if (!written) return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
    next = written;
    // The parts go once the withdrawal is stored. A deletion that fails leaves
    // the removal pending, and the retention sweep finishes it.
    if (next.exportReview) {
      try { next = await finishArtifactRemoval(store, blobs, next); }
      catch (error) { console.error(`[approvals] the withdrawn file of ${next.id} is not deleted yet; the retention sweep finishes it: ${(error as Error).message}`); }
    }
    await audit(user.id.startsWith('svc_') ? `service:${user.id}` : `user:${user.id}`, 'approval.withdraw', `approval:${next.id}`, { state: next.state });
    await retireApprovalNotices(store, next.id);
    // Withdrawing the review of a catalog submission returns the asset too:
    // leaving it `submitted` behind a closed approval would strand it.
    await wiring.settleAssetSubmission(next, user.id);
    await settleDeliveryApproval(next, user.id);
    await brandPages.settleApproval(next, user.id);
    await brandEdits.settleApproval(next, user.id);
    await companyProfiles.settleApproval(next, user.id);
    await companyKits.settleApproval(next);
    await wiring.campaignService?.settleSliceApproval(next, user.id);
    sendJson(res, 200, serializeApproval(next, user.id, undefined, await actorsMap()));
  });

  // Blob → assetId, mirroring render/pipeline.ts's mtime-checked catalog
  // version cache: assets/index.json is read + parsed once per pack per
  // change, not on every blob request. Lifecycle rows themselves are NOT
  // cached here - they live in the store and are fetched fresh per request.
  const assetPathMapCache = new Map<string, { mtimeMs: number; map: Map<string, string> }>();
  const loadAssetPathMap = async (pack: string): Promise<Map<string, string>> => {
    const file = join(pack, 'catalog', 'assets', 'index.json');
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch {
      return new Map();
    }
    const hit = assetPathMapCache.get(pack);
    if (hit && hit.mtimeMs === mtimeMs) return hit.map;
    let map = new Map<string, string>();
    try {
      map = buildPathMap(JSON.parse(await readFile(file, 'utf8')) as AssetIndex);
    } catch {
      throw Object.assign(new Error('catalog asset ownership is unavailable'), { status: 503 });
    }
    assetPathMapCache.set(pack, { mtimeMs, map });
    return map;
  };

  // id → full index entry, mtime-cached the same way (the inspect route wants
  // the whole entry, not just the path). Built from the same assets/index.json.
  const assetByIdCache = new Map<string, { mtimeMs: number; byId: Map<string, AssetIndexEntry> }>();
  const loadAssetIndexById = async (pack: string): Promise<Map<string, AssetIndexEntry>> => {
    const file = join(pack, 'catalog', 'assets', 'index.json');
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch {
      return new Map();
    }
    const hit = assetByIdCache.get(pack);
    if (hit && hit.mtimeMs === mtimeMs) return hit.byId;
    const byId = new Map<string, AssetIndexEntry>();
    try {
      const index = JSON.parse(await readFile(file, 'utf8')) as AssetIndex;
      for (const entry of index.assets ?? []) {
        if (entry && typeof entry.id === 'string') byId.set(entry.id, entry);
      }
    } catch {
      /* unreadable/malformed index — empty map */
    }
    assetByIdCache.set(pack, { mtimeMs, byId });
    return byId;
  };

  // Export provenance resolver (plans/17): catalog refs a render consumed →
  // C2PA-shaped ingredients. Federated assets attribute their provider +
  // upstream filename; `c2pa: null` states honestly that the source shipped no
  // manifest of its own (none of the current providers do) while the
  // attribution still travels with the export.
  const resolveProvenance = async (refs: string[], scopedGroups?: string[]): Promise<ProvenanceIngredient[]> => {
    await providersReady;
    const out: ProvenanceIngredient[] = [];
    const seen = new Set<string>();
    let fragments: Awaited<ReturnType<typeof federation.fragments>> | undefined;
    const pathMap = await loadAssetPathMap(config.instance.pack);
    const held = scopedGroups ? new Set((await servedIndex.forCaller({ groups: scopedGroups })).index.assets?.map(asset => asset.id)) : null;
    // A detection upgrades `c2pa: null` → `{ kind: 'embedded' }` for the
    // consumed asset - the export can then distinguish "source said nothing"
    // from "source carries a credential" (plans/27 §4). Detection, never a verdict.
    const embeddedCredential = async (assetId: string): Promise<{ kind: 'embedded' } | null> =>
      (await store.getCredential(assetId))?.status === 'embedded' ? { kind: 'embedded' } : null;
    for (const rel of refs) {
      if (rel.startsWith('ext/')) {
        const [, pid, rid, fmtRef] = rel.split('/');
        if (!pid || !rid) continue;
        const assetId = extAssetId(pid, rid);
        if (held && !held.has(assetId)) continue;
        if (seen.has(assetId)) continue;
        seen.add(assetId);
        const rec = await store.getProvider(pid, { includeFragment: false });
        fragments ??= await federation.fragments();
        const entry = fragments.find((f) => f.rec.id === pid)?.fragment.assets.find((a) => a.id === assetId);
        const formats = (entry?.formats ?? []) as Array<{ url?: string; filename?: string }>;
        const fmt = formats.find((f) => fmtRef && f.url?.endsWith(`/${fmtRef}`)) ?? formats[0];
        out.push({
          title: typeof entry?.name === 'string' ? entry.name : rid,
          assetId,
          relationship: 'componentOf',
          source: {
            kind: 'provider', provider: pid, providerKind: rec?.kind ?? 'unknown',
            label: rec?.label ?? pid, remoteId: rid,
            ...(fmt?.filename ? { filename: fmt.filename } : {}),
          },
          c2pa: await embeddedCredential(assetId),
        });
      } else {
        const assetId = pathMap.get(rel);
        if (!assetId || seen.has(assetId) || (held && !held.has(assetId))) continue;
        seen.add(assetId);
        out.push({
          title: assetId.split('/').pop() ?? assetId, assetId, relationship: 'componentOf',
          source: { kind: 'pack', label: config.instance.name }, c2pa: await embeddedCredential(assetId),
        });
      }
    }
    return out;
  };

  /** Compact header summary - full doc is embedded in the bytes themselves. */
  const provenanceHeader = (doc: ProvenanceDoc | undefined): Record<string, string> =>
    doc
      ? { 'x-lolly-provenance': JSON.stringify(doc.ingredients.map((i) => ({
          assetId: i.assetId,
          source: i.source.kind === 'provider' ? i.source.provider : 'pack',
          ...(i.source.kind === 'provider' && i.source.filename ? { filename: i.source.filename } : {}),
        }))) }
      : {};

  /**
   * The ONE lifecycle gate on catalog bytes. Every surface that hands an
   * asset's bytes to a caller asks this and nothing else: the three /catalog/*
   * branches below (inst, federated, pack) and the signed-link resolver's asset
   * target (plans/31 §2 1b). Revoked and scheduled always block; expired blocks
   * unless the local row asked only to warn - and an UPSTREAM expiry ignores
   * that softening, because the DAM is the source of truth for its own asset's
   * availability (plans/27 §2).
   *
   * `govId` is the id that GOVERNS the bytes, which is not always the id in the
   * URL: a pinned asset's bytes are local while its identity - and its
   * lifecycle row - stay ext/* (plans/27 §5). `useWindow` is off for ids that
   * can have no upstream window (pack, exited inst) so the fold stays cheap.
   *
   * A hold is deliberately not a block: it only ever *preserves* availability
   * (lifecycle.ts, plans/27 §3), so a held asset keeps serving here.
   */
  const catalogBytesGate = async (govId: string, useWindow: boolean): Promise<{ state: AssetState; blocked: boolean }> => {
    const row = await store.getLifecycle(govId);
    const window = useWindow ? await federation.availabilityWindow(govId) : undefined;
    const { state, upstreamExpired } = combinedState(row ?? undefined, window, Date.now());
    const blocked = state === 'revoked' || state === 'scheduled' || (state === 'expired' && (upstreamExpired || row?.onExpiry !== 'warn'));
    return { state, blocked };
  };

  /**
   * The posture stored bytes are handed to a browser under. Since plans/31 §3 a
   * member holding `catalog.submit` can put arbitrary bytes into this instance's
   * store, and some bytes are DOCUMENTS: an SVG is markup, it can carry
   * `<script>`, and the sniffer types it honestly as image/svg+xml because
   * lying about what we stored would be worse. The console lives on this same
   * origin, so a navigation to such a file - by a share link, say - would
   * otherwise run the submitter's script as whoever opened it.
   *
   * `sandbox` drops the document into an opaque origin (no session cookie, no
   * same-origin fetch) and `default-src 'none'` leaves it no script at all,
   * while inline style and data: images keep a legitimate icon rendering the
   * way its author drew it. Both are inert for bytes loaded as an <img>, which
   * is how the shells consume them, so this costs the normal path nothing.
   */
  const INERT_BYTES = INERT_BYTE_HEADERS;
  return { resolveProvenance, catalogBytesGate, provenanceHeader, loadAssetIndexById, INERT_BYTES, loadAssetPathMap };
}
