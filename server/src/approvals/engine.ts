/**
 * Approvals - the pure state machine (plans/05 §1–2, plans/03 §5).
 *
 * One engine, three-plus subject types (asset / tool-change / config /
 * guest-link). A chain is an ordered list of steps; each step names an eligible
 * team (by group) and a completion rule. No BPM, no DAGs - chains, not graphs.
 *
 * This module knows NOTHING about storage, HTTP, or users beyond the two facts
 * an act needs: the actor's id (for separation of duties) and their groups (for
 * eligibility). Everything here is a pure function over plain data, so the
 * property tests in tests/approvals.test.ts are the whole contract.
 *
 * Invariants enforced here (not merely documented):
 *  - Separation of duties: the submitter can NEVER satisfy a step. Checked
 *    before eligibility so the submitter always gets the specific reason.
 *  - Eligibility: an actor's groups must intersect the current step's
 *    approvers.groups. Nomination is routing + notification, not exclusivity - 
 *    any eligible team member may act; nominees just get pinged.
 *  - No path skips a step: a step completes per its rule, then stepIndex
 *    advances; only past the last step is the whole approval `approved`.
 *  - A reject at any step is terminal (`rejected`). onReject
 *    'return-to-submitter' means the submitter opens a NEW approval - there is
 *    no resume in v1.
 *  - Every change to a stored approval names the revision it was read at
 *    (`revision`, written by the store's casApproval), so two decisions made
 *    at the same moment cannot both be kept. The engine only computes the
 *    next state, and approvals/revision.ts stores that state.
 */

export type SubjectType = 'asset' | 'tool-change' | 'config' | 'guest-link' | 'delivery' | 'source-review' | 'export-review' | 'brand-page' | 'brand-edit' | 'company-profile' | 'partner-kit' | 'campaign-slice';

export type ApprovalState =
  | 'submitted'
  | 'in_review'
  | 'waiting_for_proof'
  | 'changes_requested'
  | 'approved'
  | 'rejected'
  | 'withdrawn';

export type NextOwner = 'approver' | 'requester' | 'none';

export type ApprovalMode = 'visual' | 'policy-only';

/** Specific feedback location on a piece, or general fallback. */
export type FeedbackAnchor =
  | { kind: 'general' }
  | { kind: 'object'; objectId: string; label?: string }
  | { kind: 'page'; page: number; label?: string }
  | { kind: 'time_range'; startMs: number; endMs: number; label?: string };

export interface RevisionChange {
  field: string;
  label?: string;
  before?: string | null;
  after?: string | null;
  kind?: 'added' | 'changed' | 'removed';
}

export type RevisionScopeChange = 'proof_only' | 'copy' | 'visual' | 'scope' | 'metadata';

export interface ApprovalReassessment {
  policy: 'reverify-all' | 'reverify-current-step' | 'preserve-prior-steps';
  resetFromStep: number;
  invalidatedActors: string[];
  preservedSteps: number[];
  reason: string;
}

export interface ApprovalRevisionSnapshot {
  revision: number;
  at: string;
  by: string;
  summary: string;
  changes: RevisionChange[];
  scopeChanged: RevisionScopeChange;
  subjectRef: string;
  title: string;
  destination?: string;
  dueAt?: string;
  renditionDigest?: string;
  exportReview?: import('./export-review.ts').ExportReviewSubject;
  reassessment?: ApprovalReassessment;
  idempotencyKey?: string;
}

export interface ReviewComment {
  id: string;
  actor: string;
  at: string;
  body: string;
  anchor: FeedbackAnchor;
  subjectRevision: number;
  idempotencyKey?: string;
}

/** `any` = one approval; `{ quorum: n }` = n distinct approvers; `all` = see stepClears(). */
export type StepRule = 'any' | { quorum: number } | 'all';

export interface ChainStep {
  name: string;
  approvers: { groups: string[] };
  rule: StepRule;
}

/** A named, versioned chain object (plans/05 §2). Bound to tools/tags by overlay elsewhere. */
export interface Chain {
  id: string;
  name: string;
  version?: number;
  steps: ChainStep[];
  onReject: 'return-to-submitter';
}

