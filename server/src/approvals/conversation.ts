// SPDX-License-Identifier: MPL-2.0
/**
 * Open review conversation helpers: capability descriptor, anchored feedback
 * validation, structured change summaries, request/reminder deduplication, and
 * policy-only (non-visual) approval classification.
 */
import { UNSAFE_TEXT } from '../projects/files.ts';
import {
  currentSubjectRevision,
  isTerminal,
  isWaitingOnRequester,
  nextOwnerOf,
  type Approval,
  type FeedbackAnchor,
  type ReviewerActionKind,
  type RevisionChange,
  type RevisionScopeChange,
} from './engine.ts';

/** Additive capability descriptor advertised by discovery, org-config, session,
 *  and /api/v1/approvals. Older clients without this capability never see
 *  waiting_for_proof or changes_requested items in their actionable inbox. */
export const REVIEW_CONVERSATION_CAPABILITIES = Object.freeze({
  version: 1,
  states: Object.freeze(['waiting_for_proof', 'changes_requested'] as const),
  actions: Object.freeze(['request_proof', 'request_changes', 'revise', 'comment', 'remind'] as const),
  anchors: Object.freeze(['general', 'object', 'page', 'time_range'] as const),
  policyOnly: true,
  olderClientsGuard: 'waiting-states-excluded-from-inbox',
});

export type ReviewConversationCapabilities = typeof REVIEW_CONVERSATION_CAPABILITIES;

const POLICY_ONLY_SUBJECTS = new Set<string>([
  'config',
  'guest-link',
  'tool-change',
  'delivery',
  'company-profile',
]);

/** True when this approval states a non-visual policy decision rather than
 *  expecting a rendered visual proof. */
export function isPolicyOnlyApproval(approval: Pick<Approval, 'approvalMode' | 'subjectType' | 'exportReview' | 'brandPage' | 'sourceReview' | 'deliveryReview'>): boolean {
  if (approval.approvalMode === 'policy-only') return true;
  if (approval.approvalMode === 'visual') return false;
  if (approval.exportReview || approval.brandPage || approval.sourceReview || approval.deliveryReview) return false;
  return POLICY_ONLY_SUBJECTS.has(approval.subjectType);
}

/** Validate and normalize a feedback anchor. Omitted/null falls back to general.
 *  Returns null when raw is malformed. */
export function parseFeedbackAnchor(raw: unknown): FeedbackAnchor | null {
  if (raw === undefined || raw === null) return { kind: 'general' };
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const kind = v.kind;
  if (kind === 'general' || kind === undefined) return { kind: 'general' };

  const readLabel = (): string | undefined | null => {
    if (v.label === undefined || v.label === null || v.label === '') return undefined;
    if (typeof v.label !== 'string' || v.label.length > 120 || UNSAFE_TEXT.test(v.label)) return null;
    return v.label.trim();
  };

  if (kind === 'object') {
    if (typeof v.objectId !== 'string' || !v.objectId.trim() || v.objectId.length > 120 || UNSAFE_TEXT.test(v.objectId)) return null;
    const label = readLabel();
    if (label === null) return null;
    return { kind: 'object', objectId: v.objectId.trim(), ...(label ? { label } : {}) };
  }

  if (kind === 'page') {
    const page = Number(v.page);
    if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) return null;
    const label = readLabel();
    if (label === null) return null;
    return { kind: 'page', page, ...(label ? { label } : {}) };
  }

  if (kind === 'time_range') {
    const startMs = Number(v.startMs);
    const endMs = Number(v.endMs);
    const MAX_MS = 24 * 60 * 60 * 1000;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs < startMs || endMs > MAX_MS) return null;
    const label = readLabel();
    if (label === null) return null;
    return { kind: 'time_range', startMs: Math.round(startMs), endMs: Math.round(endMs), ...(label ? { label } : {}) };
  }

  return null;
}

const VALID_SCOPES = new Set<RevisionScopeChange>(['proof_only', 'copy', 'visual', 'scope', 'metadata']);

export function parseScopeChange(raw: unknown): RevisionScopeChange | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !VALID_SCOPES.has(raw as RevisionScopeChange)) return null;
  return raw as RevisionScopeChange;
}

export function parseRevisionChanges(raw: unknown): RevisionChange[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 50) return null;
  const out: RevisionChange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec.field !== 'string' || !rec.field.trim() || rec.field.length > 120 || UNSAFE_TEXT.test(rec.field)) return null;
    const change: RevisionChange = { field: rec.field.trim() };
    if (rec.label !== undefined) {
      if (typeof rec.label !== 'string' || rec.label.length > 120 || UNSAFE_TEXT.test(rec.label)) return null;
      if (rec.label.trim()) change.label = rec.label.trim();
    }
    if (rec.before !== undefined && rec.before !== null) {
      if (typeof rec.before !== 'string' || rec.before.length > 500) return null;
      change.before = rec.before;
    } else if (rec.before === null) {
      change.before = null;
    }
    if (rec.after !== undefined && rec.after !== null) {
      if (typeof rec.after !== 'string' || rec.after.length > 500) return null;
      change.after = rec.after;
    } else if (rec.after === null) {
      change.after = null;
    }
    if (rec.kind !== undefined) {
      if (rec.kind !== 'added' && rec.kind !== 'changed' && rec.kind !== 'removed') return null;
      change.kind = rec.kind;
    }
    out.push(change);
  }
  return out;
}