export interface ApprovalAction {
  origin?: 'member-session' | 'agent-delegated';
  actor: string;
  step: number;
  /** A withdrawal is the submitter's own act. It carries no comment and never
   *  counts toward a step. `request_proof`, `request_changes` and `revise`
   *  keep the conversation open across revisions. */
  action: 'approve' | 'reject' | 'withdraw' | 'request_proof' | 'request_changes' | 'revise';
  comment?: string;
  anchor?: FeedbackAnchor;
  subjectRevision?: number;
  renditionFingerprint?: string;
  idempotencyKey?: string;
  at: string;
}

export interface Approval {
  /** Server-verified file membership; never an admission or delivery grant. */
  sourceReview?: import('../catalog/source-review.ts').SourceReviewSubject;
  /** One exact exported file and its frozen facts (approvals/export-review.ts). */
  exportReview?: import('./export-review.ts').ExportReviewSubject;
  /** The file, destination and words of one waiting delivery (delivery/review.ts), read
   *  from its record while the request is open and kept with the decision. */
  deliveryReview?: import('../delivery/review.ts').DeliveryReviewSubject;
  /** One immutable brand page revision (brand-pages/routes.ts). The digest covers every file. */
  brandPage?: { slug: string; revision: number; digest: string; name: string; files: number; size: number; held: number };
  /** One immutable edit of a design system's tokens (brand/edit-routes.ts). The digest covers the whole document. */
  brandEdit?: { sourceId: string; revision: number; digest: string; changes: number };
  /** A partner company contact's change to its profile (programmes/profile-routes.ts, plans/82 M3). */
  companyProfile?: import('../programmes/profile-routes.ts').CompanyProfileApproval;
  /** A company kit change with any proposed bytes held until the decision. */
  partnerKit?: import('../programmes/kit-routes.ts').CompanyKitApproval;
  /** A coordinate slice of a campaign edition bound to its cells digest. */
  campaignSlice?: { campaignId: string; editionId: string; sliceKey: string; selector: Record<string, string>; cellsDigest: string; cellCount: number };
  id: string;
  subjectType: SubjectType;
  subjectRef: string;
  title: string;
  /** Optional display name of the piece being reviewed (defaults to title). */
  objectName?: string;
  /** Optional publishing or delivery destination for this piece or decision. */
  destination?: string;
  /** Optional ISO due timestamp when known. */
  dueAt?: string;
  /** Visual review vs non-visual policy-only decision. */
  approvalMode?: ApprovalMode;
  /** Plain-language statement of what a policy-only approval decides. */
  policyDecision?: string;
  chainId: string;
  /** Snapshot of the chain taken at submit - the approval is judged by the rules it was raised under. */
  chain: Chain;
  state: ApprovalState;
  /** Index of the step under review; equals chain.steps.length once approved. */
  stepIndex: number;
  /** User ids nominated for the CURRENT step (routing + notification only). */
  nominees: string[];
  actions: ApprovalAction[];
  /** Threaded, optionally anchored comments on this open conversation. */
  comments?: ReviewComment[];
  /** Monotonic 1-based counter of submitted piece revisions on this thread. */
  subjectRevision?: number;
  /** Minimum subjectRevision whose approvals remain valid across steps. */
  validFromRevision?: number;
  /** Per-step minimum valid subjectRevision when earlier completed steps are preserved. */
  stepValidFromRevision?: Record<number, number>;
  /** Full revision history (1..subjectRevision) for comparison and audit. */
  revisions?: ApprovalRevisionSnapshot[];
  /** Pinned digest of the current visual/rendition proof when known. */
  currentRenditionDigest?: string;
  /** Deduplication watermark for open reminders on the active chain/revision. */
  lastRemindedAt?: string;
  lastRemindedKey?: string;
  createdBy: string;
  createdAt: string;
  /** How many times the stored approval has been changed since it was created.
   *  Absent on a new approval and on rows written before changes were counted;
   *  both read as 0 (approvalRevision). */
  revision?: number;
}

export type ApprovalErrorCode =
  | 'SEPARATION_OF_DUTIES'
  | 'NOT_ELIGIBLE'
  | 'TERMINAL'
  | 'NO_STEP'
  | 'INVALID_ACTION'
  | 'WAITING_FOR_PROOF'
  | 'CHANGES_REQUESTED'
  | 'STALE_REVISION'
  | 'INVALID_ANCHOR'
  | 'PROOF_REQUIRED'
  | 'SUBJECT_IMMUTABLE';

export interface ApprovalError extends Error {
  code: ApprovalErrorCode;
}

/** Throw a typed error the routes can map to an HTTP status. Matches the house
 *  `Object.assign(new Error(), { ... })` pattern (see router.ts readJson). */
function fail(code: ApprovalErrorCode, message: string): never {
  throw Object.assign(new Error(message), { code });
}

export function isTerminal(state: ApprovalState): boolean {
  return state === 'approved' || state === 'rejected' || state === 'withdrawn';
}

export function isWaitingOnRequester(state: ApprovalState): boolean {
  return state === 'waiting_for_proof' || state === 'changes_requested';
}

export function nextOwnerOf(approval: Pick<Approval, 'state'>): NextOwner {
  if (isTerminal(approval.state)) return 'none';
  if (isWaitingOnRequester(approval.state)) return 'requester';
  return 'approver';
}

export function currentSubjectRevision(approval: Pick<Approval, 'subjectRevision'>): number {
  return approval.subjectRevision && approval.subjectRevision >= 1 ? approval.subjectRevision : 1;
}

export function effectiveValidRevisionForStep(approval: Pick<Approval, 'validFromRevision' | 'stepValidFromRevision'>, stepIndex: number): number {
  const perStep = approval.stepValidFromRevision?.[stepIndex];
  if (typeof perStep === 'number' && perStep >= 1) return perStep;
  return approval.validFromRevision && approval.validFromRevision >= 1 ? approval.validFromRevision : 1;
}

export function stepOf(chain: Chain, stepIndex: number): ChainStep | null {
  return chain.steps[stepIndex] ?? null;
}

export function currentStep(approval: Approval): ChainStep | null {
  return stepOf(approval.chain, approval.stepIndex);
}

/** An actor is eligible for a step when their groups intersect the step's approver groups. */
export function isEligible(step: ChainStep, groups: string[]): boolean {
  return step.approvers.groups.some((g) => groups.includes(g));
}

/** True when this approval is open at a step these groups may act on - the inbox predicate.
 *  Waiting states (waiting_for_proof, changes_requested) are intentionally excluded so
 *  older clients never treat a waiting item as approvable. */
export function eligibleForCurrentStep(approval: Approval, groups: string[]): boolean {
  if (approval.state !== 'in_review' && approval.state !== 'submitted') return false;
  const step = currentStep(approval);
  return step ? isEligible(step, groups) : false;
}

/** True when these groups belong to any step in the approval chain. */
export function isEligibleForAnyStep(approval: Approval, groups: string[]): boolean {
  return approval.chain.steps.some((step) => isEligible(step, groups));
}

/**
 * Does the current step clear given the set of distinct approvers so far?
 *  - `any`         → at least one approval.
 *  - `{ quorum:n }`→ at least n distinct approvers.
 *  - `all`         → DESIGN CHOICE: with nominees named at submit, one approval
 *    from EACH nominee; with no nominees there is no finite roster to complete,
 *    so it degrades to quorum(1). (v1 nomination is per-first-step; deeper steps
 *    carry no nominees and therefore behave as quorum(1) under `all`.)
 */
function stepClears(step: ChainStep, nominees: string[], approvers: Set<string>): boolean {
  const rule = step.rule;
  if (rule === 'any') return approvers.size >= 1;
  if (rule === 'all') {
    if (nominees.length === 0) return approvers.size >= 1;
    return nominees.every((id) => approvers.has(id));
  }
  return approvers.size >= Math.max(1, rule.quorum);
}

/** Validate that every nominee is eligible for `stepIndex`. Returns the ineligible ids (empty = ok). */
export function validateNominees(
  chain: Chain,
  stepIndex: number,
  nominees: string[],
  userGroupsById: Map<string, string[]>,
): { ok: boolean; ineligible: string[] } {
  const step = stepOf(chain, stepIndex);
  if (!step) return { ok: nominees.length === 0, ineligible: [...nominees] };
  const ineligible = nominees.filter((id) => !isEligible(step, userGroupsById.get(id) ?? []));
  return { ok: ineligible.length === 0, ineligible };
}