export function summarizeChanges(changes: RevisionChange[], explicitSummary?: string): string {
  const clean = typeof explicitSummary === 'string' ? explicitSummary.trim() : '';
  if (clean) return clean.slice(0, 1000);
  if (!changes.length) return 'Submitted a revised version for review.';
  const lines = changes.slice(0, 4).map((c) => {
    const name = c.label || c.field;
    if (c.kind === 'added' || (c.before == null && c.after != null)) return `Added ${name}${c.after ? `: ${c.after}` : ''}`;
    if (c.kind === 'removed' || (c.before != null && c.after == null)) return `Removed ${name}`;
    if (c.before != null && c.after != null) return `Updated ${name} from "${c.before}" to "${c.after}"`;
    return `Updated ${name}`;
  });
  const suffix = changes.length > 4 ? ` (+${changes.length - 4} more)` : '';
  return `${lines.join('; ')}${suffix}`.slice(0, 1000);
}

export function parseIsoDate(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function parseIdempotencyKey(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(raw)) return null;
  return raw;
}

export interface DeduplicationCheck {
  deduplicated: boolean;
  reason?: 'idempotency-key' | 'already-waiting-for-proof' | 'already-changes-requested';
}

/**
 * Deduplicate repeated proof/change requests against the active approval chain,
 * current step, and current subject revision so offline retries or two reviewers
 * clicking Ask for preview do not create duplicate open requests or spam notices.
 */
export function checkDuplicateRequest(
  approval: Approval,
  action: ReviewerActionKind,
  opts: { idempotencyKey?: string; comment?: string; anchor?: FeedbackAnchor },
): DeduplicationCheck {
  const rev = currentSubjectRevision(approval);
  if (opts.idempotencyKey) {
    const seen = approval.actions.some(
      (a) => a.idempotencyKey === opts.idempotencyKey && a.action === action,
    );
    if (seen) return { deduplicated: true, reason: 'idempotency-key' };
  }
  if (action === 'request_proof' && approval.state === 'waiting_for_proof') {
    const alreadyOpen = approval.actions.some(
      (a) => a.action === 'request_proof' && a.step === approval.stepIndex && (a.subjectRevision ?? 1) === rev,
    );
    if (alreadyOpen) return { deduplicated: true, reason: 'already-waiting-for-proof' };
  }
  if (action === 'request_changes' && approval.state === 'changes_requested') {
    const trimmed = (opts.comment ?? '').trim();
    const anchorKey = JSON.stringify(opts.anchor ?? { kind: 'general' });
    const sameOpen = approval.actions.some(
      (a) => a.action === 'request_changes'
        && a.step === approval.stepIndex
        && (a.subjectRevision ?? 1) === rev
        && ((a.comment ?? '').trim() === trimmed && JSON.stringify(a.anchor ?? { kind: 'general' }) === anchorKey),
    );
    if (sameOpen) return { deduplicated: true, reason: 'already-changes-requested' };
  }
  return { deduplicated: false };
}

export const DEFAULT_REMINDER_COOLDOWN_MS = 15 * 60 * 1000;

export function reminderKeyOf(approval: Approval): string {
  return `${approval.chainId}:${approval.stepIndex}:rev${currentSubjectRevision(approval)}:${approval.state}:${nextOwnerOf(approval)}`;
}

/**
 * Decide whether a reminder for the current next owner may be sent now, or
 * should be deduplicated against an active reminder for the same chain/step/revision.
 */
export function checkReminderAllowed(
  approval: Approval,
  nowMs: number,
  cooldownMs = DEFAULT_REMINDER_COOLDOWN_MS,
): { allowed: boolean; key: string; nextAllowedAt?: string } {
  if (isTerminal(approval.state)) return { allowed: false, key: reminderKeyOf(approval) };
  const key = reminderKeyOf(approval);
  if (approval.lastRemindedKey === key && approval.lastRemindedAt) {
    const lastMs = Date.parse(approval.lastRemindedAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
      return { allowed: false, key, nextAllowedAt: new Date(lastMs + cooldownMs).toISOString() };
    }
  }
  return { allowed: true, key };
}

/** Whether a notice for this approval/owner/state/revision is already live and un-ended. */
export function hasActiveOwnerNotice(
  messages: ReadonlyArray<{ kind: string; endsAt?: string; data?: Record<string, string> }>,
  approvalId: string,
  state: string,
  subjectRevision: number,
  nowMs: number,
): boolean {
  return messages.some((m) => {
    if (m.kind !== 'approval') return false;
    if (m.data?.['approvalId'] !== approvalId) return false;
    if (m.data?.['state'] !== state) return false;
    if (m.data?.['subjectRevision'] !== String(subjectRevision)) return false;
    if (m.endsAt && Date.parse(m.endsAt) <= nowMs) return false;
    return true;
  });
}

export function isOpenReviewState(state: Approval['state']): boolean {
  return !isTerminal(state);
}

export { isWaitingOnRequester };