/** Build a fresh approval at step 0. A stepless chain is vacuously approved (defensive; routes require steps). */
export function createApproval(params: {
  id: string;
  subjectType: SubjectType;
  subjectRef: string;
  title: string;
  chain: Chain;
  nominees: string[];
  createdBy: string;
  now: string;
  objectName?: string;
  destination?: string;
  dueAt?: string;
  approvalMode?: ApprovalMode;
  policyDecision?: string;
}): Approval {
  return {
    id: params.id,
    subjectType: params.subjectType,
    subjectRef: params.subjectRef,
    title: params.title,
    ...(params.objectName ? { objectName: params.objectName } : {}),
    ...(params.destination ? { destination: params.destination } : {}),
    ...(params.dueAt ? { dueAt: params.dueAt } : {}),
    ...(params.approvalMode ? { approvalMode: params.approvalMode } : {}),
    ...(params.policyDecision ? { policyDecision: params.policyDecision } : {}),
    chainId: params.chain.id,
    chain: params.chain,
    state: params.chain.steps.length === 0 ? 'approved' : 'in_review',
    stepIndex: 0,
    nominees: [...params.nominees],
    actions: [],
    createdBy: params.createdBy,
    createdAt: params.now,
  };
}

export type ReviewerActionKind = 'approve' | 'reject' | 'request_proof' | 'request_changes';

export interface ApplyActionOptions {
  anchor?: FeedbackAnchor;
  expectedSubjectRevision?: number;
  renditionFingerprint?: string;
  idempotencyKey?: string;
}

/**
 * Apply an approve, reject, request_proof, or request_changes action and return
 * the NEXT approval state (never mutates the input). Throws a typed ApprovalError
 * on any refusal.
 */
export function applyAction(
  approval: Approval,
  actor: { id: string; groups: string[] },
  action: ReviewerActionKind,
  comment: string | undefined,
  now: string,
  opts?: ApplyActionOptions,
): Approval {
  if (isTerminal(approval.state)) fail('TERMINAL', `this approval is already ${approval.state}`);
  // Separation of duties first, so the submitter never gets a generic "not eligible".
  if (actor.id === approval.createdBy) {
    fail('SEPARATION_OF_DUTIES', 'the submitter cannot approve or reject their own request');
  }
  const step = currentStep(approval);
  if (!step) fail('NO_STEP', 'this approval has no open step to act on');
  if (!isEligible(step, actor.groups)) {
    fail('NOT_ELIGIBLE', 'your groups are not among this step’s approvers');
  }
  if (action !== 'approve' && action !== 'reject' && action !== 'request_proof' && action !== 'request_changes') {
    fail('INVALID_ACTION', 'action must be approve, reject, request_proof or request_changes');
  }

  const subjectRev = currentSubjectRevision(approval);
  const hasBeenRevised = subjectRev > 1 || (approval.revisions?.length ?? 0) > 1;
  if (opts?.expectedSubjectRevision !== undefined && opts.expectedSubjectRevision !== subjectRev) {
    fail('STALE_REVISION', 'A newer revision was submitted. Reopen and inspect the latest version before deciding.');
  }

  if (action === 'approve') {
    if (approval.state === 'waiting_for_proof') {
      fail('WAITING_FOR_PROOF', 'This request is waiting for a preview from the requester and cannot be approved yet.');
    }
    if (approval.state === 'changes_requested') {
      fail('CHANGES_REQUESTED', 'Changes were requested on this piece. Wait for the revised submission before approving.');
    }
    if (hasBeenRevised && opts?.expectedSubjectRevision === undefined) {
      fail('STALE_REVISION', 'This request has been revised. Reopen and confirm the current revision before approving.');
    }
  }

  const entry: ApprovalAction = {
    actor: actor.id,
    step: approval.stepIndex,
    action,
    ...(comment ? { comment } : {}),
    ...(opts?.anchor ? { anchor: opts.anchor } : {}),
    ...(approval.subjectRevision !== undefined || opts?.expectedSubjectRevision !== undefined || action === 'request_proof' || action === 'request_changes'
      ? { subjectRevision: subjectRev }
      : {}),
    ...(opts?.renditionFingerprint ? { renditionFingerprint: opts.renditionFingerprint } : {}),
    ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
    at: now,
  };
  const actions = [...approval.actions, entry];

  if (action === 'reject') {
    // Reject and close: permanently closes this request.
    return { ...approval, state: 'rejected', actions };
  }

  if (action === 'request_proof') {
    if (approval.subjectType === 'asset' && approval.subjectRef.startsWith('inst/')) {
      fail('INVALID_ACTION', 'Catalog submissions already carry their submitted file; use request_changes instead of request_proof.');
    }
    // Ask for preview: keeps the conversation open and assigns the next action to the requester.
    return {
      ...approval,
      state: 'waiting_for_proof',
      subjectRevision: subjectRev,
      actions,
    };
  }

  if (action === 'request_changes') {
    // Request changes: keeps the conversation open and assigns the next action to the requester.
    return {
      ...approval,
      state: 'changes_requested',
      subjectRevision: subjectRev,
      actions,
    };
  }

  const minValidRev = effectiveValidRevisionForStep(approval, approval.stepIndex);
  const approvers = new Set(
    actions
      .filter((a) => a.step === approval.stepIndex && a.action === 'approve' && (a.subjectRevision ?? 1) >= minValidRev)
      .map((a) => a.actor),
  );
  if (stepClears(step, approval.nominees, approvers)) {
    const nextIndex = approval.stepIndex + 1;
    const done = nextIndex >= approval.chain.steps.length;
    return {
      ...approval,
      state: done ? 'approved' : 'in_review',
      stepIndex: nextIndex,
      // Nominations are per-step and made at submit (step 0); later steps start clean.
      nominees: done ? approval.nominees : [],
      actions,
    };
  }
  // Recorded, step not yet cleared - remains under review at the same step.
  return { ...approval, state: 'in_review', actions };
}

export interface SubmitRevisionInput {
  summary: string;
  changes?: RevisionChange[];
  scopeChanged?: RevisionScopeChange;
  subjectRef?: string;
  title?: string;
  objectName?: string;
  destination?: string;
  dueAt?: string;
  exportReview?: import('./export-review.ts').ExportReviewSubject;
  renditionDigest?: string;
  idempotencyKey?: string;
}

const METADATA_ONLY_FIELDS = new Set(['dueat', 'due_at', 'note', 'notes', 'comment', 'internal_note']);

/**
 * Derive scope change strictly server-side by comparing actual fields. Never
 * trusts a client-supplied `scopeChanged: 'metadata'` when proof, subject,
 * destination, title, objectName, or substantive change fields actually moved.
 */
export function deriveRevisionScope(
  approval: Approval,
  input: Pick<SubmitRevisionInput, 'subjectRef' | 'title' | 'objectName' | 'destination' | 'dueAt' | 'exportReview' | 'renditionDigest' | 'changes'>,
): { scopeChanged: RevisionScopeChange; proofChanged: boolean; substantive: boolean } {
  const proofChanged = Boolean(
    input.exportReview && (!approval.exportReview || input.exportReview.fingerprint !== approval.exportReview.fingerprint || input.exportReview.sha256 !== approval.exportReview.sha256),
  );
  const renditionChanged = Boolean(
    input.renditionDigest && input.renditionDigest !== (approval.currentRenditionDigest ?? approval.exportReview?.sha256),
  );
  const subjectChanged = Boolean(input.subjectRef && input.subjectRef !== approval.subjectRef);
  const titleChanged = Boolean(input.title && input.title !== approval.title);
  const objectNameChanged = Boolean(input.objectName && input.objectName !== (approval.objectName ?? approval.title));
  const destinationChanged = Boolean(input.destination && input.destination !== approval.destination);
  const dueAtChanged = Boolean(input.dueAt && input.dueAt !== approval.dueAt);
  const hasSubstantiveChanges = Boolean(
    input.changes?.some((c) => !METADATA_ONLY_FIELDS.has(c.field.trim().toLowerCase())),
  );
  const answeringRequest = approval.state === 'waiting_for_proof' || approval.state === 'changes_requested';

  if (proofChanged) {
    return { scopeChanged: approval.exportReview ? 'visual' : 'proof_only', proofChanged: true, substantive: true };
  }
  if (renditionChanged) {
    return { scopeChanged: 'visual', proofChanged: false, substantive: true };
  }
  if (subjectChanged || destinationChanged) {
    return { scopeChanged: 'scope', proofChanged: false, substantive: true };
  }
  if (titleChanged || objectNameChanged || hasSubstantiveChanges) {
    return { scopeChanged: 'copy', proofChanged: false, substantive: true };
  }
  if (answeringRequest) {
    return { scopeChanged: 'scope', proofChanged: false, substantive: true };
  }
  if (dueAtChanged) {
    return { scopeChanged: 'metadata', proofChanged: false, substantive: false };
  }
  return { scopeChanged: 'metadata', proofChanged: false, substantive: false };
}

/**
 * Reassess earlier approvals when a revised submission arrives on an open thread.
 * A proof image or animation from an earlier revision is never valid proof that a
 * later revision was reviewed: any visual, proof, copy, scope, destination, title,
 * objectName, or subject change invalidates earlier approvals back to step 0 while
 * keeping their history intact. Only a strictly server-verified metadata-only update
 * (such as due date alone, outside waiting_for_proof/changes_requested) preserves
 * already-completed prior steps.
 */
export function reassessEarlierApprovals(
  approval: Approval,
  input: Pick<SubmitRevisionInput, 'scopeChanged' | 'subjectRef' | 'title' | 'objectName' | 'destination' | 'dueAt' | 'exportReview' | 'renditionDigest' | 'changes'>,
  nextRevision: number,
): ApprovalReassessment {
  const prevRev = currentSubjectRevision(approval);
  const derived = deriveRevisionScope(approval, input);
  const priorApprovals = approval.actions.filter(
    (a) => a.action === 'approve' && (a.subjectRevision ?? 1) <= prevRev && (a.subjectRevision ?? 1) >= effectiveValidRevisionForStep(approval, a.step),
  );

  // Strictly server-derived metadata-only update (e.g. dueAt alone with zero
  // proof, subject, destination, title, objectName, or substantive copy changes).
  if (!derived.substantive && derived.scopeChanged === 'metadata') {
    const preservedSteps = Array.from({ length: approval.stepIndex }, (_, i) => i);
    const currentStepActors = [...new Set(priorApprovals.filter((a) => a.step >= approval.stepIndex).map((a) => a.actor))];
    return {
      policy: 'preserve-prior-steps',
      resetFromStep: approval.stepIndex,
      invalidatedActors: currentStepActors,
      preservedSteps,
      reason: preservedSteps.length
        ? `Schedule metadata updated in revision ${nextRevision}; earlier completed steps stay valid.`
        : `Schedule metadata updated in revision ${nextRevision}.`,
    };
  }

  // Visual, proof, copy, destination, title, or scope changes invalidate all earlier
  // approvals so every step reviews the exact new revision and rendition.
  const invalidatedActors = [...new Set(priorApprovals.map((a) => a.actor))];
  const reason = derived.proofChanged
    ? (approval.exportReview
        ? `Revision ${nextRevision} replaced the visual proof; earlier approvals must review the new rendition.`
        : `Revision ${nextRevision} attached the requested visual proof; reviewers must inspect this rendition before approving.`)
    : invalidatedActors.length
      ? `Revision ${nextRevision} changed ${derived.scopeChanged} scope; ${invalidatedActors.length} earlier ${invalidatedActors.length === 1 ? 'approval requires' : 'approvals require'} re-review.`
      : `Revision ${nextRevision} submitted for review.`;

  return {
    policy: 'reverify-all',
    resetFromStep: 0,
    invalidatedActors,
    preservedSteps: [],
    reason,
  };
}

/**
 * Submit a revised version on the same open approval conversation (submitter only).
 * Preserves all earlier comments, revision snapshots, and decision history while
 * advancing subjectRevision and reassessing earlier approvals.
 */
export function submitRevision(
  approval: Approval,
  actorId: string,
  input: SubmitRevisionInput,
  now: string,
): Approval {
  if (actorId !== approval.createdBy) fail('NOT_ELIGIBLE', 'only the submitter can submit a revision on this request');
  if (isTerminal(approval.state)) fail('TERMINAL', `this approval is already ${approval.state}`);

  // Catalog asset submissions (inst/*) are bound to their catalog record; never
  // mutate their subjectType or replace their subjectRef via generic /revise.
  const isCatalogSubmission = approval.subjectType === 'asset' && approval.subjectRef.startsWith('inst/');
  if (isCatalogSubmission && (input.exportReview || (input.subjectRef && input.subjectRef !== approval.subjectRef))) {
    fail('SUBJECT_IMMUTABLE', 'Catalog submission subjects cannot be replaced through approval revisions.');
  }

  // Answering waiting_for_proof requires an actual uploaded proof file, never text alone.
  // A delivery already holds its file, so a reply to an older request is enough.
  if (approval.state === 'waiting_for_proof' && !input.exportReview && approval.subjectType !== 'delivery') {
    fail('PROOF_REQUIRED', 'Attach a visual preview file before returning this request for review.');
  }

  const prevRev = currentSubjectRevision(approval);
  const nextRev = prevRev + 1;
  const derived = deriveRevisionScope(approval, input);
  const reassessment = reassessEarlierApprovals(approval, input, nextRev);

  const existingRevisions: ApprovalRevisionSnapshot[] = approval.revisions && approval.revisions.length > 0
    ? [...approval.revisions]
    : [{
        revision: prevRev,
        at: approval.createdAt,
        by: approval.createdBy,
        summary: 'Initial submission',
        changes: [],
        scopeChanged: 'scope',
        subjectRef: approval.subjectRef,
        title: approval.title,
        ...(approval.destination ? { destination: approval.destination } : {}),
        ...(approval.dueAt ? { dueAt: approval.dueAt } : {}),
        ...(approval.currentRenditionDigest ? { renditionDigest: approval.currentRenditionDigest } : {}),
        ...(approval.exportReview ? { exportReview: approval.exportReview } : {}),
      }];

  const carriedExportReview = !input.exportReview && approval.exportReview
    ? {
        ...approval.exportReview,
        blobPrefix: approval.exportReview.blobPrefix
          ?? (prevRev > 1 ? `approval-artifact/${approval.id}/rev/${prevRev}` : `approval-artifact/${approval.id}`),
      }
    : undefined;
  const nextExportReview = input.exportReview ?? carriedExportReview;
  const nextSubjectRef = approval.subjectType === 'export-review' && input.exportReview
    ? `export-review:${input.exportReview.fingerprint}`
    : (input.subjectRef ?? approval.subjectRef);
  const nextTitle = input.title ?? approval.title;
  const nextDestination = input.destination ?? approval.destination;
  const nextDueAt = input.dueAt ?? approval.dueAt;
  const nextRenditionDigest = input.exportReview?.sha256 ?? input.renditionDigest ?? approval.currentRenditionDigest;
  const scopeChanged: RevisionScopeChange = derived.scopeChanged;

  const snapshot: ApprovalRevisionSnapshot = {
    revision: nextRev,
    at: now,
    by: actorId,
    summary: input.summary,
    changes: input.changes ? [...input.changes] : [],
    scopeChanged,
    subjectRef: nextSubjectRef,
    title: nextTitle,
    ...(nextDestination ? { destination: nextDestination } : {}),
    ...(nextDueAt ? { dueAt: nextDueAt } : {}),
    ...(nextRenditionDigest ? { renditionDigest: nextRenditionDigest } : {}),
    ...(nextExportReview ? { exportReview: nextExportReview } : {}),
    reassessment,
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  };

  const stepValidFromRevision: Record<number, number> = { ...(approval.stepValidFromRevision ?? {}) };
  if (reassessment.policy === 'preserve-prior-steps') {
    for (let i = 0; i < approval.chain.steps.length; i++) {
      if (i < reassessment.resetFromStep) {
        stepValidFromRevision[i] = effectiveValidRevisionForStep(approval, i);
      } else {
        stepValidFromRevision[i] = nextRev;
      }
    }
  } else {
    for (let i = 0; i < approval.chain.steps.length; i++) {
      stepValidFromRevision[i] = nextRev;
    }
  }

  const reviseAction: ApprovalAction = {
    actor: actorId,
    step: reassessment.resetFromStep,
    action: 'revise',
    comment: input.summary,
    subjectRevision: nextRev,
    ...(nextExportReview ? { renditionFingerprint: nextExportReview.fingerprint } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    at: now,
  };

  return {
    ...approval,
    ...(nextExportReview ? { exportReview: nextExportReview } : {}),
    subjectRef: nextSubjectRef,
    title: nextTitle,
    ...(input.objectName ? { objectName: input.objectName } : {}),
    ...(nextDestination ? { destination: nextDestination } : {}),
    ...(nextDueAt ? { dueAt: nextDueAt } : {}),
    ...(nextRenditionDigest ? { currentRenditionDigest: nextRenditionDigest } : {}),
    state: 'in_review',
    stepIndex: reassessment.resetFromStep,
    subjectRevision: nextRev,
    validFromRevision: reassessment.policy === 'preserve-prior-steps' ? (approval.validFromRevision ?? 1) : nextRev,
    stepValidFromRevision,
    revisions: [...existingRevisions, snapshot],
    actions: [...approval.actions, reviseAction],
  };
}

/**
 * Append a conversation comment (anchored to an object, page, time range, or general)
 * to an open approval thread without changing its approval state.
 */
export function addReviewComment(
  approval: Approval,
  comment: ReviewComment,
): Approval {
  if (isTerminal(approval.state)) fail('TERMINAL', `this approval is already ${approval.state}`);
  const existing = approval.comments ?? [];
  if (comment.idempotencyKey && existing.some((c) => c.idempotencyKey === comment.idempotencyKey)) {
    return approval;
  }
  return {
    ...approval,
    comments: [...existing, comment],
  };
}

/**
 * Withdraw - submitter only, only while not terminal. The withdrawal goes on
 * the trail as its own action, so the last action of a withdrawn approval
 * names the person who withdrew it and when, never an earlier reviewer.
 */
export function withdraw(approval: Approval, actorId: string, now: string): Approval {
  if (actorId !== approval.createdBy) fail('NOT_ELIGIBLE', 'only the submitter can withdraw this request');
  if (isTerminal(approval.state)) fail('TERMINAL', `this approval is already ${approval.state}`);
  const entry: ApprovalAction = { actor: actorId, step: approval.stepIndex, action: 'withdraw', at: now };
  return { ...approval, state: 'withdrawn', actions: [...approval.actions, entry] };
}

/** The revision a stored approval was read at. */
export function approvalRevision(approval: Approval): number {
  return approval.revision ?? 0;
}

/** Parse a step rule from loose input (`"any"`, `"all"`, `"quorum(2)"`, or `{ quorum: 2 }`). */
export function parseRule(rule: unknown): StepRule | null {
  if (rule === 'any' || rule === 'all') return rule;
  if (typeof rule === 'string') {
    const m = /^quorum\((\d+)\)$/.exec(rule);
    if (m) return { quorum: Math.max(1, Number(m[1])) };
  }
  if (rule && typeof rule === 'object' && 'quorum' in rule) {
    const q = Number((rule as { quorum: unknown }).quorum);
    if (Number.isFinite(q) && q >= 1) return { quorum: Math.floor(q) };
  }
  return null;
}

/** Coerce untrusted JSON into a valid Chain, or null. The id comes from the route, never the body. */
export function normalizeChain(id: string, spec: unknown): Chain | null {
  if (!spec || typeof spec !== 'object') return null;
  const s = spec as { name?: unknown; version?: unknown; steps?: unknown };
  if (!Array.isArray(s.steps) || s.steps.length === 0) return null;
  const steps: ChainStep[] = [];
  for (const raw of s.steps) {
    if (!raw || typeof raw !== 'object') return null;
    const st = raw as { name?: unknown; approvers?: unknown; rule?: unknown };
    const ap = st.approvers && typeof st.approvers === 'object' ? (st.approvers as { groups?: unknown }) : null;
    const groups = Array.isArray(ap?.groups) ? ap.groups.filter((g): g is string => typeof g === 'string') : [];
    if (groups.length === 0) return null;
    const rule = parseRule(st.rule);
    if (!rule) return null;
    const name = typeof st.name === 'string' && st.name.trim() ? st.name.slice(0, 100) : `Step ${steps.length + 1}`;
    steps.push({ name, approvers: { groups }, rule });
  }
  return {
    id,
    name: typeof s.name === 'string' && s.name.trim() ? s.name.slice(0, 100) : id,
    ...(typeof s.version === 'number' ? { version: s.version } : {}),
    steps,
    onReject: 'return-to-submitter',
  };
}
