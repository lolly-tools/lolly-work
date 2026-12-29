import { postgresJoinLinks } from './join-links-postgres.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { containmentAudit, type ContainmentCommand, type HoldScope, type IncidentReceipt } from '../programmes/hold.ts';
import { MAX_PENDING_DESIGN_REPLIES, type DesignFieldReply } from './types.ts';
import { createPostgresOidcLogout } from '../iam/oidc-logout-postgres.ts';
import { createPostgresEventSubscriptions } from '../events/store.ts';
import { createPostgresMemberSessions } from '../iam/member-sessions-store.ts';
import { createPostgresSubjects, guardLastOwner } from '../privacy/postgres.ts';
import { COMMENT_THREAD_LIMIT, type CommentThread } from '@lolly-tools/core/canvas-review-v1';
import type { CanvasCheckpoint, CanvasOp } from '@lolly-tools/core/canvas-op-v1';
import { auditWhere } from '../audit/filter.ts';
import { projectFileAssetId, PROJECT_FILE_OVERHEAD_BYTES, type ProjectFileRecord } from '../projects/files.ts';
/**
 * Postgres Store driver - binds the Store seam to migrations/0001_init.sql.
 *
 * `pg` is imported lazily so the server (and the whole test suite) still runs
 * with zero runtime deps when DATABASE_URL is unset - the memory driver stays
 * the default. Audit appends serialize on a pg advisory lock so the hash
 * chain never forks under concurrent writers.
 */
import { canonicalJson, randomId, sha256Hex } from '../lib/crypto.ts';
import { publicationRejectedError } from '../catalog/verify-signed-pack.ts';
import { nextEvent, type AuditAnchor, type AuditEvent, type AuditEventBody } from '../audit/chain.ts';
import { clientBucket, type ClientInfo } from '../fleet/client-header.ts';
import { eligibleForCurrentStep, type Approval, type Chain } from '../approvals/engine.ts';
import { GROUP_NAMED_ROLES, PERSON_ROLES, roleFromGroups, type Grant, type RoleGroups } from '../rbac/evaluate.ts';
import type { ToolOverlay } from '../policy/overlay.ts';
import { hasFlagOpinion, type FlagGovernance } from '../policy/feature-flags.ts';
import type { InjectableRecord } from '../injectables/types.ts';
import { pendingAgainst } from './migrate.ts';
import { guardPool, pgPoolOptions } from './pg-options.ts';
import type { LinkRecord } from '../links/sign.ts';
import type { StoredEvent } from '../telemetry/ingest.ts';
import type { Message } from '../inbox/target.ts';
import type { LifecycleRow, OnExpiry } from '../catalog/lifecycle.ts';
import type { CredentialRow } from '../catalog/credentials.ts';
import type { InstanceAssetRecord } from '../catalog/instance-assets.ts';
import type { AssetMetaRecord, CatalogFieldDef } from '../catalog/asset-meta.ts';
import type { CatalogTagRule } from '../catalog/tag-rules.ts';
import type { FirstExperiencePolicy } from '../policy/first-experience.ts';
import { sortCollections, type CollectionRecord } from '../catalog/collections.ts';
import { sortProgrammes, withPartnerMarker, type ProgrammeRecord } from '../programmes/types.ts';
import type { CompanyRecord, MembershipRecord } from '../programmes/people.ts';
import type { PartnerDomainRecord } from '../programmes/domains.ts';
import type { PartnerFolderRecord } from '../programmes/folders.ts';
import type { AssetLicenceRecord, AssetRightsMarkRecord } from '../catalog/rights.ts';
import type { RightsChoiceRecord } from '../programmes/rights.ts';
import { rightsChoicePicked } from '../programmes/rights-pick.ts';
import type { InstanceDefaultRecord } from '../catalog/rights-mode.ts';
import type { ProgrammeExitRecord } from '../programmes/exit.ts';
import type { CompanyProfile, CompanyProfileRecord, CompanyProfileRevision, CompanyProfileSettings } from '../programmes/profile.ts';
import type { AssetVersionRecord } from '../catalog/versions.ts';
import type { ProviderFragment, ProviderKind, ProviderRecord } from '../catalog/providers/types.ts';
import type { DeliveryRecord, DeliveryResultRecord } from '../delivery/types.ts';
import { PLACEMENT_MAX_HOSTS, summarisePlacementUse, type PlacementRecord } from '../placements/types.ts';
import type { ProjectAccess } from '../rbac/project-access.ts';
import type { ProjectFolderRecord } from './types.ts';
import type { AccountAgentRecord, DocumentAgentRecord, ProjectAgentRecord } from './types.ts';
import {
  newestVersionFirst, normalizeSessionVersionAnnotation, normalizeSessionVersionWrite, planSessionVersionAnnotate, planSessionVersionPut,
  resolveVersionLimits, sessionRevisionCommitVersion, sessionVersionContent, sessionVersionId, versionHistoryEntry, versionListLimit,
  type SessionVersionAnnotate, type SessionVersionLimits, type SessionVersionPut, type SessionVersionRow, type SessionVersionSummary,
  type SessionVersionWrite,
} from './types.ts';
import { createPostgresPasskeys } from '../iam/passkeys/postgres.ts';
import { createPostgresRenderStore } from '../renders/postgres.ts';
import { createPostgresBrandPageStore } from '../brand-pages/store.ts';
import { createPostgresBrandEditStore } from '../brand/edit-store.ts';
import { createPostgresRenderApiStore } from '../render-api/store.ts';
import { createPostgresUploadStore } from '../uploads/postgres.ts';
import { createPostgresCampaignAndTriggerStore } from '../campaigns/store.ts';
import { createPostgresSocialStore } from '../comments/social-store.ts';
import {
  COMMENT_NOTICE_COUNT_MAX, SESSION_REVISION_LIMIT, UNRECORDED_CALLBACK_ATTEMPT, commentNoticeId, effectiveGroups, noticeKeepCount, noticeListLimit, validateProjectTransferMetadataLimits,
  type ProjectTransferMetadata,
  type CommentNotice, type CommentNoticeWrite,
  type AccessRequestMatch, type AccessRequestRecord, type ProjectMemberRole,
  type ApiTokenRecord, type TokenRenderCharge, type TokenUsageDay, type AutomationCallbackOutcome, type AutomationCallbackRecord, type AutomationCallbackState, type AutomationJobRecord, type EdgePurgeRecord, type CollabSnapshot, type DeviceCodeRecord, type FleetRow, type InstallRow, type InvitationRecord, type ListUsersPageOpts, type LocalGroupRecord, type PasswordAttempt, type PasswordCredentialRecord, type PasswordLinkRecord, type ProjectMemberRecord, type ProjectRecord, type ProjectUserStateRecord, type ShareGroupRecord, type UserIdentityRecord,
  type ScimTokenRecord, type SessionRecord, type SessionRevision, type Store, type SubmitQuotaRow, type UserRecord,
} from './types.ts';

/** One api_tokens row → record (plans/35 wave 2). */
function apiTokenFromRow(r: Record<string, unknown>): ApiTokenRecord {
  return {
    id: r.id as string,
    label: r.label as string,
    role: r.role as string,
    ...(r.scopes ? { scopes: r.scopes as string[] } : {}),
    ...(r.tools ? { tools: r.tools as string[] } : {}),
    ...(r.groups ? { groups: r.groups as string[] } : {}),
    ...(r.limits ? { limits: r.limits as ApiTokenRecord['limits'] } : {}),
    ...(r.via === 'programme' ? { via: 'programme' as const } : {}),
    tokenHash: r.token_hash as string,
    createdBy: r.created_by as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    ...(r.expires_at ? { expiresAt: new Date(r.expires_at as string).toISOString() } : {}),
    ...(r.last_used_at ? { lastUsedAt: new Date(r.last_used_at as string).toISOString() } : {}),
    ...(r.revoked_at ? { revokedAt: new Date(r.revoked_at as string).toISOString() } : {}),
  };
}

/** One token_usage row -> record (migrations/0094). */
function tokenUsageFromRow(r: Record<string, unknown>): TokenUsageDay {
  return {
    tokenId: r.token_id as string, day: r.day as string, calls: Number(r.calls), renders: Number(r.renders), busiestMinute: Number(r.busiest_minute),
    rateLimited: Number(r.rate_limited), budgetRefused: Number(r.budget_refused),
    ...(r.last_refused_at ? { lastRefusedAt: new Date(r.last_refused_at as string).toISOString() } : {}),
    ...(r.last_refused_code ? { lastRefusedCode: r.last_refused_code as string } : {}),
  };
}

/** One partner_company_profiles row -> record (migrations/0089). */
function companyProfileFromRow(r: Record<string, unknown>): CompanyProfileRecord {
  const at = r.updated_at ? new Date(r.updated_at as string).toISOString() : '';
  return { companyId: r.company_id as string, revision: Number(r.revision), profile: (r.profile ?? {}) as CompanyProfile,
    settings: (r.settings ?? {}) as CompanyProfileSettings, ...(r.kit ? { kit: r.kit as { assetId: string } } : {}), updatedBy: r.updated_by as string, updatedAt: Number(r.revision) ? at : '' };
}

function companyProfileRevisionFromRow(r: Record<string, unknown>): CompanyProfileRevision {
  return { companyId: r.company_id as string, revision: Number(r.revision), profile: (r.profile ?? {}) as CompanyProfile,
    updatedBy: r.updated_by as string, updatedAt: new Date(r.updated_at as string).toISOString() };
}

/** One document-scoped agent credential, without its original bearer. */
function documentAgentFromRow(r: Record<string, unknown>): DocumentAgentRecord {
  return { id: r.id as string, sessionId: r.session_id as string, projectId: r.project_id as string,
    userId: r.user_id as string, createdBy: r.created_by as string, label: r.label as string,
    role: r.role as DocumentAgentRecord['role'], tokenHash: r.token_hash as string,
    createdAt: new Date(r.created_at as string).toISOString(), expiresAt: new Date(r.expires_at as string).toISOString(),
    ...(r.revoked_at ? { revokedAt: new Date(r.revoked_at as string).toISOString() } : {}) };
}

function projectAgentFromRow(r: Record<string, unknown>): ProjectAgentRecord {
  const { sessionId: _sessionId, ...record } = documentAgentFromRow(r);
  return record;
}

function accountAgentFromRow(r: Record<string, unknown>): AccountAgentRecord {
  const { sessionId: _sessionId, projectId: _projectId, ...record } = documentAgentFromRow(r);
  return record;
}

/** One comment_notices row -> notice (migration 0052). */
function commentNoticeFromRow(r: Record<string, unknown>): CommentNotice {
  return { id: r.id as string, userId: r.user_id as string, threadId: r.thread_id as string, sessionId: r.session_id as string,
    projectId: r.project_id as string, kind: r.kind as CommentNotice['kind'], actorId: r.actor_id as string,
    messageId: r.message_id as string, count: Number(r.count), createdAt: new Date(r.created_at as string).toISOString() };
}

/** An invitation's projects as stored: only the known keys. */
function invitationProjectsJson(list: NonNullable<InvitationRecord['projects']>): NonNullable<InvitationRecord['projects']> {
  return list.map((p) => ({ projectId: p.projectId, role: p.role, ...(p.invitedBy ? { invitedBy: p.invitedBy } : {}) }));
}

/** One invitations row -> record (plans/74 W-ID-2). */
function invitationFromRow(r: Record<string, unknown>): InvitationRecord {
  const iso = (v: unknown): string => new Date(v as string).toISOString();
  return {
    id: r.id as string,
    email: r.email as string,
    groups: (r.groups as string[]) ?? [],
    invitedBy: r.invited_by as string,
    createdAt: iso(r.created_at),
    ...(r.expires_at ? { expiresAt: iso(r.expires_at) } : {}),
    ...(r.accepted_at ? { acceptedAt: iso(r.accepted_at) } : {}),
    ...(r.accepted_user_id ? { acceptedUserId: r.accepted_user_id as string } : {}),
    ...(r.revoked_at ? { revokedAt: iso(r.revoked_at) } : {}),
    projects: Array.isArray(r.projects) ? (r.projects as NonNullable<InvitationRecord['projects']>) : [],
    // Only the non-default is carried, so a console row reads the same from both drivers.
    // A person who joined through an open link has the link's id instead of a
    // word of their own in created_via (migration 0115).
    ...(r.join_link_id ? { createdVia: 'link' as const, joinLinkId: r.join_link_id as string }
      : r.created_via === 'project' || r.created_via === 'request' ? { createdVia: r.created_via } : {}),
    linkVersion: Number(r.link_version ?? 1),
    ...(r.opened_at ? { openedAt: iso(r.opened_at) } : {}),
    ...(r.password_setup ? { passwordSetup: true } : {}),
  };
}

/** One access_requests row -> record (migration 0044). Empty columns are
 *  left off, so both drivers read a row the same way. */
function accessRequestFromRow(r: Record<string, unknown>): AccessRequestRecord {
  const iso = (v: unknown): string => new Date(v as string).toISOString();
  return {
    id: r.id as string,
    kind: r.kind as AccessRequestRecord['kind'],
    status: r.status as AccessRequestRecord['status'],
    email: r.email as string,
    ...(r.user_id ? { userId: r.user_id as string } : {}),
    ...(r.identity_sub ? { identitySub: r.identity_sub as string } : {}),
    ...(r.idp ? { idp: r.idp as string } : {}),
    ...(r.name ? { name: r.name as string } : {}),
    ...(r.project_id ? { projectId: r.project_id as string } : {}),
    ...(r.via_session_id ? { viaSessionId: r.via_session_id as string } : {}),
    ...(r.invitation_id ? { invitationId: r.invitation_id as string } : {}),
    ...(r.role ? { role: r.role as ProjectMemberRole } : {}),
    ...(r.current_access ? { currentRole: r.current_access as ProjectAccess } : {}),
    ...(r.note ? { note: r.note as string } : {}),
    ...(r.requested_by ? { requestedBy: r.requested_by as string } : {}),
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    ...(r.answered_at ? { answeredAt: iso(r.answered_at) } : {}),
    ...(r.answered_by ? { answeredBy: r.answered_by as string } : {}),
    ...(r.answer_role ? { answerRole: r.answer_role as ProjectMemberRole } : {}),
    ...(r.result_invitation_id ? { resultInvitationId: r.result_invitation_id as string } : {}),
  };
}

const REQUEST_ROLES_AT_MOST: Record<ProjectMemberRole, ProjectMemberRole[]> = {
  viewer: ['viewer'], commenter: ['viewer', 'commenter'], editor: ['viewer', 'commenter', 'editor'],
  manager: ['viewer', 'commenter', 'editor', 'manager'],
};

/** The WHERE clause for `closeAccessRequests`: live open rows matching every
 *  given field. Values start at `$first`. */
function requestMatchSql(q: AccessRequestMatch, first: number): { sql: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  const add = (expr: (n: string) => string, v: unknown): void => { values.push(v); parts.push(expr(`$${first + values.length - 1}`)); };
  if (q.kind) add((n) => `kind = ${n}`, q.kind);
  if (q.projectId) add((n) => `project_id = ${n}`, q.projectId);
  if (q.userId) add((n) => `user_id = ${n}`, q.userId);
  if (q.email) add((n) => `email = ${n}`, q.email.trim().toLowerCase());
  if (q.invitationId) add((n) => `invitation_id = ${n}`, q.invitationId);
  if (q.roleAtMost) add((n) => `role = any(${n}::text[])`, REQUEST_ROLES_AT_MOST[q.roleAtMost]);
  return { sql: parts.length ? ` and ${parts.join(' and ')}` : '', values };
}

function automationJobFromRow(r: Record<string, unknown>): AutomationJobRecord {
  return {
    id: r.id as string, principal: r.principal as string, verb: r.verb as string,
    request: (r.request as Record<string, unknown>) ?? {}, state: r.state as AutomationJobRecord['state'],
    leaseOwner: r.lease_owner as string | undefined, leaseToken: Number(r.lease_token ?? 0),
    ...(r.lease_until ? { leaseUntil: new Date(r.lease_until as string).toISOString() } : {}),
    createdAt: new Date(r.created_at as string).toISOString(), updatedAt: new Date(r.updated_at as string).toISOString(),
    ...(r.finished_at ? { finishedAt: new Date(r.finished_at as string).toISOString() } : {}),
    ...(r.result_ref ? { resultRef: r.result_ref as string } : {}), ...(r.result_mime ? { resultMime: r.result_mime as string } : {}),
    ...(r.result_sha256 ? { resultSha256: r.result_sha256 as string } : {}),
    ...(r.error ? { error: r.error as string } : {}), ...(r.callback_url ? { callbackUrl: r.callback_url as string } : {}),
    ...(r.callback_failed ? { callbackFailed: true } : {}), ...(r.progress ? { progress: r.progress as { done: number; total: number } } : {}),
    ...(r.idempotency_key ? { idempotencyKey: r.idempotency_key as string } : {}), priority: Number(r.priority ?? 0), attempt: Number(r.attempt ?? 0),
    // The outbox entry, when there is one, decides the flag: true until acknowledged.
    ...(r.cb_id ? {
      callbackFailed: r.cb_state !== 'acknowledged',
      callback: {
        id: r.cb_id as string, state: r.cb_state as AutomationCallbackState, attempts: Number(r.cb_attempt ?? 0),
        ...(r.cb_last_outcome ? { lastOutcome: r.cb_last_outcome as AutomationCallbackOutcome } : {}),
        ...(r.cb_last_status !== null && r.cb_last_status !== undefined ? { lastStatus: Number(r.cb_last_status) } : {}),
        ...(r.cb_state === 'pending' ? { nextAttemptAt: new Date(r.cb_next_attempt_at as string).toISOString() } : {}),
      },
    } : {}),
  };
}

/** Job reads join the callback outbox entry: it decides the flag and the summary. */
const AUTOMATION_JOB_SELECT = `select j.*, c.id as cb_id, c.state as cb_state, c.attempt as cb_attempt, c.next_attempt_at as cb_next_attempt_at,
  c.last_outcome as cb_last_outcome, c.last_status as cb_last_status
  from automation_jobs j left join automation_callbacks c on c.job_id = j.id`;

function callbackFromRow(r: Record<string, unknown>): AutomationCallbackRecord {
  const iso = (v: unknown): string => new Date(v as string).toISOString();
  return {
    id: r.id as string, principal: r.principal as string, url: r.url as string,
    ...(r.job_id ? { jobId: r.job_id as string } : {}),
    ...(r.render_id ? { renderId: r.render_id as string } : {}),
    ...(r.render_batch_id ? { renderBatchId: r.render_batch_id as string } : {}),
    state: r.state as AutomationCallbackRecord['state'], attempt: Number(r.attempt ?? 0), nextAttemptAt: iso(r.next_attempt_at),
    ...(r.lease_owner ? { leaseOwner: r.lease_owner as string } : {}), ...(r.lease_until ? { leaseUntil: iso(r.lease_until) } : {}),
    leaseToken: Number(r.lease_token ?? 0),
    ...(r.last_outcome ? { lastOutcome: r.last_outcome as AutomationCallbackRecord['lastOutcome'] } : {}),
    ...(r.last_status !== null && r.last_status !== undefined ? { lastStatus: Number(r.last_status) } : {}),
    ...(r.last_error ? { lastError: r.last_error as string } : {}),
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), ...(r.settled_at ? { settledAt: iso(r.settled_at) } : {}),
  };
}

function edgePurgeFromRow(r: Record<string, unknown>): EdgePurgeRecord {
  const iso = (v: unknown): string => new Date(v as string).toISOString();
  return {
    id: r.id as string, providerId: r.provider_id as string, kind: r.kind as EdgePurgeRecord['kind'],
    items: Array.isArray(r.items) ? (r.items as string[]) : [], reason: r.reason as string,
    state: r.state as EdgePurgeRecord['state'], attempt: Number(r.attempt ?? 0), nextAttemptAt: iso(r.next_attempt_at),
    ...(r.lease_owner ? { leaseOwner: r.lease_owner as string } : {}), ...(r.lease_until ? { leaseUntil: iso(r.lease_until) } : {}),
    leaseToken: Number(r.lease_token ?? 0),
    ...(r.last_error ? { lastError: r.last_error as string } : {}),
    ...(r.receipt ? { receipt: r.receipt as Record<string, unknown> } : {}),
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), ...(r.settled_at ? { settledAt: iso(r.settled_at) } : {}),
  };
}

/** Appended to a statement whose `saved` CTE returns the written job row: a job
 *  that settled with a callback URL gets its outbox entry in the same statement. */
const appendAutomationCallback = (idParam: string): string => `, outbox as (
  insert into automation_callbacks (id, job_id, principal, url, state, next_attempt_at, created_at, updated_at)
  select ${idParam}, id, principal, callback_url, 'pending', now(), now(), now() from saved
  where callback_url is not null and state in ('done','failed')
  on conflict (job_id) do nothing)`;

function deliveryResultFromRow(r: Record<string, unknown>): DeliveryResultRecord {
  return {
    deliveryId: r.delivery_id as string,
    counts: r.counts as DeliveryResultRecord['counts'],
    ...(r.checked_at ? { checkedAt: new Date(r.checked_at as string).toISOString() } : {}),
    nextCheckAt: new Date(r.next_check_at as string).toISOString(),
    failures: r.failures as number,
  };
}

function deliveryFromRow(r: Record<string, unknown>): DeliveryRecord {
  return {
    id: r.id as string,
    principal: r.principal as string,
    destinationId: r.destination_id as string,
    destinationVersion: r.destination_version as string,
    name: r.name as string,
    format: r.format as string,
    contentType: r.content_type as string,
    size: Number(r.size),
    sha256: r.sha256 as string,
    requestHash: r.request_hash as string,
    sourceRef: r.source_ref as string,
    ...(r.project_source ? { projectSource: r.project_source as DeliveryRecord['projectSource'] } : {}),
    ...(r.provider_progress ? { providerProgress: r.provider_progress as DeliveryRecord['providerProgress'] } : {}),
    ...(r.source_job_id ? { sourceJobId: r.source_job_id as string } : {}),
    ...(r.source_render_id ? { sourceRenderId: r.source_render_id as string } : {}),
    state: r.state as DeliveryRecord['state'],
    attempt: Number(r.attempt ?? 0),
    ...(r.approval_id ? { approvalId: r.approval_id as string } : {}),
    ...(r.idempotency_key ? { idempotencyKey: r.idempotency_key as string } : {}),
    ...(r.remote_id ? { remoteId: r.remote_id as string } : {}),
    ...(r.url ? { url: r.url as string } : {}),
    ...(r.delivered_sha256 ? { deliveredSha256: r.delivered_sha256 as string } : {}),
    ...(r.transformation ? { transformation: r.transformation as DeliveryRecord['transformation'] } : {}),
    ...(r.error ? { error: r.error as string } : {}),
    createdAt: new Date(r.created_at as string).toISOString(),
    updatedAt: new Date(r.updated_at as string).toISOString(),
    ...(r.delivered_at ? { deliveredAt: new Date(r.delivered_at as string).toISOString() } : {}),
    ...(r.deliver_not_before ? { deliverNotBefore: new Date(r.deliver_not_before as string).toISOString() } : {}),
    ...(r.source_removed_at ? { sourceRemovedAt: new Date(r.source_removed_at as string).toISOString() } : {}),
    ...(r.packet_blob_key ? { packetBlobKey: r.packet_blob_key as string } : {}),
    ...(r.packet_sha256 ? { packetSha256: r.packet_sha256 as string } : {}),
    ...(r.campaign_id ? { campaignId: r.campaign_id as string } : {}),
    ...(r.edition_id ? { editionId: r.edition_id as string } : {}),
  };
}

/** One device_codes row → record (plans/35 wave 5). */
function deviceCodeFromRow(r: Record<string, unknown>): DeviceCodeRecord {
  return {
    deviceCode: r.device_code as string,
    userCode: r.user_code as string,
    ...(r.client_tag ? { clientTag: r.client_tag as string } : {}),
    status: r.status as DeviceCodeRecord['status'],
    ...(r.user_payload ? { userPayload: r.user_payload as Record<string, unknown> } : {}),
    createdAt: new Date(r.created_at as string).toISOString(),
    expiresAt: new Date(r.expires_at as string).toISOString(),
  };
}

/** One fleet_installs row → record (plans/34 wave 3). */
function installRow(r: Record<string, unknown>): InstallRow {
  return {
    installId: r.install_id as string,
    info: r.info as InstallRow['info'],
    ...(r.name ? { name: r.name as string } : {}),
    ...(r.user_id_last_seen ? { userIdLastSeen: r.user_id_last_seen as string } : {}),
    firstSeenAt: new Date(r.first_seen_at as string).toISOString(),
    lastSeenAt: new Date(r.last_seen_at as string).toISOString(),
  };
}

/** One scim_tokens row → record. `token_hash` never leaves the DB in cleartext;
 *  the opaque secret it hashes was returned once at mint and is unrecoverable. */
function scimTokenFromRow(r: Record<string, unknown>): ScimTokenRecord {
  return {
    id: r.id as string,
    ...(r.expires_at ? { expiresAt: new Date(r.expires_at as string).toISOString() } : {}),
    idp: r.idp as string,
    tokenHash: r.token_hash as string,
    createdBy: r.created_by as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    ...(r.last_used_at ? { lastUsedAt: new Date(r.last_used_at as string).toISOString() } : {}),
    ...(r.revoked_at ? { revokedAt: new Date(r.revoked_at as string).toISOString() } : {}),
  };
}

// Minimal structural type for pg.Pool - keeps `pg` out of the type graph
// so typecheck works without the dep resolved.
interface PgPool {
  /** `rowCount` is how a conditional UPDATE reports whether it matched - the CAS
   *  in `casSession` has no other way to tell "wrote" from "the row moved". */
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  connect(): Promise<PgClient>;
  end(): Promise<void>;
}
interface PgClient {
  /** `rowCount` is how a conditional UPDATE reports whether it matched - the CAS
   *  in `casSession` has no other way to tell "wrote" from "the row moved". */
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  release(destroy?: boolean): void;
}

const AUDIT_LOCK_KEY = 0x1011_0001;
/** Every write and withdrawal of share anyway choices (plans/82 M4) takes this lock. */
const RIGHTS_CHOICES_LOCK_KEY = 0x1011_0082;
/** Serializes project-file reservations (plans/74); distinct from the audit
 *  key above, the test suites' 0x1011_0003, and migrate.ts's 0x1011_0004 (and
 *  its former 0x1011_0002), so a reservation never waits on a migration. */
const PROJECT_FILES_LOCK_KEY = 0x1011_0005;
/** The first half of the two-key lock that issues one password link per
 *  address at a time (plans/74); the second half is the address's hashtext.
 *  Two-key locks live apart from the one-key locks above, and the value is
 *  distinct from them anyway. */
const PASSWORD_LINK_LOCK_KEY = 0x1011_0006;
/** Serializes session version writes and deletes (plan 76 M4, migration 0053), so
 *  the per-document rules and the instance-wide space cap see every committed
 *  version. Writes are rare (at most one automatic version per document per two
 *  minutes), so one lock for the instance costs nothing that matters. */
const SESSION_VERSIONS_LOCK_KEY = 0x1011_0007;
/** The first half of the two-key lock that charges one token's renders at a
 *  time (plans/82 M7); the second half is the token id's hashtext. */
const TOKEN_USAGE_LOCK_KEY = 0x1011_0011;
/** The first half of the two-key lock on one instance asset's mark statements,
 *  withdrawals and head changes (programmes/owner-mark.ts); the second half is the
 *  asset id's hashtext. */
const ASSET_MARK_LOCK_KEY = 0x1011_0012;

// Appends a `column = $n` clause + its bound value - shared by the two
// filtered list queries below so the param-numbering logic lives in one place.
const addClause = (clauses: string[], values: unknown[], column: string, value: unknown): void => {
  values.push(value);
  clauses.push(`${column} = $${values.length}`);
};

/** One collab batch's receipts in one statement, at `revision`, inside the caller's
 *  transaction. A batch carries up to 200 ops (`MAX_OPS_PER_MESSAGE` in
 *  collab/rooms.ts), one receipt each, so a statement per receipt was up to 200
 *  round trips with the session row locked. The primary key
 *  still refuses a receipt written twice, and that error rolls the batch back as
 *  before. `unnest` keeps the arrays' order, and the statement text stays the same
 *  whatever the batch size. */
async function insertCollabReceipts(client: PgClient, sessionId: string, principal: string,
  receipts: readonly { id: string; digest: string; accepted: boolean }[], revision: number): Promise<void> {
  if (!receipts.length) return;
  await client.query(`insert into collab_receipts(session_id,principal,id,digest,accepted,revision)
    select $1::text, $2::text, r.id, r.digest, r.accepted, $6::bigint
    from unnest($3::text[], $4::text[], $5::boolean[]) as r(id, digest, accepted)`,
  [sessionId, principal, receipts.map(r => r.id), receipts.map(r => r.digest), receipts.map(r => r.accepted), revision]);
}

export async function createPostgresStore(databaseUrl: string, opts: { poolMax?: number } = {}): Promise<Store & { close(): Promise<void> }> {
  let roleGroups: RoleGroups = {};
  let auditMacKey: string | undefined;
  const { default: pg } = await import('pg');
  const connections: PgPool = guardPool(new pg.Pool(pgPoolOptions(databaseUrl, opts.poolMax !== undefined ? { max: opts.poolMax } : {})), 'store') as unknown as PgPool;
  // Use the same connection for the ordinary store reads in a containment
  // review under lock, even when this deployment uses a single connection.
  const review = new AsyncLocalStorage<PgClient>();
  const pool: PgPool = {
    query: (text, values) => (review.getStore() ?? connections).query(text, values),
    connect: () => connections.connect(), end: () => connections.end(),
  };
  // Asset locks (withAssetLock) hold their own connections: a holder's work runs on
  // `pool`, so waiters queued here can never take every connection that work needs.
  const assetLockPool: PgPool = guardPool(new pg.Pool(pgPoolOptions(databaseUrl, { max: 4 })), 'asset lock') as unknown as PgPool;
  // A claim stays open during scanning and admission. Its transaction must not
  // consume the record connections the admission needs in order to finish.
  const submissionPool: PgPool = guardPool(new pg.Pool(pgPoolOptions(databaseUrl)), 'catalog submission') as unknown as PgPool;

  const appendAuditInTransaction = async (client: PgClient, body: AuditEventBody): Promise<AuditEvent> => {
    await client.query('select pg_advisory_xact_lock($1)', [AUDIT_LOCK_KEY]);
    const { rows } = await client.query('select * from audit_log order by seq desc limit 1');
    const tailRow = rows[0];
    const tail: AuditEvent | null = tailRow
      ? {
          seq: Number(tailRow.seq),
          at: new Date(tailRow.at as string).toISOString(),
          actor: tailRow.actor as string,
          action: tailRow.action as string,
          subject: tailRow.subject as string,
          ...(tailRow.payload ? { payload: tailRow.payload as Record<string, unknown> } : {}),
          prevHash: tailRow.prev_hash as string,
          hash: tailRow.hash as string,
          ...(tailRow.mac ? { mac: tailRow.mac as string } : {}),
        }
      : null;
    const evt = nextEvent(tail, body, auditMacKey);
    await client.query(
      `insert into audit_log (seq, at, actor, action, subject, payload, prev_hash, hash, mac)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
      [evt.seq, evt.at, evt.actor, evt.action, evt.subject,
       evt.payload ? JSON.stringify(evt.payload) : null, evt.prevHash, evt.hash, evt.mac ?? null],
    );
    return evt;
  };

  const userFromRow = (r: Record<string, unknown>): UserRecord => {
    const groups = (r.groups as string[]) ?? [];
    return {
      id: r.id as string,
      ...(r.scim_idp ? { scimIdp: r.scim_idp as string } : {}),
      sub: r.sub as string,
      email: r.email as string,
      ...(r.firstname ? { firstname: r.firstname as string } : {}),
      ...(r.lastname ? { lastname: r.lastname as string } : {}),
      ...(r.title ? { title: r.title as string } : {}),
      // Backfill: a row predating the split mirrors idpGroups from groups.
      idpGroups: (r.idp_groups as string[]) ?? groups,
      localGroups: (r.local_groups as string[]) ?? [],
      groups,
      role: roleFromGroups(groups, roleGroups),
      ...(r.telemetry_consent !== null && r.telemetry_consent !== undefined ? { telemetryConsent: r.telemetry_consent as boolean } : {}),
      ...(r.disabled_at ? { disabledAt: new Date(r.disabled_at as string).toISOString() } : {}),
      // A row predating the epoch column reads as 0 - matches the migration default.
      sessionEpoch: Number(r.session_epoch ?? 0),
      createdAt: new Date(r.created_at as string).toISOString(),
      lastSeenAt: new Date(r.last_seen_at as string).toISOString(),
      ...(Array.isArray(r.share_groups) && r.share_groups.length ? { shareGroups: r.share_groups as string[] } : {}),
    };
  };

  /** One attempt at the comment notice upsert (`upsertCommentNotice`). */
  const upsertCommentNoticeOnce = async (n: CommentNoticeWrite): Promise<'created' | 'updated'> => {
    const { rows } = await pool.query(`insert into comment_notices
        (id, user_id, thread_id, session_id, project_id, kind, actor_id, message_id, count, created_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)
      on conflict (user_id, thread_id) do update set
        kind = case when excluded.kind = 'mention' or comment_notices.kind = 'mention' then 'mention' else excluded.kind end,
        count = case when comment_notices.message_id = excluded.message_id then comment_notices.count
                     else least(comment_notices.count + 1, $10) end,
        actor_id = case when comment_notices.message_id = excluded.message_id then comment_notices.actor_id else excluded.actor_id end,
        created_at = case when comment_notices.message_id = excluded.message_id then comment_notices.created_at
                          else greatest(comment_notices.created_at, excluded.created_at) end,
        message_id = excluded.message_id
      returning (xmax = 0) as inserted`,
    [commentNoticeId(n.userId, n.threadId), n.userId, n.threadId, n.sessionId, n.projectId, n.mentioned ? 'mention' : n.kind,
      n.actorId, n.messageId, new Date(n.at).toISOString(), COMMENT_NOTICE_COUNT_MAX]);
    return rows[0]?.inserted ? 'created' : 'updated';
  };

  const getLinkById = async (id: string): Promise<LinkRecord | null> => {
    const { rows } = await pool.query('select * from links where id = $1', [id]);
    return rows[0] ? linkFromRow(rows[0]) : null;
  };
  const linkFromRow = (r: Record<string, unknown>): LinkRecord => {
    return {
      id: r.id as string,
      kind: r.kind as LinkRecord['kind'],
      target: r.target as LinkRecord['target'],
      exp: Number(r.exp),
      createdBy: r.created_by as string,
      createdAt: new Date(r.created_at as string).toISOString(),
      ...(r.pw_hash ? { pwHash: r.pw_hash as string } : {}),
      ...(r.project_id ? { projectId: r.project_id as string } : {}),
      ...(r.revoked_at ? { revokedAt: new Date(r.revoked_at as string).toISOString() } : {}),
    };
  };

  const lifecycleFromRow = (r: Record<string, unknown>): LifecycleRow => ({
    assetId: r.asset_id as string,
    ...(r.valid_from ? { validFrom: new Date(r.valid_from as string).toISOString() } : {}),
    ...(r.valid_until ? { validUntil: new Date(r.valid_until as string).toISOString() } : {}),
    ...(r.revoked_at ? { revokedAt: new Date(r.revoked_at as string).toISOString() } : {}),
    onExpiry: r.on_expiry as OnExpiry,
    ...(r.hold ? { hold: r.hold as LifecycleRow['hold'] } : {}),
  });

  const credentialFromRow = (r: Record<string, unknown>): CredentialRow => ({
    assetId: r.asset_id as string,
    status: r.status as CredentialRow['status'],
    ...(r.container ? { container: r.container as string } : {}),
    sniffedAt: new Date(r.sniffed_at as string).toISOString(),
    ...(r.source_updated_at ? { sourceUpdatedAt: new Date(r.source_updated_at as string).toISOString() } : {}),
  });

  // `bytes` is a bigint column, which pg hands back as a string to keep large
  // values exact; Number() is right here because a byte counter never leaves
  // the safe-integer range without an estate no BlobStore driver could hold.
  const submitQuotaFromRow = (r: Record<string, unknown>): SubmitQuotaRow => ({
    scope: r.scope as string,
    bytes: Number(r.bytes),
    count: Number(r.count),
    updatedAt: new Date(r.updated_at as string).toISOString(),
  });

  const injectableFromRow = (r: Record<string, unknown>): InjectableRecord => ({
    id: r.id as string,
    kind: r.kind as InjectableRecord['kind'],
    title: r.title as string,
    payload: r.payload as Record<string, unknown>,
    groups: r.groups as string[],
    state: r.state as InjectableRecord['state'],
    version: Number(r.version),
    createdBy: r.created_by as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    updatedAt: new Date(r.updated_at as string).toISOString(),
    ...(r.revoked_at ? { revokedAt: new Date(r.revoked_at as string).toISOString() } : {}),
  });

  const providerMetadataColumns = `id, kind, label, managed_by, enabled, options, mapping, exposure, sync,
    credential_ciphertext, credential_fingerprint, credential_updated_at, credential_expires_at,
    created_by, created_at, updated_at, last_sync_at, last_error, asset_count`;
  const providerFromRow = (r: Record<string, unknown>): ProviderRecord => ({
    id: r.id as string,
    kind: r.kind as ProviderKind,
    label: r.label as string,
    managedBy: r.managed_by as 'db' | 'config',
    enabled: r.enabled as boolean,
    options: (r.options as Record<string, unknown>) ?? {},
    mapping: (r.mapping as ProviderRecord['mapping']) ?? {},
    exposure: (r.exposure as ProviderRecord['exposure']) ?? {},
    sync: (r.sync as ProviderRecord['sync']) ?? {},
    ...(r.credential_ciphertext ? { credentialCiphertext: r.credential_ciphertext as Uint8Array } : {}),
    ...(r.credential_fingerprint ? { credentialFingerprint: r.credential_fingerprint as string } : {}),
    ...(r.credential_updated_at ? { credentialUpdatedAt: new Date(r.credential_updated_at as string).toISOString() } : {}),
    ...(r.credential_expires_at ? { credentialExpiresAt: new Date(r.credential_expires_at as string).toISOString() } : {}),
    ...(r.created_by ? { createdBy: r.created_by as string } : {}),
    createdAt: new Date(r.created_at as string).toISOString(),
    updatedAt: new Date(r.updated_at as string).toISOString(),
    state: {
      ...(r.last_sync_at ? { lastSyncAt: new Date(r.last_sync_at as string).toISOString() } : {}),
      ...(r.last_error ? { lastError: r.last_error as string } : {}),
      assetCount: Number(r.asset_count ?? 0),
      ...(r.index_json ? { fragment: r.index_json as ProviderFragment } : {}),
    },
  });

  // visibility rides as jsonb: the string "private" or a { groups: [...] } object.
  const projectFileFromRow = (r: Record<string, unknown>): ProjectFileRecord => ({
    id: r.id as string, projectId: r.project_id as string, name: r.name as string,
    size: Number(r.size), checksum: r.checksum as string, contentType: r.content_type as string,
    parts: r.parts as ProjectFileRecord['parts'], asset: r.asset as Record<string, unknown>,
    createdBy: r.created_by as string, createdAt: new Date(r.created_at as string).toISOString(),
    expiresAt: new Date(r.expires_at as string).toISOString(), ready: r.ready === true,
  });
  const projectFromRow = (r: Record<string, unknown>): ProjectRecord => ({
    id: r.id as string,
    name: r.name as string,
    visibility: r.visibility === 'private' ? 'private' : (r.visibility as { groups: string[] }),
    ownerId: r.owner_id as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    ...(r.archived_at ? { archivedAt: new Date(r.archived_at as string).toISOString() } : {}),
    ...(r.updated_at ? { updatedAt: new Date(r.updated_at as string).toISOString() } : {}),
    ...(r.updated_by ? { updatedBy: r.updated_by as string } : {}),
    ...(r.sharing ? { sharing: r.sharing as ProjectRecord['sharing'] } : {}),
  });

  const identityFromRow = (r: Record<string, unknown>): UserIdentityRecord => ({
    identitySub: r.identity_sub as string,
    userId: r.user_id as string,
    idp: r.idp as string,
    ...(r.email ? { email: r.email as string } : {}),
    emailVerified: r.email_verified === true,
    groups: Array.isArray(r.groups) ? (r.groups as string[]) : [],
    linkedAt: new Date(r.linked_at as string).toISOString(),
    ...(r.last_login_at ? { lastLoginAt: new Date(r.last_login_at as string).toISOString() } : {}),
  });

  // Email and password sign-in (migration 0042).
  const passwordCredentialFromRow = (r: Record<string, unknown>): PasswordCredentialRecord => ({
    id: r.id as string,
    email: r.email as string,
    hash: r.hash as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    updatedAt: new Date(r.updated_at as string).toISOString(),
    failedCount: Number(r.failed_count ?? 0),
    ...(r.locked_until ? { lockedUntil: new Date(r.locked_until as string).toISOString() } : {}),
    ownerIssued: r.owner_issued === true,
  });
  const passwordLinkFromRow = (r: Record<string, unknown>): PasswordLinkRecord => ({
    tokenHash: r.token_hash as string,
    email: r.email as string,
    purpose: r.purpose as PasswordLinkRecord['purpose'],
    ...(r.created_by ? { createdBy: r.created_by as string } : {}),
    createdAt: new Date(r.created_at as string).toISOString(),
    expiresAt: new Date(r.expires_at as string).toISOString(),
    ...(r.used_at ? { usedAt: new Date(r.used_at as string).toISOString() } : {}),
  });

  /** Share groups with managers whose accounts are gone filtered out, so an
   *  erased manager never reads back (the owner column clears on its own). */
  const SHARE_GROUP_SELECT = `select g.*, coalesce((select jsonb_agg(m) from jsonb_array_elements_text(g.managers) m
    where exists (select 1 from users u where u.id = m)), '[]'::jsonb) as live_managers from share_groups g`;
  const shareGroupFromRow = (r: Record<string, unknown>): ShareGroupRecord => ({
    id: r.id as string,
    name: r.name as string,
    ...(r.description ? { description: r.description as string } : {}),
    ownerId: (r.owner_id as string | null) ?? null,
    managers: (r.live_managers as string[]) ?? [],
    createdBy: r.created_by as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    ...(r.updated_at ? { updatedAt: new Date(r.updated_at as string).toISOString() } : {}),
  });

  const projectUserStateFromRow = (r: Record<string, unknown>): ProjectUserStateRecord => ({
    userId: r.user_id as string,
    projectId: r.project_id as string,
    ...(r.listed ? { listed: r.listed as 'pinned' | 'hidden' } : {}),
    ...(r.last_opened_at ? { lastOpenedAt: new Date(r.last_opened_at as string).toISOString() } : {}),
  });

  const projectMemberFromRow = (r: Record<string, unknown>): ProjectMemberRecord => ({
    projectId: r.project_id as string,
    userId: r.user_id as string,
    role: r.role as ProjectMemberRecord['role'],
    addedBy: r.added_by as string,
    addedAt: new Date(r.added_at as string).toISOString(),
    ...(r.expires_at ? { expiresAt: new Date(r.expires_at as string).toISOString() } : {}),
  });

  const { putVersionInTransaction, ...versionMethods } = createPostgresVersions(pool);

  async function acceptFieldReply(client: PgClient, sessionId: string, commit: import('./types.ts').FieldReplyCommit, at: string) {
    const applied = await client.query("update design_field_replies set state = 'applied', decided_at = $3, payload = jsonb_set(payload, '{changes}', '{}'::jsonb) where session_id = $1 and id = $2 and state = 'pending'", [sessionId, commit.id, at]);
    if (applied.rowCount !== 1) return false;
    if (commit.files.length) {
      const ready = await client.query('update project_files set ready = true where project_id = (select project_id from sessions where id = $1) and id = any($2::text[]) and (ready or expires_at > now())', [sessionId, commit.files]);
      if (ready.rowCount !== commit.files.length) return false;
    }
    await appendAuditInTransaction(client, commit.audit);
    return true;
  }
  function fieldReplyFromRow(r: Record<string, unknown>): DesignFieldReply {
    return { id: String(r.id), sessionId: String(r.session_id), linkId: String(r.link_id),
      state: r.state as DesignFieldReply['state'], payload: r.payload as DesignFieldReply['payload'],
      createdAt: new Date(r.created_at as string).toISOString(),
      ...(r.decided_at ? { decidedAt: new Date(r.decided_at as string).toISOString() } : {}) };
  }
  const sessionFromRow = (r: Record<string, unknown>): SessionRecord => ({
    id: r.id as string,
    projectId: r.project_id as string,
    toolId: r.tool_id as string,
    toolVersion: r.tool_version as string,
    inputs: (r.inputs as Record<string, unknown>) ?? {},
    meta: (r.meta as Record<string, unknown>) ?? {},
    createdBy: r.created_by as string,
    updatedBy: r.updated_by as string,
    rev: Number(r.rev),
    updatedAt: new Date(r.updated_at as string).toISOString(),
    ...(r.deleted_at ? { deletedAt: new Date(r.deleted_at as string).toISOString() } : {}),
  });

  return {
    configureRoleGroups(mapping) { roleGroups = structuredClone(mapping); },
    async catalogDeliverySequence(fingerprint, publication) {
      if (!/^[0-9a-f]{64}$/.test(fingerprint) || !/^[0-9a-f]{64}$/.test(publication.digest)
        || !Number.isSafeInteger(publication.generation) || publication.generation < 0) throw new Error('invalid catalog publication');
      const { rows } = await pool.query(`insert into catalog_delivery_sequence(singleton,fingerprint,seq,publication_generation,publication_digest) values(true,$1,1,$2,$3)
        on conflict(singleton) do update set fingerprint=excluded.fingerprint,
        seq=case when catalog_delivery_sequence.fingerprint=excluded.fingerprint and catalog_delivery_sequence.publication_generation=excluded.publication_generation
          then catalog_delivery_sequence.seq else catalog_delivery_sequence.seq+1 end,
        publication_generation=excluded.publication_generation, publication_digest=excluded.publication_digest
        where excluded.publication_generation > catalog_delivery_sequence.publication_generation
          or (excluded.publication_generation = catalog_delivery_sequence.publication_generation and excluded.publication_digest = catalog_delivery_sequence.publication_digest)
        returning seq`, [fingerprint, publication.generation, publication.digest]);
      if (!rows.length) {
        const current = await pool.query('select publication_generation, publication_digest from catalog_delivery_sequence where singleton = true');
        if (current.rows.length) {
          throw publicationRejectedError(
            { generation: Number(current.rows[0]!.publication_generation), digest: String(current.rows[0]!.publication_digest) },
            publication,
          );
        }
        throw Object.assign(new Error('Catalog source publication is older or conflicts with the accepted release'), { status: 503, code: 'PUBLICATION_REJECTED' });
      }
      const seq = Number(rows[0]?.seq);
      if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error('catalog sequence unavailable');
      return seq;
    },
    async acceptCatalogDeliveryPublication(publication, opts) {
      if (!/^[0-9a-f]{64}$/.test(publication.digest)
        || !Number.isSafeInteger(publication.generation) || publication.generation < 0) throw new Error('invalid catalog publication');
      const acceptFingerprint = sha256Hex(canonicalJson({ accept: true, generation: publication.generation, digest: publication.digest }));
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock(3000067)');
        const current = await client.query('select seq, publication_generation, publication_digest from catalog_delivery_sequence where singleton = true for update');
        const previous = current.rows.length
          ? { seq: Number(current.rows[0]!.seq), generation: Number(current.rows[0]!.publication_generation), digest: String(current.rows[0]!.publication_digest) }
          : null;
        if (!opts?.reset && previous && (publication.generation < previous.generation
          || (publication.generation === previous.generation && publication.digest !== previous.digest))) {
          throw publicationRejectedError(previous, publication);
        }
        const floor = await client.query('select max_seq from catalog_delivery_floor where singleton = true for update');
        const floorSeq = floor.rows.length ? Number(floor.rows[0]!.max_seq) : 0;
        const baseSeq = Math.max(previous?.seq ?? 0, floorSeq);
        if (baseSeq >= Number.MAX_SAFE_INTEGER) throw new Error('catalog sequence exhausted');
        let nextSeq = baseSeq + 1;
        if (!Number.isSafeInteger(nextSeq) || nextSeq <= 0) throw new Error('catalog sequence exhausted');
        if (!opts?.dryRun) {
          const applied = previous
            ? await client.query(
                'update catalog_delivery_sequence set fingerprint = $1, seq = $2, publication_generation = $3, publication_digest = $4 where singleton = true returning seq',
                [acceptFingerprint, nextSeq, publication.generation, publication.digest],
              )
            : await client.query(
                'insert into catalog_delivery_sequence(singleton, fingerprint, seq, publication_generation, publication_digest) values(true, $1, $2, $3, $4) returning seq',
                [acceptFingerprint, nextSeq, publication.generation, publication.digest],
              );
          nextSeq = Number(applied.rows[0]!.seq);
          if (opts?.reset && previous && previous.digest !== publication.digest) {
            await client.query('delete from catalog_delivery_snapshots');
          }
        }
        await client.query('commit');
        return { seq: nextSeq, previous };
      } catch (error) {
        await client.query('rollback');
        throw error;
      } finally {
        client.release();
      }
    },
    async putCatalogDeliverySnapshot(snapshot, now, maxBytes) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        // Serialize the budget across replicas; never evict promised snapshots.
        await client.query('select pg_advisory_xact_lock(3000066)');
        await client.query('delete from catalog_delivery_snapshots where until_ms <= $1', [now]);
        const existing = await client.query('select 1 from catalog_delivery_snapshots where scope=$1 and kind=$2 and hash=$3', [snapshot.scope, snapshot.kind, snapshot.hash]);
        if (existing.rowCount) { await client.query('commit'); return true; }
        const size = await client.query('select coalesce(sum(octet_length(bytes)), 0) as size from catalog_delivery_snapshots');
        if (Number(size.rows[0]!.size) + snapshot.bytes.length > maxBytes) { await client.query('rollback'); return false; }
        await client.query('insert into catalog_delivery_snapshots(scope, kind, hash, bytes, until_ms, tool_ids, asset_ids) values($1,$2,$3,$4,$5,$6,$7)',
          [snapshot.scope, snapshot.kind, snapshot.hash, snapshot.bytes, snapshot.until, JSON.stringify(snapshot.toolIds), JSON.stringify(snapshot.assetIds)]);
        await client.query('commit'); return true;
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async getCatalogDeliverySnapshot(scope, kind, hash16, now) {
      const { rows } = await pool.query('select * from catalog_delivery_snapshots where scope=$1 and kind=$2 and left(hash,16)=$3 and until_ms>$4 limit 2', [scope, kind, hash16, now]);
      if (rows.length !== 1) return null;
      const row = rows[0]!;
      return { scope, kind, hash: row.hash as string, bytes: row.bytes as Buffer, until: Number(row.until_ms), toolIds: row.tool_ids as string[], assetIds: row.asset_ids as string[] };
    },
    ...createPostgresRenderStore(pool),
    ...createPostgresRenderApiStore(pool),
    ...createPostgresBrandPageStore(pool),
    ...createPostgresBrandEditStore(pool),
    ...createPostgresUploadStore(pool),
    ...createPostgresCampaignAndTriggerStore(pool),
    ...createPostgresSocialStore(pool),
    ...createPostgresOidcLogout(pool),
    ...createPostgresMemberSessions(pool),
    ...createPostgresEventSubscriptions(pool),
    ...createPostgresPasskeys(pool),
    ...createPostgresSubjects(pool, () => roleGroups),
    storageKind: 'postgres',
    brandPersistence: 'durable',
    async getBrandState() {
      const { rows } = await pool.query('select revision, state from brand_state where singleton = true');
      if (!rows[0]) throw new Error('Brand state is missing; run database migrations');
      return { ...(rows[0].state as Omit<import('../brand/state.ts').BrandState, 'revision'>), revision: Number(rows[0].revision) };
    },
    async casBrandState(expected, next, body) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows } = await client.query(
          'update brand_state set revision = revision + 1, state = $2::jsonb where singleton = true and revision = $1 returning revision',
          [expected, JSON.stringify(next)],
        );
        if (!rows[0]) { await client.query('rollback'); return null; }
        await appendAuditInTransaction(client, body);
        await client.query('commit');
        return { ...structuredClone(next), revision: Number(rows[0].revision) };
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async upsertUserBySub(user) {
      // Incoming groups are IdP-authoritative; preserve any stored localGroups
      // and derive the effective union + role in JS (mirrors the memory driver).
      const idpGroups = [...new Set(user.groups.filter(Boolean))];
      const { rows: existing } = await pool.query('select local_groups from users where sub = $1', [user.sub]);
      const local = (existing[0]?.local_groups as string[]) ?? [];
      const groups = effectiveGroups(idpGroups, local);
      const role = roleFromGroups(groups, roleGroups);
      const { rows } = await pool.query(
        `insert into users (id, sub, email, firstname, lastname, title, idp_groups, local_groups, groups, role)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10)
         on conflict (sub) do update set
           email = excluded.email, firstname = excluded.firstname, lastname = excluded.lastname,
           title = excluded.title, idp_groups = excluded.idp_groups, groups = excluded.groups,
           role = excluded.role, last_seen_at = now()
         returning *`,
        [randomId(8), user.sub, user.email, user.firstname ?? null, user.lastname ?? null,
         user.title ?? null, JSON.stringify(idpGroups), JSON.stringify(local), JSON.stringify(groups), role],
      );
      return userFromRow(rows[0] as Record<string, unknown>);
    },
    async getUserBySub(sub) {
      const { rows } = await pool.query('select * from users where sub = $1', [sub]);
      return rows[0] ? userFromRow(rows[0]) : null;
    },
    async getUser(id) {
      const { rows } = await pool.query('select * from users where id = $1', [id]);
      return rows[0] ? userFromRow(rows[0]) : null;
    },
    async findUsersByEmail(email) {
      const e = email.trim().toLowerCase();
      if (!e) return [];
      const { rows } = await pool.query('select * from users where lower(trim(email)) = $1 order by created_at', [e]);
      return rows.map(userFromRow);
    },
    async setTelemetryConsent(userId, consent) {
      await pool.query('update users set telemetry_consent = $2 where id = $1', [userId, consent]);
    },
    async listUsers() {
      const { rows } = await pool.query('select * from users order by last_seen_at desc');
      return rows.map(userFromRow);
    },
    async listUsersPage(opts: ListUsersPageOpts) {
      const clauses: string[] = [];
      const values: unknown[] = [];
      const bind = (v: unknown): string => { values.push(v); return `$${values.length}`; };
      const roleExpr = 'case ' + PERSON_ROLES.map(role => {
        const names = roleGroups[role] ?? (GROUP_NAMED_ROLES.includes(role) ? [role] : []);
        return `when jsonb_exists_any(groups, ${bind(names)}::text[]) then '${role}'`;
      }).join(' ') + " else 'member' end";
      const source = `(select *, ${roleExpr} as effective_role from users) mapped_users`;
      // name = first + last + email, concatenated once for both filter and sort.
      const nameExpr = `lower(coalesce(firstname, '') || ' ' || coalesce(lastname, '') || ' ' || email)`;
      if (opts.q?.trim()) clauses.push(`${nameExpr} like ${bind('%' + opts.q.trim().toLowerCase() + '%')}`);
      // Jump-to-letter - matched against the trimmed name key (a user without a
      // firstname would otherwise lead with the concatenation's space).
      if (opts.prefix === '#') clauses.push(`ltrim(${nameExpr}) !~ '^[a-z]'`);
      else if (opts.prefix) clauses.push(`ltrim(${nameExpr}) like ${bind(opts.prefix + '%')}`);
      if (opts.role) clauses.push(`effective_role = ${bind(opts.role)}`);
      if (opts.group) clauses.push(`jsonb_exists(groups, ${bind(opts.group)})`);
      if (opts.status === 'active') clauses.push('disabled_at is null');
      else if (opts.status === 'disabled') clauses.push('disabled_at is not null');
      const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
      const sortExpr = opts.sort === 'email' ? 'lower(email)'
        : opts.sort === 'role' ? 'effective_role'
        : opts.sort === 'lastSeen' ? 'last_seen_at'
        : nameExpr;
      const dir = opts.dir === 'desc' ? 'desc' : 'asc';
      const { rows: countRows } = await pool.query(`select count(*)::int as n from ${source} ${where}`, values);
      const total = Number(countRows[0]?.n ?? 0);
      const limit = bind(opts.limit);
      const offset = bind(opts.offset);
      const { rows } = await pool.query(
        `select * from ${source} ${where} order by ${sortExpr} ${dir}, id asc limit ${limit} offset ${offset}`,
        values,
      );
      return { rows: rows.map(userFromRow), total };
    },
    async setUserScimIdp(userId, idp) {
      const { rows } = await pool.query('update users set scim_idp = $2 where id = $1 returning *', [userId, idp]);
      return rows[0] ? userFromRow(rows[0]) : null;
    },
    async setLocalGroups(userId, localGroups) {
      const { rows: existing } = await pool.query('select idp_groups from users where id = $1', [userId]);
      if (!existing[0]) return null;
      const idpGroups = (existing[0].idp_groups as string[]) ?? [];
      // Joining a partner programme also adds the partner marker, which
      // leaving it never removes (programmes/types.ts withPartnerMarker).
      const local = withPartnerMarker([...new Set(localGroups.filter(Boolean))]);
      const groups = effectiveGroups(idpGroups, local);
      const { rows } = await pool.query(
        'update users set local_groups = $2::jsonb, groups = $3::jsonb, role = $4 where id = $1 returning *',
        [userId, JSON.stringify(local), JSON.stringify(groups), roleFromGroups(groups, roleGroups)],
      );
      return rows[0] ? userFromRow(rows[0]) : null;
    },
    async setUserDisabled(userId, disabledAt) {
      if (!disabledAt) {
        const { rows } = await pool.query('update users set disabled_at = null where id = $1 returning *', [userId]);
        return rows[0] ? userFromRow(rows[0]) : null;
      }
      const client = await pool.connect();
      try {
        await client.query('begin');
        await guardLastOwner(client, userId, roleGroups);
        const { rows } = await client.query('update users set disabled_at = $2, session_epoch = session_epoch + 1 where id = $1 returning *', [userId, disabledAt]);
        await client.query('commit');
        return rows[0] ? userFromRow(rows[0]) : null;
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async bumpSessionEpoch(userId) {
      const { rows } = await pool.query('update users set session_epoch = session_epoch + 1 where id = $1 returning *', [userId]);
      return rows[0] ? userFromRow(rows[0]) : null;
    },

    async listLocalGroups() {
      const { rows } = await pool.query('select name, description, created_at, scim_idp from local_groups order by name');
      return rows.map((r) => ({
        name: r.name as string,
        ...(r.scim_idp ? { scimIdp: r.scim_idp as string } : {}),
        ...(r.description ? { description: r.description as string } : {}),
        createdAt: new Date(r.created_at as string).toISOString(),
      })) as LocalGroupRecord[];
    },
    async putLocalGroup(group) {
      await pool.query(
        `insert into local_groups (name, description, created_at, scim_idp) values ($1, $2, $3, $4)
         on conflict (name) do update set description = excluded.description, scim_idp = coalesce(excluded.scim_idp, local_groups.scim_idp)`,
        [group.name, group.description ?? null, group.createdAt, group.scimIdp ?? null],
      );
    },
    async deleteLocalGroup(name) {
      await pool.query('delete from local_groups where name = $1', [name]);
      // Strip from every member carrying it, recomputing their union + role.
      const { rows } = await pool.query(
        'select id, idp_groups, local_groups from users where jsonb_exists(local_groups, $1)', [name],
      );
      for (const r of rows) {
        const local = ((r.local_groups as string[]) ?? []).filter((g) => g !== name);
        const groups = effectiveGroups((r.idp_groups as string[]) ?? [], local);
        await pool.query(
          'update users set local_groups = $2::jsonb, groups = $3::jsonb, role = $4 where id = $1',
          [r.id as string, JSON.stringify(local), JSON.stringify(groups), roleFromGroups(groups, roleGroups)],
        );
      }
    },

    async putScimToken(rec) {
      await pool.query(
        `insert into scim_tokens (id, idp, token_hash, created_by, created_at, last_used_at, revoked_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (id) do update set last_used_at = excluded.last_used_at, revoked_at = excluded.revoked_at`,
        [rec.id, rec.idp, rec.tokenHash, rec.createdBy, rec.createdAt, rec.lastUsedAt ?? null, rec.revokedAt ?? null, rec.expiresAt ?? null],
      );
    },
    async listScimTokens() {
      const { rows } = await pool.query('select * from scim_tokens order by created_at desc');
      return rows.map(scimTokenFromRow);
    },
    async findScimTokenByHash(tokenHash) {
      const { rows } = await pool.query('select * from scim_tokens where token_hash = $1', [tokenHash]);
      return rows[0] ? scimTokenFromRow(rows[0]) : null;
    },
    async touchScimToken(id, at) {
      await pool.query('update scim_tokens set last_used_at = $2 where id = $1', [id, at]);
    },
    async revokeScimToken(id, at) {
      const { rowCount } = await pool.query(
        'update scim_tokens set revoked_at = $2 where id = $1 and revoked_at is null', [id, at],
      );
      return (rowCount ?? 0) > 0;
    },

    // Service tokens (plans/35 wave 2) - the SCIM block's shapes, one row kind over.
    async putApiToken(rec) {
      await pool.query(
        `insert into api_tokens (id, label, role, token_hash, created_by, created_at, last_used_at, revoked_at, expires_at, scopes, tools, groups, limits, via)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14)
         on conflict (id) do update set label = excluded.label, last_used_at = excluded.last_used_at, revoked_at = coalesce(api_tokens.revoked_at, excluded.revoked_at), groups = excluded.groups, limits = excluded.limits`,
        [rec.id, rec.label, rec.role, rec.tokenHash, rec.createdBy, rec.createdAt, rec.lastUsedAt ?? null, rec.revokedAt ?? null, rec.expiresAt ?? null, rec.scopes ?? null, rec.tools ?? null, rec.groups ?? null,
          rec.limits ? JSON.stringify(rec.limits) : null, rec.via ?? null],
      );
    },
    async listApiTokens() {
      const { rows } = await pool.query('select * from api_tokens order by created_at desc');
      return rows.map(apiTokenFromRow);
    },
    async getApiToken(id) {
      const { rows } = await pool.query('select * from api_tokens where id = $1', [id]);
      return rows[0] ? apiTokenFromRow(rows[0]) : null;
    },
    async findApiTokenByHash(tokenHash) {
      const { rows } = await pool.query('select * from api_tokens where token_hash = $1', [tokenHash]);
      return rows[0] ? apiTokenFromRow(rows[0]) : null;
    },
    async touchApiToken(id, at) {
      await pool.query('update api_tokens set last_used_at = $2 where id = $1', [id, at]);
    },
    async revokeApiToken(id, at) {
      const { rowCount } = await pool.query(
        'update api_tokens set revoked_at = $2 where id = $1 and revoked_at is null', [id, at],
      );
      return (rowCount ?? 0) > 0;
    },

    // Per-token use (plans/82 M7, migrations/0094). The minute columns carry the
    // current minute's count so the busiest minute is exact across replicas;
    // every SET expression reads the row as it was before this statement.
    async recordTokenCall(tokenId, day, minute) {
      await pool.query(
        `insert into token_usage (token_id, day, calls, minute_at, minute_calls, busiest_minute) values ($1, $2, 1, $3, 1, 1)
         on conflict (token_id, day) do update set calls = token_usage.calls + 1,
           minute_calls = case when token_usage.minute_at = excluded.minute_at then token_usage.minute_calls + 1 else 1 end,
           busiest_minute = greatest(token_usage.busiest_minute, case when token_usage.minute_at = excluded.minute_at then token_usage.minute_calls + 1 else 1 end),
           minute_at = excluded.minute_at`,
        [tokenId, day, minute],
      );
    },
    async recordTokenRefusal(tokenId, day, code, at) {
      const limited = code === 'RATE_LIMITED' ? 1 : 0;
      await pool.query(
        `insert into token_usage (token_id, day, rate_limited, budget_refused, last_refused_at, last_refused_code) values ($1, $2, $3, $4, $5, $6)
         on conflict (token_id, day) do update set rate_limited = token_usage.rate_limited + excluded.rate_limited,
           budget_refused = token_usage.budget_refused + excluded.budget_refused,
           last_refused_code = case when token_usage.last_refused_at is null or excluded.last_refused_at >= token_usage.last_refused_at then excluded.last_refused_code else token_usage.last_refused_code end,
           last_refused_at = greatest(token_usage.last_refused_at, excluded.last_refused_at)`,
        [tokenId, day, limited, 1 - limited, at, code],
      );
    },
    async chargeTokenRenders(tokenId, day, n, caps) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        // One charge per token at a time, so the day's and the month's sums
        // read here are still true when the row is written.
        await client.query('select pg_advisory_xact_lock($1, hashtext($2))', [TOKEN_USAGE_LOCK_KEY, tokenId]);
        const { rows } = await client.query(
          `select coalesce(sum(renders) filter (where day = $3), 0)::int as day_used, coalesce(sum(renders), 0)::int as month_used
           from token_usage where token_id = $1 and day >= $2 and day <= $3`,
          [tokenId, `${day.slice(0, 7)}-01`, day],
        );
        const dayUsed = Number(rows[0]?.day_used ?? 0), monthUsed = Number(rows[0]?.month_used ?? 0);
        let refused: TokenRenderCharge | null = null;
        if (caps.day !== null && dayUsed + n > caps.day) refused = { ok: false, period: 'day', used: dayUsed, limit: caps.day };
        else if (caps.month !== null && monthUsed + n > caps.month) refused = { ok: false, period: 'month', used: monthUsed, limit: caps.month };
        if (refused) { await client.query('rollback'); return refused; }
        await client.query(
          `insert into token_usage (token_id, day, renders) values ($1, $2, $3)
           on conflict (token_id, day) do update set renders = token_usage.renders + excluded.renders`,
          [tokenId, day, n],
        );
        await client.query('commit');
        return { ok: true, day: dayUsed + n, month: monthUsed + n };
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async refundTokenRenders(tokenId, day, n) {
      await pool.query('update token_usage set renders = greatest(0, renders - $3) where token_id = $1 and day = $2', [tokenId, day, n]);
    },
    async listTokenUsage(fromDay, toDay, tokenIds) {
      const { rows } = await pool.query(
        `select * from token_usage where day >= $1 and day <= $2 and ($3::text[] is null or token_id = any($3)) order by token_id, day`,
        [fromDay, toDay, tokenIds ? [...tokenIds] : null],
      );
      return rows.map(tokenUsageFromRow);
    },
    async latestTokenRefusals(tokenIds) {
      const { rows } = await pool.query(
        `select distinct on (token_id) token_id, last_refused_at, last_refused_code from token_usage
         where last_refused_at is not null and ($1::text[] is null or token_id = any($1)) order by token_id, last_refused_at desc`,
        [tokenIds ? [...tokenIds] : null],
      );
      return rows.map((r) => ({ tokenId: r.token_id as string, at: new Date(r.last_refused_at as string).toISOString(), code: (r.last_refused_code as string | null) ?? '' }));
    },

    // Invitations (plans/74 W-ID-2). The partial unique index on email (where
    // revoked_at is null) is the one-active-per-email rule; the transaction
    // below only decides whether an expired pending row makes way first.
    async createInvitation(rec) {
      const email = rec.email.trim().toLowerCase();
      const groups = JSON.stringify([...new Set(rec.groups)]);
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows: active } = await client.query(
          'select * from invitations where email = $1 and revoked_at is null for update', [email],
        );
        const existing = active[0];
        if (existing) {
          const lapsed = !existing.accepted_at && existing.expires_at
            && new Date(existing.expires_at as string).getTime() <= Date.parse(rec.createdAt);
          if (!lapsed) {
            await client.query('commit');
            return { invitation: invitationFromRow(existing), created: false };
          }
          await client.query('update invitations set revoked_at = $2 where id = $1', [existing.id, rec.createdAt]);
        }
        // A concurrent insert for the same email conflicts on the partial index;
        // that caller's row is then the active one, and this call returns
        // that row with created false.
        const { rows } = await client.query(
          `insert into invitations (id, email, groups, invited_by, created_at, expires_at, projects, created_via, password_setup)
           values ($1, $2, $3::jsonb, $4, $5, $6, $7::jsonb, $8, $9)
           on conflict (email) where revoked_at is null do nothing
           returning *`,
          [rec.id, email, groups, rec.invitedBy, rec.createdAt, rec.expiresAt ?? null, JSON.stringify(invitationProjectsJson(rec.projects ?? [])),
            rec.createdVia ?? 'console', !!rec.passwordSetup],
        );
        if (rows[0]) {
          await client.query('commit');
          return { invitation: invitationFromRow(rows[0]), created: true };
        }
        const { rows: raced } = await client.query(
          'select * from invitations where email = $1 and revoked_at is null', [email],
        );
        await client.query('commit');
        if (!raced[0]) throw new Error('invitation insert conflicted but no active row was found');
        return { invitation: invitationFromRow(raced[0]), created: false };
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    ...postgresJoinLinks(pool, invitationFromRow),
    async listInvitations() {
      const { rows } = await pool.query('select * from invitations order by created_at desc, id desc');
      return rows.map(invitationFromRow);
    },
    async getInvitation(id) {
      const { rows } = await pool.query('select * from invitations where id = $1', [id]);
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },
    async findActiveInvitation(email) {
      const { rows } = await pool.query(
        'select * from invitations where email = $1 and revoked_at is null', [email.trim().toLowerCase()],
      );
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },
    async revokeInvitation(id, at, opts) {
      const { rows } = await pool.query(
        `update invitations set revoked_at = $2 where id = $1 and revoked_at is null${opts?.pendingOnly ? ' and accepted_at is null' : ''} returning *`,
        [id, at],
      );
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },
    async listOpenInvitationsForProject(projectId, now) {
      // jsonb containment rides the partial GIN index from migration 0040.
      const { rows } = await pool.query(
        `select * from invitations
         where revoked_at is null and accepted_at is null and (expires_at is null or expires_at > $2)
           and projects @> jsonb_build_array(jsonb_build_object('projectId', $1::text))
         order by created_at desc, id desc`,
        [projectId, now],
      );
      return rows.map(invitationFromRow);
    },
    async listProjectInvitations(projectId, q) {
      // The same GIN containment as listOpenInvitationsForProject; expired
      // rows inside the window are kept so the panel can offer Invite again.
      const { rows } = await pool.query(
        `select * from invitations
         where revoked_at is null and accepted_at is null
           and (expires_at is null or expires_at > $2 or expires_at > $3)
           and projects @> jsonb_build_array(jsonb_build_object('projectId', $1::text))
         order by created_at desc, id desc`,
        [projectId, q.now, q.expiredSince],
      );
      return rows.map(invitationFromRow);
    },
    async findInvitationAcceptedBy(userId) {
      const { rows } = await pool.query(
        `select * from invitations where accepted_user_id = $1 and revoked_at is null
         order by accepted_at desc, created_at desc, id desc limit 1`,
        [userId],
      );
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },
    async rotateInvitationLink(id) {
      const { rows } = await pool.query(
        `update invitations set link_version = link_version + 1, opened_at = null
         where id = $1 and revoked_at is null and accepted_at is null
         returning *`,
        [id],
      );
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },
    async markInvitationOpened(id, at) {
      const { rowCount } = await pool.query(
        'update invitations set opened_at = $2 where id = $1 and opened_at is null and revoked_at is null',
        [id, at],
      );
      return (rowCount ?? 0) > 0;
    },
    async setInvitationPasswordSetup(id, on) {
      const { rows } = await pool.query(
        `update invitations set password_setup = $2
         where id = $1 and revoked_at is null and accepted_at is null
         returning *`,
        [id, on],
      );
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },
    async acceptInvitation(id, userId, at) {
      const { rows } = await pool.query(
        `update invitations set accepted_at = $3, accepted_user_id = $2
         where id = $1 and revoked_at is null and accepted_at is null and (expires_at is null or expires_at > $3)
         returning *`,
        [id, userId, at],
      );
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },
    async setInvitationProjects(id, list) {
      const { rows } = await pool.query(
        `update invitations set projects = $2::jsonb
         where id = $1 and revoked_at is null and accepted_at is null
         returning *`,
        [id, JSON.stringify(invitationProjectsJson(list))],
      );
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },
    async dropInvitationProject(id, projectId, at, opts) {
      // One statement over the row's own column, so a project added to the
      // same invitation meanwhile is kept, never overwritten. SET reads the
      // row as it was before this update, so both expressions see one list.
      const { rows } = await pool.query(
        `update invitations set
           projects = coalesce((select jsonb_agg(e order by n) from jsonb_array_elements(projects) with ordinality as t(e, n)
                                where e->>'projectId' <> $2), '[]'::jsonb),
           revoked_at = case
             when $4::boolean and groups = '[]'::jsonb
               and not exists (select 1 from jsonb_array_elements(projects) as e where e->>'projectId' <> $2)
             then $3::timestamptz else revoked_at end
         where id = $1 and revoked_at is null and accepted_at is null
           and projects @> jsonb_build_array(jsonb_build_object('projectId', $2::text))
         returning *`,
        [id, projectId, at, !!opts?.revokeWhenEmpty],
      );
      return rows[0] ? invitationFromRow(rows[0]) : null;
    },

    // Access requests (migration 0044). The partial unique index is the
    // one-open-per-key rule; createAccessRequest only decides whether an
    // expired open row makes way first.
    async createAccessRequest(rec, now) {
      const email = rec.email.trim().toLowerCase();
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(
          `update access_requests set status = 'expired'
           where kind = $1 and email = $2 and coalesce(project_id, '') = $3 and coalesce(invitation_id, '') = $4
             and status = 'open' and expires_at <= $5`,
          [rec.kind, email, rec.projectId ?? '', rec.invitationId ?? '', now],
        );
        // A concurrent insert for the same key conflicts on the partial index;
        // that caller's row is then the open one, and this call returns it.
        const { rows } = await client.query(
          `insert into access_requests (id, kind, status, email, user_id, identity_sub, idp, name, project_id,
             via_session_id, invitation_id, role, current_access, note, requested_by, created_at, expires_at)
           values ($1, $2, 'open', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
           on conflict (kind, email, (coalesce(project_id, '')), (coalesce(invitation_id, ''))) where status = 'open' do nothing
           returning *`,
          [rec.id, rec.kind, email, rec.userId ?? null, rec.identitySub ?? null, rec.idp ?? null, rec.name ?? null,
            rec.projectId ?? null, rec.viaSessionId ?? null, rec.invitationId ?? null, rec.role ?? null,
            rec.currentRole ?? null, rec.note ?? null, rec.requestedBy ?? null, rec.createdAt, rec.expiresAt],
        );
        if (rows[0]) {
          await client.query('commit');
          return { request: accessRequestFromRow(rows[0]), created: true };
        }
        const { rows: open } = await client.query(
          `select * from access_requests
           where kind = $1 and email = $2 and coalesce(project_id, '') = $3 and coalesce(invitation_id, '') = $4
             and status = 'open'`,
          [rec.kind, email, rec.projectId ?? '', rec.invitationId ?? ''],
        );
        await client.query('commit');
        if (!open[0]) throw new Error('access request insert conflicted but no open row was found');
        return { request: accessRequestFromRow(open[0]), created: false };
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async getAccessRequest(id) {
      const { rows } = await pool.query('select * from access_requests where id = $1', [id]);
      return rows[0] ? accessRequestFromRow(rows[0]) : null;
    },
    async listAccessRequests(q) {
      const values: unknown[] = [q.now];
      const where: string[] = [q.status === 'open'
        ? "status = 'open' and expires_at > $1"
        : "(status <> 'open' or expires_at <= $1)"];
      const add = (expr: (n: string) => string, v: unknown): void => { values.push(v); where.push(expr(`$${values.length}`)); };
      if (q.kinds) add((n) => `kind = any(${n}::text[])`, q.kinds);
      if (q.projectIds) add((n) => `project_id = any(${n}::text[])`, q.projectIds);
      if (q.userId) add((n) => `user_id = ${n}`, q.userId);
      if (q.email) add((n) => `email = ${n}`, q.email.trim().toLowerCase());
      if (q.invitationId) add((n) => `invitation_id = ${n}`, q.invitationId);
      if (q.status === 'answered' && q.answeredSince) add((n) => `coalesce(answered_at, expires_at) >= ${n}`, q.answeredSince);
      values.push(q.limit ?? 200);
      const order = q.status === 'open' ? 'created_at asc, id asc' : 'coalesce(answered_at, expires_at) desc, id desc';
      const { rows } = await pool.query(
        `select * from access_requests where ${where.join(' and ')} order by ${order} limit $${values.length}`, values,
      );
      // An open row past its expiry is reported as what it now is.
      return rows.map(accessRequestFromRow).map((r) => (r.status === 'open' && q.status === 'answered' ? { ...r, status: 'expired' as const } : r));
    },
    async answerAccessRequest(id, a, now) {
      const { rows } = await pool.query(
        `update access_requests set status = $2, answered_at = $3, answered_by = $4, answer_role = $5, result_invitation_id = $6
         where id = $1 and status = 'open' and expires_at > $7
         returning *`,
        [id, a.status, a.at, a.by ?? null, a.role ?? null, a.resultInvitationId ?? null, now],
      );
      return rows[0] ? accessRequestFromRow(rows[0]) : null;
    },
    async closeAccessRequests(q, a, now) {
      const match = requestMatchSql(q, 7);
      const { rows } = await pool.query(
        `update access_requests set status = $1, answered_at = $2, answered_by = $3, answer_role = $4, result_invitation_id = $5
         where status = 'open' and expires_at > $6${match.sql}
         returning *`,
        [a.status, a.at, a.by ?? null, a.role ?? null, a.resultInvitationId ?? null, now, ...match.values],
      );
      return rows.map(accessRequestFromRow);
    },
    async countAccessRequests(q) {
      const values: unknown[] = [q.kind];
      const where = ['kind = $1'];
      const add = (expr: (n: string) => string, v: unknown): void => { values.push(v); where.push(expr(`$${values.length}`)); };
      if (q.email) add((n) => `email = ${n}`, q.email.trim().toLowerCase());
      if (q.invitationId) add((n) => `invitation_id = ${n}`, q.invitationId);
      if (q.since) add((n) => `created_at >= ${n}`, q.since);
      if (q.openOnly) add((n) => `status = 'open' and expires_at > ${n}`, q.now);
      const { rows } = await pool.query(`select count(*) as n from access_requests where ${where.join(' and ')}`, values);
      return Number(rows[0]?.n ?? 0);
    },

    // Linked sign-ins (migration 0039).
    async getUserByIdentity(identitySub) {
      const { rows } = await pool.query(
        'select u.* from user_identities i join users u on u.id = i.user_id where i.identity_sub = $1', [identitySub],
      );
      return rows[0] ? userFromRow(rows[0]) : null;
    },
    async linkIdentity(rec) {
      // One statement: the insert happens only for a known user and a sub no
      // other user was created with, and the update only when the row is
      // already this user's. Anything else returns no row and writes nothing.
      const email = rec.email?.trim().toLowerCase() || null;
      const { rows } = await pool.query(
        `insert into user_identities (identity_sub, user_id, idp, email, email_verified, linked_at, last_login_at, groups)
         select $1, $2, $3, $4, $5, $6, $7, coalesce($8::jsonb, '[]'::jsonb)
         where exists (select 1 from users where id = $2)
           and not exists (select 1 from users where sub = $1 and id <> $2)
         on conflict (identity_sub) do update set
           idp = excluded.idp, email = excluded.email, email_verified = excluded.email_verified,
           last_login_at = coalesce(excluded.last_login_at, user_identities.last_login_at),
           groups = coalesce($8::jsonb, user_identities.groups)
         where user_identities.user_id = excluded.user_id
         returning *, (xmax = 0) as inserted`,
        [rec.identitySub, rec.userId, rec.idp, email, rec.emailVerified === true, rec.linkedAt, rec.lastLoginAt ?? null,
          rec.groups === undefined ? null : JSON.stringify([...new Set(rec.groups.filter(Boolean))])],
      );
      const row = rows[0];
      return row ? { identity: identityFromRow(row), created: row.inserted === true } : null;
    },
    async listIdentities(userId) {
      const { rows } = await pool.query(
        'select * from user_identities where user_id = $1 order by linked_at, identity_sub', [userId],
      );
      return rows.map(identityFromRow);
    },
    async unlinkIdentity(userId, identitySub) {
      const { rowCount } = await pool.query(
        'delete from user_identities where user_id = $1 and identity_sub = $2', [userId, identitySub],
      );
      return (rowCount ?? 0) > 0;
    },
    async findUsersByVerifiedEmail(email) {
      const e = email.trim().toLowerCase();
      if (!e) return [];
      const { rows } = await pool.query(
        `select u.* from users u
         where exists (select 1 from user_identities i where i.user_id = u.id and i.email_verified and lower(i.email) = $1)
         order by u.created_at`,
        [e],
      );
      return rows.map(userFromRow);
    },

    // Email and password sign-in (migration 0042). Each write is one
    // statement (or one transaction), so the attempt counter and a link's
    // single use hold across replicas.
    async getPasswordCredential(email) {
      const { rows } = await pool.query('select * from password_credentials where email = $1', [email.trim().toLowerCase()]);
      return rows[0] ? passwordCredentialFromRow(rows[0]) : null;
    },
    async putPasswordCredential(rec) {
      const { rows } = await pool.query(
        `insert into password_credentials (id, email, hash, created_at, updated_at, failed_count, locked_until, owner_issued)
         values ($1, $2, $3, $4, $4, 0, null, $5)
         on conflict (email) do update set hash = excluded.hash, updated_at = excluded.updated_at,
           failed_count = 0, locked_until = null, owner_issued = excluded.owner_issued
         returning *`,
        [rec.id, rec.email.trim().toLowerCase(), rec.hash, rec.at, rec.ownerIssued],
      );
      return passwordCredentialFromRow(rows[0]!);
    },
    async rehashPasswordCredential(email, oldHash, newHash, at) {
      const { rowCount } = await pool.query(
        'update password_credentials set hash = $3, updated_at = $4 where email = $1 and hash = $2',
        [email.trim().toLowerCase(), oldHash, newHash, at],
      );
      return (rowCount ?? 0) > 0;
    },
    async reservePasswordAttempt(email, at, opts): Promise<PasswordAttempt> {
      const key = email.trim().toLowerCase();
      // SET reads the row as it was, so both expressions see the old count.
      // Two racing attempts serialise on the row lock, and the second one
      // re-reads the WHERE against the first one's write, so it sees a lock
      // the first one set.
      const { rows } = await pool.query(
        `update password_credentials set
           failed_count = case when failed_count + 1 >= $3 then 0 else failed_count + 1 end,
           locked_until = case when failed_count + 1 >= $3
             then $2::timestamptz + ($4 * interval '1 millisecond') else null end
         where email = $1 and (locked_until is null or locked_until <= $2::timestamptz)
         returning *`,
        [key, at, opts.maxFailures, opts.lockMs],
      );
      if (rows[0]) {
        const credential = passwordCredentialFromRow(rows[0]);
        return { status: 'reserved', credential, locks: !!credential.lockedUntil && Date.parse(credential.lockedUntil) > Date.parse(at) };
      }
      const held = await pool.query('select * from password_credentials where email = $1', [key]);
      return held.rows[0] ? { status: 'locked', credential: passwordCredentialFromRow(held.rows[0]) } : { status: 'none' };
    },
    async clearPasswordFailures(email) {
      await pool.query(
        `update password_credentials set failed_count = 0, locked_until = null
         where email = $1 and (failed_count <> 0 or locked_until is not null)`,
        [email.trim().toLowerCase()],
      );
    },
    async deletePasswordCredential(id) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows } = await client.query('delete from password_credentials where id = $1 returning *', [id]);
        if (rows[0]) await client.query('delete from password_links where email = $1 and used_at is null', [rows[0].email]);
        await client.query('commit');
        return rows[0] ? passwordCredentialFromRow(rows[0]) : null;
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async revokePasswordLinks(email) {
      const { rowCount } = await pool.query('delete from password_links where email = $1 and used_at is null', [email.trim().toLowerCase()]);
      return rowCount ?? 0;
    },
    async createPasswordLink(rec) {
      const email = rec.email.trim().toLowerCase();
      const client = await pool.connect();
      try {
        await client.query('begin');
        // Two links issued for one address at once would each delete before
        // the other inserts and leave both live: one at a time per address.
        await client.query('select pg_advisory_xact_lock($1, hashtext($2))', [PASSWORD_LINK_LOCK_KEY, email]);
        await client.query(
          'delete from password_links where (email = $1 and used_at is null) or expires_at <= $2', [email, rec.createdAt],
        );
        await client.query(
          `insert into password_links (token_hash, email, purpose, created_by, created_at, expires_at)
           values ($1, $2, $3, $4, $5, $6)`,
          [rec.tokenHash, email, rec.purpose, rec.createdBy ?? null, rec.createdAt, rec.expiresAt],
        );
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async findLivePasswordLink(tokenHash, at) {
      const { rows } = await pool.query(
        'select * from password_links where token_hash = $1 and used_at is null and expires_at > $2', [tokenHash, at],
      );
      return rows[0] ? passwordLinkFromRow(rows[0]) : null;
    },
    async consumePasswordLink(tokenHash, at) {
      const { rows } = await pool.query(
        `update password_links set used_at = $2
         where token_hash = $1 and used_at is null and expires_at > $2
         returning *`,
        [tokenHash, at],
      );
      return rows[0] ? passwordLinkFromRow(rows[0]) : null;
    },

    async claimAutomationJob(owner, verbs, leaseMs) {
      const { rows } = await pool.query(
        `update automation_jobs j set state='running', lease_owner=$1, lease_until=now()+($3 * interval '1 millisecond'), lease_token=j.lease_token+1, attempt=j.attempt+1, updated_at=now()
         from (select id from automation_jobs where verb=any($2::text[]) and (state='queued' or (state='running' and (lease_until is null or lease_until < now())))
           order by priority desc, created_at for update skip locked limit 1) candidate
         where j.id=candidate.id returning j.*`, [owner, verbs, leaseMs]);
      return rows[0] ? automationJobFromRow(rows[0]) : null;
    },
    async renewAutomationJob(job, leaseMs) {
      const { rowCount } = await pool.query(`update automation_jobs set lease_until=now()+($4 * interval '1 millisecond') where id=$1 and lease_owner=$2 and lease_token=$3 and state='running' and lease_until > now()`, [job.id, job.leaseOwner, job.leaseToken, leaseMs]);
      return (rowCount ?? 0) > 0;
    },
    async saveClaimedAutomationJob(job) {
      const { rows } = await pool.query(
        `with saved as (
           update automation_jobs set state=$4, updated_at=now(), finished_at=$5, result_ref=$6, result_mime=$7, result_sha256=$8, error=$9, progress=$10::jsonb, callback_failed=$11
           where id=$1 and lease_owner=$2 and lease_token=$3 and ((state='running' and lease_until > now()) or (state=$4 and state in ('done','failed')))
           returning id, principal, state, callback_url)${appendAutomationCallback('$12')}
         select count(*)::int as saved from saved`,
        [job.id, job.leaseOwner, job.leaseToken, job.state, job.finishedAt ?? null, job.resultRef ?? null, job.resultMime ?? null, job.resultSha256 ?? null, job.error ?? null, job.progress ? JSON.stringify(job.progress) : null, job.callbackFailed ?? false, `cbk_${randomId(16)}`]);
      return Number(rows[0]?.saved ?? 0) > 0;
    },
    async putAutomationJob(job) {
      await pool.query(
        `with saved as (
           insert into automation_jobs (id, principal, verb, request, state, created_at, updated_at, finished_at, result_ref, result_mime, result_sha256, error, callback_url, callback_failed, progress, idempotency_key, priority, attempt)
           values ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18)
           on conflict (id) do update set state=excluded.state, updated_at=excluded.updated_at, finished_at=excluded.finished_at, result_ref=excluded.result_ref, result_mime=excluded.result_mime, result_sha256=excluded.result_sha256, error=excluded.error, callback_failed=excluded.callback_failed, progress=excluded.progress, priority=excluded.priority, attempt=excluded.attempt
           returning id, principal, state, callback_url)${appendAutomationCallback('$19')}
         select 1`,
        [job.id, job.principal, job.verb, JSON.stringify(job.request), job.state, job.createdAt, job.updatedAt, job.finishedAt ?? null, job.resultRef ?? null, job.resultMime ?? null, job.resultSha256 ?? null, job.error ?? null, job.callbackUrl ?? null, job.callbackFailed ?? false, job.progress ? JSON.stringify(job.progress) : null, job.idempotencyKey ?? null, job.priority, job.attempt, `cbk_${randomId(16)}`],
      );
    },
    async getAutomationJob(id, principal) {
      const { rows } = await pool.query(`${AUTOMATION_JOB_SELECT} where j.id=$1 and j.principal=$2`, [id, principal]);
      return rows[0] ? automationJobFromRow(rows[0]) : null;
    },
    async listAutomationJobs(principal) {
      const { rows } = await pool.query(`${AUTOMATION_JOB_SELECT} where j.principal=$1 order by j.created_at desc`, [principal]);
      return rows.map(automationJobFromRow);
    },
    async findAutomationJobByIdempotency(principal, key) {
      const { rows } = await pool.query(`${AUTOMATION_JOB_SELECT} where j.principal=$1 and j.idempotency_key=$2`, [principal, key]);
      return rows[0] ? automationJobFromRow(rows[0]) : null;
    },
    async deleteAutomationJob(id, principal) {
      const { rowCount } = await pool.query(
        `delete from automation_jobs
         where id=$1 and principal=$2
           and not exists (select 1 from deliveries where source_job_id=$1)`,
        [id, principal],
      );
      return (rowCount ?? 0) > 0;
    },
    async claimAutomationCallback(owner, leaseMs) {
      // A lease still set here expired with its attempt unrecorded: the sender
      // stopped after it may have sent the request.
      const { rows } = await pool.query(
        `update automation_callbacks c set lease_owner=$1, lease_until=now()+($2 * interval '1 millisecond'), lease_token=c.lease_token+1, attempt=c.attempt+1, updated_at=now(),
           last_outcome=case when c.lease_until is null then c.last_outcome else 'uncertain' end,
           last_status=case when c.lease_until is null then c.last_status else null end,
           last_error=case when c.lease_until is null then c.last_error else $3 end
         from (select id from automation_callbacks where state='pending' and next_attempt_at <= now() and (lease_until is null or lease_until < now())
           order by next_attempt_at for update skip locked limit 1) candidate
         where c.id=candidate.id returning c.*`, [owner, leaseMs, UNRECORDED_CALLBACK_ATTEMPT]);
      return rows[0] ? callbackFromRow(rows[0]) : null;
    },
    async settleAutomationCallback(callback, result) {
      const { rowCount } = await pool.query(
        `update automation_callbacks set state=$4::text, last_outcome=$5, last_status=$6, last_error=$7,
           next_attempt_at=case when $8::double precision is null then next_attempt_at else now()+($8::double precision * interval '1 millisecond') end,
           lease_owner=null, lease_until=null, updated_at=now(), settled_at=case when $4::text='pending' then null else now() end
         where id=$1 and lease_owner=$2 and lease_token=$3 and state='pending'`,
        [callback.id, callback.leaseOwner ?? null, callback.leaseToken, result.state, result.outcome, result.status ?? null, result.error ?? null, result.retryAfterMs ?? null]);
      return (rowCount ?? 0) > 0;
    },
    async nextAutomationCallbackAt() {
      const { rows } = await pool.query(`select min(greatest(next_attempt_at, coalesce(lease_until, next_attempt_at))) as at from automation_callbacks where state='pending'`);
      return rows[0]?.at ? new Date(rows[0].at as string).toISOString() : null;
    },

    async enqueueEdgePurges(entries) {
      const out: EdgePurgeRecord[] = [];
      for (const entry of entries) {
        const { rows } = await pool.query(
          `insert into edge_purge_outbox (id, provider_id, kind, items, reason, state, attempt, next_attempt_at, lease_token, created_at, updated_at)
           values ($1, $2, $3, $4::text[], $5, 'pending', 0, now() + ($6 * interval '1 millisecond'), 0, now(), now()) returning *`,
          [`edp_${randomId(16)}`, entry.providerId, entry.kind, entry.items, entry.reason, Math.max(0, entry.notBeforeMs ?? 0)]);
        out.push(edgePurgeFromRow(rows[0]!));
      }
      return out;
    },
    async claimEdgePurges(owner, leaseMs, providerId, kind, limit) {
      const { rows } = await pool.query(
        `update edge_purge_outbox o set lease_owner=$1, lease_until=now()+($2 * interval '1 millisecond'), lease_token=o.lease_token+1, attempt=o.attempt+1, updated_at=now()
         from (select id from edge_purge_outbox where state='pending' and provider_id=$3 and kind=$4 and next_attempt_at <= now() and (lease_until is null or lease_until < now())
           order by next_attempt_at, created_at for update skip locked limit $5) candidate
         where o.id=candidate.id returning o.*`, [owner, leaseMs, providerId, kind, Math.max(0, limit)]);
      return rows.map(edgePurgeFromRow).sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt) || a.createdAt.localeCompare(b.createdAt));
    },
    async settleEdgePurge(record, result) {
      const { rowCount } = await pool.query(
        `update edge_purge_outbox set state=$4::text, last_error=$5, receipt=coalesce($6::jsonb, receipt),
           next_attempt_at=case when $7::double precision is null then next_attempt_at else now()+($7::double precision * interval '1 millisecond') end,
           lease_owner=null, lease_until=null, updated_at=now(), settled_at=case when $4::text='pending' then null else now() end
         where id=$1 and lease_owner=$2 and lease_token=$3 and state='pending'`,
        [record.id, record.leaseOwner ?? null, record.leaseToken, result.state, result.error ?? null,
          result.receipt !== undefined ? JSON.stringify(result.receipt) : null, result.retryAfterMs ?? null]);
      return (rowCount ?? 0) > 0;
    },
    async nextEdgePurgeAt() {
      const { rows } = await pool.query(`select min(greatest(next_attempt_at, coalesce(lease_until, next_attempt_at))) as at from edge_purge_outbox where state='pending'`);
      return rows[0]?.at ? new Date(rows[0].at as string).toISOString() : null;
    },
    async listEdgePurges(limit) {
      const { rows } = await pool.query('select * from edge_purge_outbox order by created_at desc, id desc limit $1', [Math.max(0, limit)]);
      return rows.map(edgePurgeFromRow);
    },
    async putEdgeCredential(providerId, cred) {
      if (!cred) { await pool.query('delete from edge_provider_credentials where provider_id = $1', [providerId]); return; }
      await pool.query(
        `insert into edge_provider_credentials (provider_id, ciphertext, fingerprint, updated_at) values ($1, $2, $3, $4)
         on conflict (provider_id) do update set ciphertext = excluded.ciphertext, fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
        [providerId, Buffer.from(cred.ciphertext), cred.fingerprint, cred.updatedAt]);
    },
    async getEdgeCredential(providerId) {
      const { rows } = await pool.query('select ciphertext, fingerprint, updated_at from edge_provider_credentials where provider_id = $1', [providerId]);
      const r = rows[0];
      return r ? { ciphertext: new Uint8Array(r.ciphertext as Buffer), fingerprint: r.fingerprint as string, updatedAt: new Date(r.updated_at as string).toISOString() } : null;
    },

    async putDelivery(delivery) {
      await pool.query(
        `insert into deliveries (
           id, principal, destination_id, destination_version, name, format,
           content_type, size, sha256, request_hash, source_ref, source_job_id, state, attempt,
           approval_id, idempotency_key, remote_id, url, delivered_sha256, transformation,
           error, created_at, updated_at, delivered_at, project_source, provider_progress, source_render_id,
           deliver_not_before, packet_blob_key, packet_sha256, campaign_id, edition_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)
         on conflict (id) do update set
           provider_progress=excluded.provider_progress,
           state=excluded.state, attempt=excluded.attempt, remote_id=excluded.remote_id,
           url=excluded.url, delivered_sha256=excluded.delivered_sha256,
           transformation=excluded.transformation, error=excluded.error,
           updated_at=excluded.updated_at, delivered_at=excluded.delivered_at`,
        [
          delivery.id, delivery.principal, delivery.destinationId, delivery.destinationVersion,
          delivery.name, delivery.format, delivery.contentType, delivery.size, delivery.sha256,
          delivery.requestHash, delivery.sourceRef, delivery.sourceJobId ?? null, delivery.state, delivery.attempt,
          delivery.approvalId ?? null, delivery.idempotencyKey ?? null, delivery.remoteId ?? null, delivery.url ?? null,
          delivery.deliveredSha256 ?? null, delivery.transformation ?? null, delivery.error ?? null,
          delivery.createdAt, delivery.updatedAt, delivery.deliveredAt ?? null,
          delivery.projectSource ? JSON.stringify(delivery.projectSource) : null,
          delivery.providerProgress ? JSON.stringify(delivery.providerProgress) : null,
          delivery.sourceRenderId ?? null,
          delivery.deliverNotBefore ?? null,
          delivery.packetBlobKey ?? null,
          delivery.packetSha256 ?? null,
          delivery.campaignId ?? null,
          delivery.editionId ?? null,
        ],
      );
    },
    async claimDelivery(deliveryOrId, now) {
      const atIso = now ?? new Date().toISOString();
      if (typeof deliveryOrId === 'string') {
        const { rows } = await pool.query(
          `update deliveries set state='delivering', attempt=attempt+1, error=null, updated_at=$2::timestamptz
           where id=$1 and state='queued' and source_removed_at is null and (deliver_not_before is null or deliver_not_before <= $2::timestamptz)
           returning *`,
          [deliveryOrId, atIso],
        );
        return rows[0] ? deliveryFromRow(rows[0]) : null;
      }
      const { rows } = await pool.query(
        `update deliveries set state='delivering', attempt=attempt+1, error=null, updated_at=$5::timestamptz
         where id=$1 and principal=$2 and state=$3 and attempt=$4
         and state in ('queued','failed','awaiting-approval') and source_removed_at is null
         and (deliver_not_before is null or deliver_not_before <= $5::timestamptz)
         returning *`,
        [deliveryOrId.id, deliveryOrId.principal, deliveryOrId.state, deliveryOrId.attempt, atIso],
      );
      return rows[0] ? deliveryFromRow(rows[0]) : null;
    },
    async listDueDeliveries(now, limit, pendingBefore) {
      const { rows } = await pool.query(
        `select * from deliveries
         where state='queued' and (deliver_not_before is null or deliver_not_before <= $1::timestamptz)
           and (provider_progress->>'pendingSince' is null or updated_at <= $3::timestamptz)
         order by coalesce(deliver_not_before, created_at) asc, id asc limit $2`,
        [now, Math.max(0, limit), pendingBefore],
      );
      return rows.map(deliveryFromRow);
    },
    async touchDelivery(id, attempt, now) {
      const { rowCount } = await pool.query(
        "update deliveries set updated_at=$3::timestamptz where id=$1 and attempt=$2 and state='delivering'", [id, attempt, now]);
      return !!rowCount;
    },
    async settleStalledDeliveries(before, now, error, limit) {
      const { rows } = await pool.query(
        `update deliveries set state='unresolved', error=$3, updated_at=$2::timestamptz
         where id in (select id from deliveries where state='delivering' and updated_at < $1::timestamptz
                      order by updated_at limit $4 for update skip locked)
           and state='delivering' and updated_at < $1::timestamptz
         returning *`,
        [before, now, error, Math.max(0, limit)]);
      return rows.map(deliveryFromRow);
    },
    async markDeliverySourcesRemoved(before, now, limit) {
      const { rows } = await pool.query(
        `update deliveries set source_removed_at=$2::timestamptz
         where id in (select id from deliveries
                      where state in ('delivered','failed','rejected','cancelled','unresolved') and updated_at < $1::timestamptz
                        and source_removed_at is null and source_ref = 'delivery/' || id || '/source'
                      order by updated_at limit $3 for update skip locked)
         returning id, source_ref`,
        [before, now, Math.max(0, limit)]);
      return rows.map((r) => ({ id: r.id as string, sourceRef: r.source_ref as string }));
    },
    async unmarkDeliverySource(id) {
      await pool.query('update deliveries set source_removed_at=null where id=$1', [id]);
    },
    async listCampaignDeliveries(campaignId, principal) {
      const { rows } = principal === undefined
        ? await pool.query('select * from deliveries where campaign_id=$1 order by created_at desc, id desc', [campaignId])
        : await pool.query('select * from deliveries where campaign_id=$1 and principal=$2 order by created_at desc, id desc', [campaignId, principal]);
      return rows.map(deliveryFromRow);
    },
    async getDelivery(id, principal) {
      const { rows } = await pool.query('select * from deliveries where id=$1 and principal=$2', [id, principal]);
      return rows[0] ? deliveryFromRow(rows[0]) : null;
    },
    async listDeliveries(principal) {
      const { rows } = await pool.query('select * from deliveries where principal=$1 order by created_at desc', [principal]);
      return rows.map(deliveryFromRow);
    },
    async findDeliveryByIdempotency(principal, key) {
      const { rows } = await pool.query('select * from deliveries where principal=$1 and idempotency_key=$2', [principal, key]);
      return rows[0] ? deliveryFromRow(rows[0]) : null;
    },
    async findDeliveryBySourceJob(principal, jobId) {
      const { rows } = await pool.query(
        'select * from deliveries where principal=$1 and source_job_id=$2 order by created_at desc limit 1',
        [principal, jobId],
      );
      return rows[0] ? deliveryFromRow(rows[0]) : null;
    },
    async findDelivery(id) {
      const { rows } = await pool.query('select * from deliveries where id=$1', [id]);
      return rows[0] ? deliveryFromRow(rows[0]) : null;
    },
    async listDueDeliveryResults(query) {
      const { rows } = await pool.query(
        `select d.*, r.delivery_id as result_id, r.counts, r.checked_at, r.next_check_at, r.failures
         from deliveries d left join delivery_results r on r.delivery_id = d.id
         where d.state='delivered' and d.remote_id is not null and d.destination_id = any($1::text[])
           and d.delivered_at > $2::timestamptz and d.delivered_at <= $3::timestamptz
           and (r.next_check_at is null or r.next_check_at <= $4::timestamptz)
         order by coalesce(r.next_check_at, d.delivered_at) asc, d.id asc limit $5`,
        [query.destinationIds, query.deliveredAfter, query.deliveredBefore, query.now, Math.max(0, query.limit)],
      );
      return rows.map((row) => ({ delivery: deliveryFromRow(row), result: row.result_id ? deliveryResultFromRow({ ...row, delivery_id: row.result_id }) : null }));
    },
    async putDeliveryResult(result) {
      await pool.query(
        `insert into delivery_results (delivery_id, counts, checked_at, next_check_at, failures) values ($1,$2,$3,$4,$5)
         on conflict (delivery_id) do update set counts=excluded.counts, checked_at=excluded.checked_at,
           next_check_at=excluded.next_check_at, failures=excluded.failures
         where delivery_results.checked_at is null or excluded.checked_at >= delivery_results.checked_at`,
        [result.deliveryId, JSON.stringify(result.counts), result.checkedAt ?? null, result.nextCheckAt, result.failures],
      );
    },
    async listDeliveryResults(ids) {
      if (!ids.length) return [];
      const { rows } = await pool.query('select * from delivery_results where delivery_id = any($1::text[])', [ids]);
      return rows.map(deliveryResultFromRow);
    },
    async putDeliveryCredential(destinationId, cred) {
      await pool.query(
        `insert into delivery_credentials (destination_id, ciphertext, fingerprint, updated_at) values ($1,$2,$3,$4)
         on conflict (destination_id) do update set ciphertext=excluded.ciphertext, fingerprint=excluded.fingerprint, updated_at=excluded.updated_at`,
        [destinationId, Buffer.from(cred.ciphertext), cred.fingerprint, cred.updatedAt],
      );
    },
    async getDeliveryCredential(destinationId) {
      const { rows } = await pool.query('select ciphertext, fingerprint, updated_at from delivery_credentials where destination_id=$1', [destinationId]);
      const r = rows[0];
      return r ? { ciphertext: new Uint8Array(r.ciphertext as Buffer), fingerprint: r.fingerprint as string, updatedAt: new Date(r.updated_at as string).toISOString() } : null;
    },

    async listGrants() {
      const { rows } = await pool.query('select principal, action, resource, effect from grants');
      return rows as unknown as Grant[];
    },
    async putGrant(grant) {
      // Idempotent on the exact tuple (the table has no unique constraint).
      await pool.query(
        `insert into grants (principal, action, resource, effect)
         select $1, $2, $3, $4
         where not exists (
           select 1 from grants where principal = $1 and action = $2 and resource = $3 and effect = $4)`,
        [grant.principal, grant.action, grant.resource, grant.effect],
      );
    },
    async deleteGrant(grant) {
      await pool.query(
        'delete from grants where principal = $1 and action = $2 and resource = $3 and effect = $4',
        [grant.principal, grant.action, grant.resource, grant.effect],
      );
    },
    async listOverlays() {
      const { rows } = await pool.query('select tool_id, overlay from tools_policy where state = $1', ['published']);
      return new Map(rows.map((r) => [r.tool_id as string, r.overlay as ToolOverlay]));
    },
    async putOverlay(overlay) {
      await pool.query(
        `insert into tools_policy (tool_id, overlay, version) values ($1, $2::jsonb, $3)
         on conflict (tool_id) do update set overlay = excluded.overlay, version = excluded.version`,
        [overlay.toolId, JSON.stringify(overlay), overlay.version],
      );
    },
    async deleteOverlay(toolId) {
      await pool.query('delete from tools_policy where tool_id = $1', [toolId]);
    },
    async listFlagGovernance() {
      const { rows } = await pool.query('select flag_id, governance from feature_flags');
      return new Map(rows.map((r) => [r.flag_id as string, r.governance as FlagGovernance]));
    },
    async putFlagGovernance(rec) {
      if (!hasFlagOpinion(rec)) {
        await pool.query('delete from feature_flags where flag_id = $1', [rec.id]);
        return;
      }
      await pool.query(
        `insert into feature_flags (flag_id, governance) values ($1, $2::jsonb)
         on conflict (flag_id) do update set governance = excluded.governance`,
        [rec.id, JSON.stringify(rec)],
      );
    },
    async listInjectables() {
      const { rows } = await pool.query('select * from injectables');
      return rows.map(injectableFromRow);
    },
    async getInjectable(id) {
      const { rows } = await pool.query('select * from injectables where id = $1', [id]);
      return rows[0] ? injectableFromRow(rows[0]) : null;
    },
    async putInjectable(rec) {
      // created_at is written only on insert - on conflict preserves the original,
      // matching putProvider; updated_at + version move with each replace.
      await pool.query(
        `insert into injectables (id, kind, title, payload, groups, state, version, created_by, created_at, updated_at, revoked_at)
         values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11)
         on conflict (id) do update set kind = excluded.kind, title = excluded.title,
           payload = excluded.payload, groups = excluded.groups, state = excluded.state,
           version = excluded.version, updated_at = excluded.updated_at, revoked_at = excluded.revoked_at`,
        [rec.id, rec.kind, rec.title, JSON.stringify(rec.payload), JSON.stringify(rec.groups),
         rec.state, rec.version, rec.createdBy, rec.createdAt, rec.updatedAt, rec.revokedAt ?? null],
      );
    },
    async deleteInjectable(id) {
      await pool.query('delete from injectables where id = $1', [id]);
    },

    async putLink(link) {
      await pool.query(
        `insert into links (id, kind, target, exp, pw_hash, project_id, created_by, created_at)
         values ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)`,
        [link.id, link.kind, JSON.stringify(link.target), link.exp, link.pwHash ?? null,
         link.projectId ?? null, link.createdBy, link.createdAt],
      );
    },
    async putLinkAudited(link, body) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(
          `insert into links (id, kind, target, exp, pw_hash, project_id, created_by, created_at)
           values ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)`,
          [link.id, link.kind, JSON.stringify(link.target), link.exp, link.pwHash ?? null, link.projectId ?? null, link.createdBy, link.createdAt],
        );
        await appendAuditInTransaction(client, body);
        await client.query('commit');
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    getLink: getLinkById,
    async revokeLink(id, at) {
      await pool.query('update links set revoked_at = $2 where id = $1', [id, at]);
    },
    async listLinksBy(createdBy) {
      const { rows } = await pool.query('select id from links where created_by = $1', [createdBy]);
      const links = await Promise.all(rows.map((r) => getLinkById(r.id as string)));
      return links.filter((l): l is LinkRecord => l !== null);
    },
    async listAllLinks() {
      const { rows } = await pool.query('select * from links order by created_at desc');
      return rows.map(linkFromRow);
    },

    setAuditMacKey(key: string) {
      auditMacKey = key;
    },
    async appendAudit(body: AuditEventBody) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const evt = await appendAuditInTransaction(client, body);
        await client.query('commit');
        return evt;
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async appendAuditIfTail(expectedTail, body) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        // The same lock appendAuditInTransaction takes (advisory locks are
        // re-entrant within a session), held from this read to the insert.
        await client.query('select pg_advisory_xact_lock($1)', [AUDIT_LOCK_KEY]);
        const { rows } = await client.query('select seq, hash from audit_log order by seq desc limit 1');
        const tail = rows[0] ? { seq: Number(rows[0].seq), hash: rows[0].hash as string } : null;
        if (tail?.seq !== expectedTail?.seq || tail?.hash !== expectedTail?.hash) {
          await client.query('rollback');
          return null;
        }
        const evt = await appendAuditInTransaction(client, body);
        await client.query('commit');
        return evt;
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async listAuditAfter(after, limit) {
      const { rows } = await pool.query('select * from audit_log where seq > $1 order by seq asc limit $2', [after, limit]);
      return rows.map((r) => ({
        seq: Number(r.seq),
        at: new Date(r.at as string).toISOString(),
        actor: r.actor as string,
        action: r.action as string,
        subject: r.subject as string,
        ...(r.payload ? { payload: r.payload as Record<string, unknown> } : {}),
        prevHash: r.prev_hash as string,
        hash: r.hash as string,
        ...(r.mac ? { mac: r.mac as string } : {}),
      }));
    },
    async getSiemCursor() {
      const { rows } = await pool.query('select seq from siem_cursor where id = 1');
      return rows[0] ? Number(rows[0].seq) : 0;
    },
    async setSiemCursor(seq) {
      await pool.query(
        `insert into siem_cursor (id, seq) values (1, $1)
         on conflict (id) do update set seq = $1, updated_at = now()`,
        [seq],
      );
    },
    async getAuditAnchor() {
      const { rows } = await pool.query('select seq, hash from audit_anchor where id = 1');
      return rows[0] ? { seq: Number(rows[0].seq), hash: rows[0].hash as string } : null;
    },
    async setAuditAnchor(anchor) {
      await pool.query(
        `insert into audit_anchor (id, seq, hash) values (1, $1, $2)
         on conflict (id) do update set seq = $1, hash = $2, updated_at = now()`,
        [anchor.seq, anchor.hash],
      );
    },
    async trimAudit(uptoSeq) {
      // The append-only trigger (0034) lets a delete through only when the
      // transaction announces itself as the retention trim.
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query("set local lolly_work.audit_trim = 'on'");
        const { rowCount } = await client.query('delete from audit_log where seq <= $1', [uptoSeq]);
        await client.query('commit');
        return rowCount ?? 0;
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async trimTelemetry(beforeIso) {
      const { rowCount } = await pool.query('delete from telemetry_events where at < $1', [beforeIso]);
      return rowCount ?? 0;
    },
    async purgeDeletedSessions(beforeIso, limit) {
      // Under the versions lock: the cascade deletes version contents, whose
      // triggers keep the instance total. session_revisions has no cascade and
      // folder items name sessions by ref, so both go first by hand.
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock($1)', [SESSION_VERSIONS_LOCK_KEY]);
        const { rows } = await client.query(
          `select id from sessions where deleted_at is not null and deleted_at < $1
            order by deleted_at, id collate "C" limit $2 for update skip locked`, [beforeIso, limit]);
        const ids = rows.map((r) => r.id as string);
        if (!ids.length) { await client.query('commit'); return 0; }
        await client.query('delete from session_revisions where session_id = any($1::text[])', [ids]);
        await client.query(`delete from project_folder_items where kind = 'session' and ref = any($1::text[])`, [ids]);
        const { rowCount } = await client.query('delete from sessions where id = any($1::text[])', [ids]);
        await client.query('commit');
        return rowCount ?? 0;
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async scrubTelemetryUser(userId) {
      const { rowCount } = await pool.query('update telemetry_events set user_id = null where user_id = $1', [userId]);
      return rowCount ?? 0;
    },
    async deleteUser(id) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rowCount } = await client.query('delete from users where id = $1', [id]);
        if (rowCount) await client.query('update fleet_installs set user_id_last_seen = null where user_id_last_seen = $1', [id]);
        await client.query('commit'); return (rowCount ?? 0) > 0;
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },

    async previewUserErasure(id) {
      const { rows } = await pool.query(`select
        (select count(*) from projects where owner_id = $1) as projects,
        (select count(*) from sessions where created_by = $1 or updated_by = $1) as sessions,
        (select count(*) from links where created_by = $1) as links,
        (select count(*) from approvals where created_by = $1) as approvals,
        (select count(*) from message_acks where user_id = $1) as acks,
        (select count(*) from project_files where created_by = $1 and ready) as project_files,
        (select count(*) from telemetry_events where user_id = $1) as telemetry`, [id]);
      const row = rows[0]!;
      return { references: {
        projects: Number(row.projects), sessions: Number(row.sessions), links: Number(row.links),
        approvals: Number(row.approvals), messageAcks: Number(row.acks), projectFiles: Number(row.project_files),
      }, telemetryEvents: Number(row.telemetry) };
    },
    async eraseUserAccount(id) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        // Delete first: FK checks also cover references created concurrently
        // after the preview. Never cascade shared records to make erasure pass.
        // The credentials this account's own password sign-ins name, read
        // before the delete below cascades its identity rows away.
        const ownPasswords = await client.query(
          `select c.id, c.email from password_credentials c
             join user_identities i on i.identity_sub = 'password:' || c.id
            where i.user_id = $1`,
          [id],
        );
        const deleted = await client.query('delete from users where id = $1 returning email', [id]);
        if (!deleted.rowCount) { await client.query('rollback'); return { status: 'not-found' }; }
        await client.query('update fleet_installs set user_id_last_seen = null where user_id_last_seen = $1', [id]);
        const scrubbed = await client.query('update telemetry_events set user_id = null where user_id = $1', [id]);
        // The person's comment reads, received notices and mention sends went
        // with their row; the notices they caused go too (actor_id has no key).
        await client.query('delete from comment_notices where actor_id = $1', [id]);
        // An invite link can carry what they typed into a tool: it is turned
        // off and emptied. Before the invitations, as claimJoinLink locks them.
        await client.query(`update join_links set revoked_at = coalesce(revoked_at, now()), name = null, opens = null where created_by = 'user:' || $1::text`, [id]);
        // Invitations hold the email, and an accepted one keeps admitting it:
        // the rows this account accepted go with it, and other rows for the
        // address go too unless another account still carries that email.
        const erasedEmail = String(deleted.rows[0]?.email ?? '').trim().toLowerCase();
        await client.query(
          `delete from invitations where accepted_user_id = $1
             or (email = $2 and not exists (select 1 from users where lower(trim(email)) = $2))`,
          [id, erasedEmail],
        );
        // The account's own access requests went with its row (the foreign key
        // cascades), and so did those on the invitations just removed. The
        // ones its address filed before it had an account go too.
        await client.query(
          'delete from access_requests where email = $1 and not exists (select 1 from users where lower(trim(email)) = $1)',
          [erasedEmail],
        );
        // A password for the address would sign the person straight back in,
        // and so would one the account's own password sign-ins name under
        // another address.
        for (const table of ['password_credentials', 'password_links']) {
          await client.query(
            `delete from ${table} where email = $1 and not exists (select 1 from users where lower(trim(email)) = $1)`,
            [erasedEmail],
          );
        }
        for (const row of ownPasswords.rows) {
          await client.query('delete from password_credentials where id = $1', [row.id]);
          await client.query('delete from password_links where email = $1', [row.email]);
        }
        await client.query('commit');
        return { status: 'erased', scrubbed: scrubbed.rowCount ?? 0 };
      } catch (error) {
        await client.query('rollback');
        if ((error as { code?: string }).code === '23503') return { status: 'referenced' };
        throw error;
      } finally { client.release(); }
    },

    // Device sign-in codes (plans/35 wave 5). Prune rides the writes; the
    // claim's single-read is DELETE ... RETURNING, atomic across replicas.
    async putDeviceCode(rec) {
      await pool.query('delete from device_codes where expires_at <= now()');
      await pool.query(
        `insert into device_codes (device_code, user_code, client_tag, status, user_payload, created_at, expires_at)
         values ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
        [rec.deviceCode, rec.userCode, rec.clientTag ?? null, rec.status, rec.userPayload ? JSON.stringify(rec.userPayload) : null, rec.createdAt, rec.expiresAt],
      );
    },
    async getPendingDeviceCode(userCode) {
      const { rows } = await pool.query(
        "select * from device_codes where user_code = $1 and status = 'pending' and expires_at > now()", [userCode],
      );
      return rows[0] ? deviceCodeFromRow(rows[0]) : null;
    },
    async settleDeviceCode(userCode, status, userPayload) {
      const { rowCount } = await pool.query(
        `update device_codes set status = $2, user_payload = coalesce($3::jsonb, user_payload)
         where user_code = $1 and status = 'pending' and expires_at > now()`,
        [userCode, status, userPayload ? JSON.stringify(userPayload) : null],
      );
      return (rowCount ?? 0) > 0;
    },
    async claimDeviceCode(deviceCode) {
      const { rows: pending } = await pool.query(
        "select status from device_codes where device_code = $1 and expires_at > now()", [deviceCode],
      );
      if (!pending[0]) return { status: 'expired' };
      if (pending[0].status === 'pending') return { status: 'pending' };
      const { rows } = await pool.query(
        "delete from device_codes where device_code = $1 and status <> 'pending' returning status, user_payload", [deviceCode],
      );
      const r = rows[0];
      if (!r) return { status: 'expired' }; // a concurrent claim won the single read
      if (r.status === 'approved' && r.user_payload) return { status: 'approved', userPayload: r.user_payload as Record<string, unknown> };
      return { status: 'denied' };
    },
    async listPendingDeviceCodes() {
      const { rows } = await pool.query(
        "select * from device_codes where status = 'pending' and expires_at > now() order by created_at asc",
      );
      return rows.map(deviceCodeFromRow);
    },
    async listAuditBefore(before, limit, filter) {
      const { sql, values } = auditWhere(before, filter);
      values.push(limit);
      const { rows } = await pool.query(`select * from (select * from audit_log ${sql} order by seq desc limit $${values.length}) p order by seq asc`, values);
      return rows.map((r) => ({
        seq: Number(r.seq),
        at: new Date(r.at as string).toISOString(),
        actor: r.actor as string,
        action: r.action as string,
        subject: r.subject as string,
        ...(r.payload ? { payload: r.payload as Record<string, unknown> } : {}),
        prevHash: r.prev_hash as string,
        hash: r.hash as string,
        ...(r.mac ? { mac: r.mac as string } : {}),
      }));
    },
    async countAudit(filter) {
      const { sql, values } = auditWhere(0, filter);
      const { rows } = await pool.query(`select count(*)::int as n from audit_log ${sql}`, values);
      return Number(rows[0]?.n ?? 0);
    },
    async ping() {
      try { await pool.query('select 1'); return true; } catch { return false; }
    },
    async listAudit() {
      const { rows } = await pool.query('select * from audit_log order by seq asc');
      return rows.map((r) => ({
        seq: Number(r.seq),
        at: new Date(r.at as string).toISOString(),
        actor: r.actor as string,
        action: r.action as string,
        subject: r.subject as string,
        ...(r.payload ? { payload: r.payload as Record<string, unknown> } : {}),
        prevHash: r.prev_hash as string,
        hash: r.hash as string,
        ...(r.mac ? { mac: r.mac as string } : {}),
      }));
    },

    async putEvents(events) {
      for (const e of events) {
        await pool.query(
          'insert into telemetry_events (at, user_id, event, attrs) values ($1, $2, $3, $4::jsonb)',
          [e.at, e.userId ?? null, e.event, JSON.stringify(e.attrs)],
        );
      }
    },
    async listEvents() {
      const { rows } = await pool.query('select at, user_id, event, attrs from telemetry_events order by id asc');
      return rows.map((r) => ({
        event: r.event as string,
        at: new Date(r.at as string).toISOString(),
        ...(r.user_id ? { userId: r.user_id as string } : {}),
        attrs: (r.attrs as Record<string, string>) ?? {},
      })) as StoredEvent[];
    },

    async listMessages() {
      const { rows } = await pool.query('select * from messages');
      return rows.map((r) => ({
        id: r.id as string,
        kind: r.kind as Message['kind'],
        severity: r.severity as Message['severity'],
        audience: r.audience as Message['audience'],
        title: r.title as string,
        ...(r.body ? { body: r.body as string } : {}),
        ...(r.cta ? { cta: r.cta as Message['cta'] } : {}),
        ...(r.data ? { data: r.data as Message['data'] } : {}),
        ...(r.starts_at ? { startsAt: new Date(r.starts_at as string).toISOString() } : {}),
        ...(r.ends_at ? { endsAt: new Date(r.ends_at as string).toISOString() } : {}),
        dismissible: r.dismissible as boolean,
      })) as Message[];
    },
    async putMessage(msg) {
      // Every column the record carries is in the SET list, because the memory
      // driver's `putMessage` is a whole-record replace and the two must agree
      // (tests/store-conformance.ts). `kind`, `cta` and `dismissible` were the
      // three that were not, which a re-put makes visible: a collab invite's
      // `cta.url` is built from `instance.appUrl`, so an instance that moved
      // would keep serving the old link on Postgres and the new one in memory.
      await pool.query(
        `insert into messages (id, kind, severity, audience, title, body, cta, data, starts_at, ends_at, dismissible)
         values ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11)
         on conflict (id) do update set kind = excluded.kind, title = excluded.title, body = excluded.body,
           audience = excluded.audience, severity = excluded.severity, cta = excluded.cta,
           data = excluded.data, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
           dismissible = excluded.dismissible`,
        [msg.id, msg.kind, msg.severity, JSON.stringify(msg.audience), msg.title, msg.body ?? null,
         msg.cta ? JSON.stringify(msg.cta) : null, msg.data ? JSON.stringify(msg.data) : null,
         msg.startsAt ?? null, msg.endsAt ?? null, msg.dismissible ?? true],
      );
    },
    async ackMessage(messageId, userId) {
      await pool.query(
        `insert into message_acks (message_id, user_id)
         select $1, $2 where exists (select 1 from messages where id = $1) and exists (select 1 from users where id = $2)
         on conflict do nothing`,
        [messageId, userId],
      );
    },
    async clearAck(messageId, userId) {
      await pool.query('delete from message_acks where message_id = $1 and user_id = $2', [messageId, userId]);
    },
    async acksFor(userId) {
      const { rows } = await pool.query('select message_id from message_acks where user_id = $1', [userId]);
      return new Set(rows.map((r) => r.message_id as string));
    },
    async ackCounts() {
      const { rows } = await pool.query('select message_id, count(*) as n from message_acks group by message_id');
      return new Map(rows.map((r) => [r.message_id as string, Number(r.n)]));
    },

    async recordClient(info: ClientInfo) {
      await pool.query(
        `insert into fleet_clients (bucket, info, count) values ($1, $2::jsonb, 1)
         on conflict (bucket) do update set count = fleet_clients.count + 1, last_seen_at = now()`,
        [clientBucket(info), JSON.stringify(info)],
      );
    },
    async fleetSummary() {
      const { rows } = await pool.query('select * from fleet_clients order by count desc');
      return rows.map((r) => ({
        bucket: r.bucket as string,
        info: r.info as ClientInfo,
        count: Number(r.count),
        lastSeenAt: new Date(r.last_seen_at as string).toISOString(),
      })) as FleetRow[];
    },
    // The install registry (plans/34 wave 3). `name` deliberately survives the
    // device's own refresh - the operator set it, the device did not.
    async upsertInstall(installId, info, userId) {
      await pool.query(
        `insert into fleet_installs (install_id, info, user_id_last_seen) values ($1, $2::jsonb, $3)
         on conflict (install_id) do update set info = $2::jsonb, user_id_last_seen = $3, last_seen_at = now()`,
        [installId, JSON.stringify(info), userId],
      );
    },
    async listInstalls() {
      const { rows } = await pool.query('select * from fleet_installs order by last_seen_at desc');
      return rows.map((r) => installRow(r));
    },
    async renameInstall(installId, name) {
      const { rows } = await pool.query(
        'update fleet_installs set name = $2 where install_id = $1 returning *',
        [installId, name],
      );
      return rows[0] ? installRow(rows[0]) : null;
    },
    async forgetInstall(installId) {
      await pool.query('delete from fleet_installs where install_id = $1', [installId]);
    },

    // Chains + approvals ride as jsonb docs; scalar columns are lifted out only
    // for the cheap inbox/mine query paths (created_by, state). eligibleGroups
    // is applied in JS through the same engine predicate the memory driver uses.
    async putChain(chain) {
      await pool.query(
        `insert into chains (id, name, spec) values ($1, $2, $3::jsonb)
         on conflict (id) do update set name = excluded.name, spec = excluded.spec`,
        [chain.id, chain.name, JSON.stringify(chain)],
      );
    },
    async getChain(id) {
      const { rows } = await pool.query('select spec from chains where id = $1', [id]);
      return rows[0] ? (rows[0].spec as Chain) : null;
    },
    async listChains() {
      const { rows } = await pool.query('select spec from chains order by id');
      return rows.map((r) => r.spec as Chain);
    },
    async deleteChain(id) {
      await pool.query('delete from chains where id = $1', [id]);
    },
    async putApproval(approval) {
      await pool.query(
        `insert into approvals (id, state, step_index, created_by, created_at, doc)
         values ($1, $2, $3, $4, $5, $6::jsonb)
         on conflict (id) do update set state = excluded.state, step_index = excluded.step_index, doc = excluded.doc`,
        [approval.id, approval.state, approval.stepIndex, approval.createdBy, approval.createdAt, JSON.stringify(approval)],
      );
    },
    async casApproval(next, expectedRevision) {
      if (next.revision !== expectedRevision + 1) throw new TypeError('approval-revision');
      // One statement: a second writer from the same read waits on the row
      // lock, then finds the revision moved and matches nothing.
      const result = await pool.query(
        `update approvals set state = $2, step_index = $3, doc = $4::jsonb
         where id = $1 and coalesce((doc->>'revision')::integer, 0) = $5`,
        [next.id, next.state, next.stepIndex, JSON.stringify(next), expectedRevision],
      );
      return result.rowCount === 1;
    },
    async getApproval(id) {
      const { rows } = await pool.query('select doc from approvals where id = $1', [id]);
      return rows[0] ? (rows[0].doc as Approval) : null;
    },
    async listApprovals(filter) {
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (filter?.createdBy) addClause(clauses, values, 'created_by', filter.createdBy);
      if (filter?.state) addClause(clauses, values, 'state', filter.state);
      const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
      const { rows } = await pool.query(`select doc from approvals ${where} order by created_at desc`, values);
      let out = rows.map((r) => r.doc as Approval);
      if (filter?.eligibleGroups) {
        const groups = filter.eligibleGroups;
        out = out.filter((a) => eligibleForCurrentStep(a, groups));
      }
      return out;
    },
    async listExportReviewsForInputs(key) {
      const { rows } = await pool.query(
        `select doc from approvals
         where doc->'exportReview'->>'inputsDigest' = $1 and doc->'exportReview'->>'toolId' = $2 and doc->'exportReview'->>'format' = $3
         order by (state = 'approved') desc, created_at desc limit 20`,
        [key.inputsDigest, key.toolId, key.format],
      );
      return rows.map((r) => r.doc as Approval);
    },

    async putLifecycle(row) {
      await pool.query(
        `insert into catalog_lifecycle (asset_id, valid_from, valid_until, revoked_at, on_expiry, hold)
         values ($1, $2, $3, $4, $5, $6::jsonb)
         on conflict (asset_id) do update set valid_from = excluded.valid_from, valid_until = excluded.valid_until,
           revoked_at = excluded.revoked_at, on_expiry = excluded.on_expiry, hold = excluded.hold`,
        [row.assetId, row.validFrom ?? null, row.validUntil ?? null, row.revokedAt ?? null, row.onExpiry, row.hold ? JSON.stringify(row.hold) : null],
      );
    },
    async getLifecycle(assetId) {
      const { rows } = await pool.query('select * from catalog_lifecycle where asset_id = $1', [assetId]);
      return rows[0] ? lifecycleFromRow(rows[0]) : null;
    },
    async listLifecycle() {
      const { rows } = await pool.query('select * from catalog_lifecycle');
      return rows.map(lifecycleFromRow);
    },
    async deleteLifecycle(assetId) {
      await pool.query('delete from catalog_lifecycle where asset_id = $1', [assetId]);
    },
    async putCredential(row) {
      await pool.query(
        `insert into catalog_credentials (asset_id, status, container, sniffed_at, source_updated_at)
         values ($1, $2, $3, $4, $5)
         on conflict (asset_id) do update set status = excluded.status, container = excluded.container,
           sniffed_at = excluded.sniffed_at, source_updated_at = excluded.source_updated_at`,
        [row.assetId, row.status, row.container ?? null, row.sniffedAt, row.sourceUpdatedAt ?? null],
      );
    },
    async getCredential(assetId) {
      const { rows } = await pool.query('select * from catalog_credentials where asset_id = $1', [assetId]);
      return rows[0] ? credentialFromRow(rows[0]) : null;
    },
    async listCredentials() {
      const { rows } = await pool.query('select * from catalog_credentials');
      return rows.map(credentialFromRow);
    },
    async deleteCredential(assetId) {
      await pool.query('delete from catalog_credentials where asset_id = $1', [assetId]);
    },

    async claimCatalogSubmission(key) {
      const client = await submissionPool.connect();
      try {
        await client.query('begin');
        const { rows } = await client.query('select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as acquired', [`catalog-submit:${key}`]);
        if (!rows[0]?.acquired) { await client.query('rollback'); client.release(); return null; }
      } catch (error) { client.release(true); throw error; }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try { await client.query('rollback'); }
        finally { client.release(true); }
      };
    },
    async putInstanceAsset(rec) {
      await pool.query(
        `insert into instance_assets (id, record) values ($1, $2::jsonb)
         on conflict (id) do update set record = excluded.record`,
        [rec.id, JSON.stringify(rec)],
      );
    },
    async getInstanceAsset(id) {
      const { rows } = await pool.query('select record from instance_assets where id = $1', [id]);
      return rows[0] ? (rows[0].record as InstanceAssetRecord) : null;
    },
    async listInstanceAssets() {
      const { rows } = await pool.query('select record from instance_assets');
      return rows.map((r) => r.record as InstanceAssetRecord);
    },
    async deleteInstanceAsset(id) {
      await pool.query('delete from instance_assets where id = $1', [id]);
    },
    async putAlias(fromId, toId) {
      await pool.query(
        'insert into catalog_aliases (from_id, to_id) values ($1, $2) on conflict (from_id) do update set to_id = excluded.to_id',
        [fromId, toId],
      );
    },
    async getAlias(fromId) {
      const { rows } = await pool.query('select to_id from catalog_aliases where from_id = $1', [fromId]);
      return rows[0] ? (rows[0].to_id as string) : null;
    },
    async listAliases() {
      const { rows } = await pool.query('select from_id, to_id from catalog_aliases');
      return rows.map((r) => ({ fromId: r.from_id as string, toId: r.to_id as string }));
    },

    // Org-defined asset metadata (migrations/0018). Definitions come from the
    // policy document, values are an overlay keyed by catalog asset id - and
    // that id may name a pack file or a federated asset, so neither table
    // carries a foreign key into instance_assets.
    async listCatalogFields() {
      const { rows } = await pool.query('select def from catalog_field_defs order by id asc');
      return rows.map((r) => r.def as CatalogFieldDef);
    },
    async putCatalogField(def) {
      await pool.query(
        `insert into catalog_field_defs (id, def) values ($1, $2::jsonb)
         on conflict (id) do update set def = excluded.def`,
        [def.id, JSON.stringify(def)],
      );
    },
    async deleteCatalogField(id) {
      await pool.query('delete from catalog_field_defs where id = $1', [id]);
    },
    // Hidden tags (migrations/0065): one row per scope, the rule as jsonb.
    async listCatalogTagRules() {
      const { rows } = await pool.query('select rule from catalog_tag_rules order by scope asc');
      return rows.map((r) => r.rule as CatalogTagRule);
    },
    async putCatalogTagRule(rule) {
      await pool.query(
        `insert into catalog_tag_rules (scope, rule, updated_at) values ($1, $2::jsonb, now())
         on conflict (scope) do update set rule = excluded.rule, updated_at = now()`,
        [rule.scope, JSON.stringify(rule)],
      );
    },
    async deleteCatalogTagRule(scope) {
      await pool.query('delete from catalog_tag_rules where scope = $1', [scope]);
    },
    async getFirstExperience() {
      const { rows } = await pool.query('select policy from first_experience_policy where scope = $1', ['*']);
      return rows[0] ? (rows[0].policy as FirstExperiencePolicy) : null;
    },
    async putFirstExperience(policy) {
      await pool.query(
        `insert into first_experience_policy (scope, policy, updated_at) values ('*', $1::jsonb, now())
         on conflict (scope) do update set policy = excluded.policy, updated_at = now()`,
        [JSON.stringify(policy)],
      );
    },
    async deleteFirstExperience() {
      await pool.query('delete from first_experience_policy where scope = $1', ['*']);
    },
    async getAssetMeta(assetId) {
      const { rows } = await pool.query('select record from catalog_asset_meta where asset_id = $1', [assetId]);
      return rows[0] ? (rows[0].record as AssetMetaRecord) : null;
    },
    async putAssetMeta(rec) {
      await pool.query(
        `insert into catalog_asset_meta (asset_id, record, updated_at) values ($1, $2::jsonb, now())
         on conflict (asset_id) do update set record = excluded.record, updated_at = now()`,
        [rec.assetId, JSON.stringify(rec)],
      );
    },
    async listAssetMeta() {
      const { rows } = await pool.query('select record from catalog_asset_meta');
      return rows.map((r) => r.record as AssetMetaRecord);
    },
    async deleteAssetMeta(assetId) {
      await pool.query('delete from catalog_asset_meta where asset_id = $1', [assetId]);
    },

    // Collections (migrations/0019). The record rides whole as jsonb because
    // the MEMBER ORDER is the curator's and half of what a collection is; a
    // join table would sort it away and could not reference a pack or federated
    // id in the first place.
    async listCollections() {
      const { rows } = await pool.query('select record from catalog_collections');
      return sortCollections(rows.map((r) => r.record as CollectionRecord));
    },
    async getCollection(id) {
      const { rows } = await pool.query('select record from catalog_collections where id = $1', [id]);
      return rows[0] ? (rows[0].record as CollectionRecord) : null;
    },
    async putCollection(rec) {
      await pool.query(
        `insert into catalog_collections (id, record, updated_at) values ($1, $2::jsonb, now())
         on conflict (id) do update set record = excluded.record, updated_at = now()`,
        [rec.id, JSON.stringify(rec)],
      );
    },
    async deleteCollection(id) {
      await pool.query('delete from catalog_collections where id = $1', [id]);
    },

    // Placements (migrations/0111).
    async listPlacements() {
      const { rows } = await pool.query('select record from placements');
      return rows.map((r) => r.record as PlacementRecord);
    },
    async getPlacement(id) {
      const { rows } = await pool.query('select record from placements where id = $1', [id]);
      return rows[0] ? (rows[0].record as PlacementRecord) : null;
    },
    async savePlacement(rec, expected) {
      const values = [rec.id, rec.revision, JSON.stringify(rec)];
      const { rowCount } = expected === null
        ? await pool.query('insert into placements (id, revision, record) values ($1, $2, $3::jsonb) on conflict (id) do nothing', values)
        : await pool.query('update placements set revision = $2, record = $3::jsonb where id = $1 and revision = $4', [...values, expected]);
      return rowCount === 1;
    },
    async addPlacementUse(rows) {
      for (const row of rows) {
        await pool.query(
          `insert into placement_use (placement_id, host, loads, last_at)
           select p.id, case when exists (select 1 from placement_use u where u.placement_id = p.id and u.host = $2)
               or (select count(*) from placement_use u where u.placement_id = p.id) < $5 then $2 else '' end, $3, $4
           from placements p where p.id = $1
           on conflict (placement_id, host) do update
             set loads = placement_use.loads + excluded.loads, last_at = greatest(placement_use.last_at, excluded.last_at)`,
          [row.id, row.host, row.loads, row.at, PLACEMENT_MAX_HOSTS],
        );
      }
    },
    async placementUse() {
      const { rows } = await pool.query('select placement_id, host, loads, last_at from placement_use');
      return summarisePlacementUse(rows.map((r) => ({
        id: r.placement_id as string, host: r.host as string, loads: Number(r.loads), at: new Date(r.last_at as string).toISOString(),
      })));
    },

    // Partner programmes (migrations/0085): one jsonb record per programme.
    async listProgrammes() {
      const { rows } = await pool.query('select record from partner_programmes');
      return sortProgrammes(rows.map((r) => r.record as ProgrammeRecord));
    },
    async getProgramme(id) {
      const { rows } = await pool.query('select record from partner_programmes where id = $1', [id]);
      return rows[0] ? (rows[0].record as ProgrammeRecord) : null;
    },
    async putProgramme(rec) {
      await pool.query(
        `insert into partner_programmes (id, record, updated_at) values ($1, $2::jsonb, now())
         on conflict (id) do update set record = excluded.record, updated_at = now()`,
        [rec.id, JSON.stringify(rec)],
      );
    },
    async deleteProgramme(id) {
      await pool.query('delete from partner_programmes where id = $1', [id]);
    },
    async listCompanies() {
      const { rows } = await pool.query('select record from partner_companies');
      return rows.map((r) => r.record as CompanyRecord).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },
    async putCompany(rec) {
      await pool.query(
        `insert into partner_companies (id, programme_id, record, updated_at) values ($1, $2, $3::jsonb, now())
         on conflict (id) do update set programme_id = excluded.programme_id, record = excluded.record, updated_at = now()`,
        [rec.id, rec.programmeId, JSON.stringify(rec)],
      );
    },
    async deleteCompany(id) {
      await pool.query('delete from partner_companies where id = $1', [id]);
    },
    async listMemberships(person) {
      const { rows } = person
        ? await pool.query("select record from programme_memberships where email=$1 or record->>'userId'=$2 order by programme_id, email", [person.email.toLowerCase(), person.id])
        : await pool.query('select record from programme_memberships order by programme_id, email');
      return rows.map((r) => r.record as MembershipRecord);
    },
    async putMembership(rec) {
      await pool.query(
        `insert into programme_memberships (programme_id, email, record, updated_at) values ($1, $2, $3::jsonb, now())
         on conflict (programme_id, email) do update set record = excluded.record, updated_at = now()`,
        [rec.programmeId, rec.email, JSON.stringify(rec)],
      );
    },
    async listPartnerDomains() {
      const { rows } = await pool.query('select record from partner_domains order by domain');
      return rows.map((r) => r.record as PartnerDomainRecord);
    },
    async putPartnerDomain(rec) {
      await pool.query(
        `insert into partner_domains (domain, record, updated_at) values ($1, $2::jsonb, now())
         on conflict (domain) do update set record = excluded.record, updated_at = now()`,
        [rec.domain, JSON.stringify(rec)],
      );
    },
    async deletePartnerDomain(domain) {
      await pool.query('delete from partner_domains where domain = $1', [domain]);
    },
    async listPartnerFolders() {
      const { rows } = await pool.query('select record from partner_folders order by provider, path, programme_id, company_id');
      return rows.map((r) => r.record as PartnerFolderRecord);
    },
    async putPartnerFolder(rec) {
      await pool.query(
        `insert into partner_folders (provider, path, programme_id, company_id, record, updated_at) values ($1, $2, $3, $4, $5::jsonb, now())
         on conflict (provider, path, programme_id, company_id) do update set record = excluded.record, updated_at = now()`,
        [rec.provider, rec.path, rec.programmeId, rec.companyId ?? '', JSON.stringify(rec)],
      );
    },
    async deletePartnerFolder(key) {
      await pool.query('delete from partner_folders where provider = $1 and path = $2 and programme_id = $3 and company_id = $4',
        [key.provider, key.path, key.programmeId, key.companyId ?? '']);
    },

    // Owner-published marks and licence records (migrations/0096), each kept
    // whole as JSON under its key.
    async listAssetRightsMarks() {
      const { rows } = await pool.query('select record from asset_rights_marks order by scope');
      return rows.map((r) => r.record as AssetRightsMarkRecord);
    },
    async putAssetRightsMark(rec) {
      await pool.query(
        `insert into asset_rights_marks (scope, record, updated_at) values ($1, $2::jsonb, now())
         on conflict (scope) do update set record = excluded.record, updated_at = now()`,
        [rec.scope, JSON.stringify(rec)],
      );
    },
    async withAssetLock(assetId, fn) {
      const client = await assetLockPool.connect();
      try {
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock($1, hashtext($2))', [ASSET_MARK_LOCK_KEY, assetId]);
        try {
          const out = await fn();
          await client.query('commit');
          return out;
        } catch (error) {
          await client.query('rollback').catch(() => undefined);
          throw error;
        }
      } finally { client.release(); }
    },
    async takeAssetRightsMark(scope) {
      const { rows } = await pool.query('delete from asset_rights_marks where scope = $1 returning record', [scope]);
      return (rows[0]?.record as AssetRightsMarkRecord | undefined) ?? null;
    },
    async addAssetRightsMark(rec) {
      const { rowCount } = await pool.query(
        `insert into asset_rights_marks (scope, record, updated_at) values ($1, $2::jsonb, now())
         on conflict (scope) do nothing`,
        [rec.scope, JSON.stringify(rec)],
      );
      return rowCount === 1;
    },
    async deleteAssetRightsMark(scope) {
      await pool.query('delete from asset_rights_marks where scope = $1', [scope]);
    },
    async listAssetLicences() {
      const { rows } = await pool.query('select record from asset_licence_records order by asset_id');
      return rows.map((r) => r.record as AssetLicenceRecord);
    },
    async putAssetLicence(rec) {
      await pool.query(
        `insert into asset_licence_records (asset_id, record, updated_at) values ($1, $2::jsonb, now())
         on conflict (asset_id) do update set record = excluded.record, updated_at = now()`,
        [rec.assetId, JSON.stringify(rec)],
      );
    },
    async deleteAssetLicence(assetId) {
      await pool.query('delete from asset_licence_records where asset_id = $1', [assetId]);
    },
    // Share anyway choices (migrations/0097).
    async listRightsChoices() {
      const { rows } = await pool.query('select record from programme_rights_choices order by asset_id, audience_group');
      return rows.map((r) => r.record as RightsChoiceRecord);
    },
    async putRightsChoice(rec) {
      await pool.query(
        `insert into programme_rights_choices (asset_id, audience_group, programme_id, record, updated_at) values ($1, $2, $3, $4::jsonb, now())
         on conflict (asset_id, audience_group) do update set programme_id = excluded.programme_id, record = excluded.record, updated_at = now()`,
        [rec.assetId, rec.group, rec.programmeId, JSON.stringify(rec)],
      );
    },
    async deleteRightsChoice(key) {
      await pool.query('delete from programme_rights_choices where asset_id = $1 and audience_group = $2', [key.assetId, key.group]);
    },
    // A choice and its audit event commit together, under one lock that every
    // write and withdrawal of choices takes, and the audience is read inside
    // it: an exit or a delete that ended it first refuses the write.
    async putRightsChoicesAudited(records, audience, events) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock($1)', [RIGHTS_CHOICES_LOCK_KEY]);
        const programme = (await client.query('select record from partner_programmes where id = $1', [audience.programmeId])).rows[0]?.record as ProgrammeRecord | undefined;
        const company = audience.companyId
          ? (await client.query('select record from partner_companies where id = $1', [audience.companyId])).rows[0]?.record as CompanyRecord | undefined : undefined;
        const refusal = !programme || programme.createdAt !== audience.programmeCreatedAt
          || (audience.companyId && (!company || company.programmeId !== audience.programmeId || company.createdAt !== audience.companyCreatedAt)) ? 'AUDIENCE_GONE' as const
          : programme.endedAt || company?.endedAt ? 'AUDIENCE_ENDED' as const : null;
        if (refusal) { await client.query('rollback'); return refusal; }
        for (const rec of records) {
          await client.query(
            `insert into programme_rights_choices (asset_id, audience_group, programme_id, record, updated_at) values ($1, $2, $3, $4::jsonb, now())
             on conflict (asset_id, audience_group) do update set programme_id = excluded.programme_id, record = excluded.record, updated_at = now()`,
            [rec.assetId, rec.group, rec.programmeId, JSON.stringify(rec)],
          );
        }
        for (const body of events) await appendAuditInTransaction(client, body);
        await client.query('commit');
        return null;
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async deleteAudienceWithChoices(target, event) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock($1)', [RIGHTS_CHOICES_LOCK_KEY]);
        const pick = 'companyId' in target ? { companyId: target.companyId } : { programmeId: target.programmeId };
        const { rows } = await client.query('select record from programme_rights_choices order by asset_id, audience_group');
        const gone = rows.map((r) => r.record as RightsChoiceRecord).filter((c) => rightsChoicePicked(c, pick));
        for (const c of gone) {
          await client.query('delete from programme_rights_choices where asset_id = $1 and audience_group = $2', [c.assetId, c.group]);
          await appendAuditInTransaction(client, event(c));
        }
        if ('companyId' in target) await client.query('delete from partner_companies where id = $1', [target.companyId]);
        else await client.query('delete from partner_programmes where id = $1', [target.programmeId]);
        await client.query('commit');
        return gone;
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async withdrawRightsChoicesAudited(pick, event) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock($1)', [RIGHTS_CHOICES_LOCK_KEY]);
        const { rows } = await client.query('select record from programme_rights_choices order by asset_id, audience_group');
        const gone = rows.map((r) => r.record as RightsChoiceRecord).filter((c) => rightsChoicePicked(c, pick));
        for (const c of gone) {
          await client.query('delete from programme_rights_choices where asset_id = $1 and audience_group = $2', [c.assetId, c.group]);
          await appendAuditInTransaction(client, event(c));
        }
        await client.query('commit');
        return gone;
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    // Defaults an instance decides once (migrations/0098): insert once, never update.
    async getInstanceDefault(key) {
      const { rows } = await pool.query('select record from instance_defaults where key = $1', [key]);
      return rows[0] ? rows[0].record as InstanceDefaultRecord : null;
    },
    async recordInstanceDefault(rec) {
      await pool.query('insert into instance_defaults (key, record) values ($1, $2::jsonb) on conflict (key) do nothing', [rec.key, JSON.stringify(rec)]);
      const { rows } = await pool.query('select record from instance_defaults where key = $1', [rec.key]);
      return rows[0]!.record as InstanceDefaultRecord;
    },
    async hasAccounts() {
      // A person, or a stored service token: service principals have no users row.
      const { rows } = await pool.query('select (exists (select 1 from users) or exists (select 1 from api_tokens)) as found');
      return rows[0]?.found === true;
    },
    // Partnership exit receipts (migrations/0093): one jsonb record per exit.
    async activeHolds() {
      const { rows } = await pool.query('select scope from partner_containment where active order by seq');
      return rows.map(row => row.scope as HoldScope);
    },
    async containmentHistory() {
      const { rows } = await pool.query('select receipt from partner_containment order by seq');
      return rows.map(row => row.receipt as IncidentReceipt);
    },
    async commitContainment(key, prepare) {
      const client = await pool.connect();
      try {
        // Serialize only containment commands before the first snapshot read.
        // Ordinary MVCC reads cannot block an audit writer deleting an audience.
        for (let attempt = 1; ; attempt++) {
          try {
            await client.query('begin isolation level serializable');
            await client.query('lock table partner_containment in share row exclusive mode');
            const { rows } = await client.query('select request_hash, receipt from partner_containment where command_key=$1', [key]);
            const prior: ContainmentCommand | undefined = rows[0] ? {
              key, requestHash: String(rows[0].request_hash), receipt: rows[0].receipt as IncidentReceipt,
            } : undefined;
            const command = await review.run(client, () => prepare(prior));
            const r = command.receipt;
            if (!prior) {
              if (r.action === 'lift') await client.query('update partner_containment set active=false where incident=$1 and active', [r.incident]);
              await client.query(`insert into partner_containment(command_key,request_hash,incident,scope,active,receipt)
                values($1,$2,$3,$4::jsonb,$5,$6::jsonb)`, [key, command.requestHash, r.incident, JSON.stringify(r.scope), r.action === 'hold', JSON.stringify(r)]);
              await client.query('update users set session_epoch=session_epoch+1 where id=any($1::text[])', [r.endSessions]);
              await client.query('update api_tokens set revoked_at=$2 where id=any($1::text[]) and revoked_at is null', [r.revokedTokens, r.at]);
              await client.query('update links set revoked_at=$2 where id=any($1::text[]) and revoked_at is null', [r.revokedLinks, r.at]);
              await appendAuditInTransaction(client, containmentAudit(r));
            }
            await client.query('commit');
            return r;
          } catch (error) {
            await client.query('rollback');
            // A concurrent audit append can advance the tail after our snapshot
            // but before the advisory lock. Re-read it in a fresh transaction.
            const { code, constraint } = error as { code?: string; constraint?: string };
            const retry = code === '40001' || (code === '23505' && constraint === 'audit_log_pkey');
            if (!retry || attempt >= 3) throw error;
          }
        }
      }
      finally { client.release(); }
    },
    async listProgrammeExits(filter) {
      const where: string[] = [];
      const values: unknown[] = [];
      if (filter?.programmeId) { values.push(filter.programmeId); where.push(`programme_id = $${values.length}`); }
      if (filter?.companyId) { values.push(filter.companyId); where.push(`company_id = $${values.length}`); }
      if (filter?.state) { values.push(filter.state); where.push(`state = $${values.length}`); }
      const { rows } = await pool.query(
        `select record from programme_exits${where.length ? ` where ${where.join(' and ')}` : ''} order by created_at desc, id desc`, values);
      return rows.map((r) => r.record as ProgrammeExitRecord);
    },
    async getProgrammeExit(id) {
      const { rows } = await pool.query('select record from programme_exits where id = $1', [id]);
      return rows[0] ? (rows[0].record as ProgrammeExitRecord) : null;
    },
    async putProgrammeExit(rec) {
      await pool.query(
        `insert into programme_exits (id, programme_id, company_id, state, record, created_at, updated_at) values ($1, $2, $3, $4, $5::jsonb, $6, now())
         on conflict (id) do update set programme_id = excluded.programme_id, company_id = excluded.company_id, state = excluded.state,
           record = excluded.record, updated_at = now()`,
        [rec.id, rec.programmeId ?? '', rec.companyId ?? '', rec.state, JSON.stringify(rec), rec.createdAt],
      );
    },
    async replaceProgrammeExit(next, prev) {
      if (next.id !== prev.id) return false;
      // jsonb equality ignores key order, so the record read back compares
      // equal to the one stored.
      const r = await pool.query(
        `update programme_exits set programme_id = $2, company_id = $3, state = $4, record = $5::jsonb, updated_at = now()
         where id = $1 and record = $6::jsonb`,
        [next.id, next.programmeId ?? '', next.companyId ?? '', next.state, JSON.stringify(next), JSON.stringify(prev)],
      );
      return (r.rowCount ?? 0) === 1;
    },
    async deleteProgrammeExits(pick) {
      if (pick.companyId) return (await pool.query('delete from programme_exits where company_id = $1', [pick.companyId])).rowCount ?? 0;
      if (pick.programmeId) return (await pool.query('delete from programme_exits where programme_id = $1', [pick.programmeId])).rowCount ?? 0;
      return 0;
    },

    // Partner company profiles (migrations/0089). The current row and one
    // history row per revision, written together.
    async getCompanyProfile(companyId) {
      const { rows } = await pool.query('select * from partner_company_profiles where company_id = $1', [companyId]);
      return rows[0] ? companyProfileFromRow(rows[0]) : null;
    },
    async listCompanyProfiles() {
      const { rows } = await pool.query('select * from partner_company_profiles order by company_id');
      return rows.map(companyProfileFromRow);
    },
    async saveCompanyProfile(rec, expectRevision) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows } = await client.query('select revision from partner_company_profiles where company_id = $1 for update', [rec.companyId]);
        if (Number(rows[0]?.revision ?? 0) !== expectRevision) { await client.query('rollback'); return false; }
        await client.query(
          `insert into partner_company_profiles (company_id, revision, profile, updated_by, updated_at) values ($1, $2, $3::jsonb, $4, $5)
           on conflict (company_id) do update set revision = excluded.revision, profile = excluded.profile, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
          [rec.companyId, rec.revision, JSON.stringify(rec.profile), rec.updatedBy, rec.updatedAt],
        );
        await client.query(
          'insert into partner_company_profile_history (company_id, revision, profile, updated_by, updated_at) values ($1, $2, $3::jsonb, $4, $5)',
          [rec.companyId, rec.revision, JSON.stringify(rec.profile), rec.updatedBy, rec.updatedAt],
        );
        await client.query('commit');
        return true;
      } catch (error) {
        await client.query('rollback');
        // Two first saves at once: the loser's history insert collides.
        if ((error as { code?: string }).code === '23505') return false;
        throw error;
      } finally { client.release(); }
    },
    async putCompanyProfileSettings(companyId, settings) {
      await pool.query(
        `insert into partner_company_profiles (company_id, revision, profile, settings, updated_by) values ($1, 0, '{}'::jsonb, $2::jsonb, '')
         on conflict (company_id) do update set settings = excluded.settings`,
        [companyId, JSON.stringify(settings)],
      );
    },
    async putCompanyKit(companyId, kit, expectAssetId) {
      await pool.query(
        `insert into partner_company_profiles (company_id, revision, profile, updated_by) values ($1, 0, '{}'::jsonb, '')
         on conflict (company_id) do nothing`, [companyId],
      );
      const result = await pool.query(
        `update partner_company_profiles set kit = $2::jsonb
         where company_id = $1 and (kit->>'assetId') is not distinct from $3 returning company_id`,
        [companyId, kit ? JSON.stringify(kit) : null, expectAssetId],
      );
      return result.rows.length > 0;
    },
    async getCompanyProfileRevision(companyId, revision) {
      const { rows } = await pool.query('select * from partner_company_profile_history where company_id = $1 and revision = $2', [companyId, revision]);
      return rows[0] ? companyProfileRevisionFromRow(rows[0]) : null;
    },
    async listCompanyProfileHistory(companyId) {
      const { rows } = await pool.query('select * from partner_company_profile_history where company_id = $1 order by revision', [companyId]);
      return rows.map(companyProfileRevisionFromRow);
    },
    async deleteCompanyProfile(companyId) {
      await pool.query('delete from partner_company_profile_history where company_id = $1', [companyId]);
      await pool.query('delete from partner_company_profiles where company_id = $1', [companyId]);
    },

    // Instance asset versions (migrations/0020). Immutable snapshots keyed
    // (asset_id, version); the head is `headVersion` on the instance-asset
    // record, so nothing here has to be flipped when the served version moves.
    async listAssetVersions(assetId) {
      const { rows } = await pool.query(
        'select record from catalog_asset_versions where asset_id = $1 order by version asc', [assetId],
      );
      return rows.map((r) => r.record as AssetVersionRecord);
    },
    async getAssetVersion(assetId, version) {
      const { rows } = await pool.query(
        'select record from catalog_asset_versions where asset_id = $1 and version = $2', [assetId, version],
      );
      return rows[0] ? (rows[0].record as AssetVersionRecord) : null;
    },
    async putAssetVersion(rec) {
      await pool.query(
        `insert into catalog_asset_versions (asset_id, version, record) values ($1, $2, $3::jsonb)
         on conflict (asset_id, version) do update set record = excluded.record`,
        [rec.assetId, rec.version, JSON.stringify(rec)],
      );
    },
    async deleteAssetVersion(assetId, version) {
      await pool.query('delete from catalog_asset_versions where asset_id = $1 and version = $2', [assetId, version]);
    },

    // Submit quota (migrations/0017). The add is a single upsert-increment so
    // concurrent submissions serialize on the row rather than on a read the
    // application did earlier.
    async addSubmitQuota(scope, bytes, count) {
      const { rows } = await pool.query(
        `insert into catalog_submit_quota (scope, bytes, count, updated_at) values ($1, $2, $3, now())
         on conflict (scope) do update set bytes = catalog_submit_quota.bytes + excluded.bytes,
           count = catalog_submit_quota.count + excluded.count, updated_at = now()
         returning scope, bytes, count, updated_at`,
        [scope, bytes, count],
      );
      return submitQuotaFromRow(rows[0] as Record<string, unknown>);
    },
    async getSubmitQuota(scope) {
      const { rows } = await pool.query('select scope, bytes, count, updated_at from catalog_submit_quota where scope = $1', [scope]);
      return rows[0] ? submitQuotaFromRow(rows[0]) : null;
    },
    async listSubmitQuota() {
      const { rows } = await pool.query('select scope, bytes, count, updated_at from catalog_submit_quota');
      return rows.map(submitQuotaFromRow);
    },

    // catalog providers (migrations/0005_catalog_providers.sql). putProvider
    // touches config columns only; credential_* and state columns have their
    // own methods so the paths can't clobber each other.
    async listProviders(options) {
      const columns = options?.includeFragment === false ? providerMetadataColumns : '*';
      const { rows } = await pool.query(`select ${columns} from catalog_providers order by created_at asc`);
      return rows.map(providerFromRow);
    },
    async getProvider(id, options) {
      const columns = options?.includeFragment === false ? providerMetadataColumns : '*';
      const { rows } = await pool.query(`select ${columns} from catalog_providers where id = $1`, [id]);
      return rows[0] ? providerFromRow(rows[0]) : null;
    },
    async putProvider(rec) {
      await pool.query(
        `insert into catalog_providers (id, kind, label, managed_by, enabled, options, mapping, exposure, sync, created_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12)
         on conflict (id) do update set
           kind = excluded.kind, label = excluded.label, managed_by = excluded.managed_by,
           enabled = excluded.enabled, options = excluded.options, mapping = excluded.mapping,
           exposure = excluded.exposure, sync = excluded.sync, updated_at = excluded.updated_at`,
        [rec.id, rec.kind, rec.label, rec.managedBy, rec.enabled,
         JSON.stringify(rec.options), JSON.stringify(rec.mapping), JSON.stringify(rec.exposure),
         JSON.stringify(rec.sync), rec.createdBy ?? null, rec.createdAt, rec.updatedAt],
      );
    },
    async deleteProvider(id) {
      await pool.query('delete from catalog_providers where id = $1', [id]);
    },
    async putProviderCredential(id, cred) {
      await pool.query(
        `update catalog_providers set credential_ciphertext = $2, credential_fingerprint = $3, credential_updated_at = $4,
           credential_expires_at = $5
         where id = $1`,
        cred
          ? [id, Buffer.from(cred.ciphertext), cred.fingerprint, cred.updatedAt, cred.expiresAt ?? null]
          : [id, null, null, null, null],
      );
    },
    async putProviderState(id, state) {
      await pool.query(
        `update catalog_providers set last_sync_at = $2, last_error = $3, asset_count = $4, index_json = $5::jsonb
         where id = $1`,
        [id, state.lastSyncAt ?? null, state.lastError ?? null, state.assetCount,
         state.fragment ? JSON.stringify(state.fragment) : null],
      );
    },

    // projects + sessions (migrations/0004_sessions.sql)
    async putProject(project) {
      await pool.query(
        `insert into projects (id, name, visibility, owner_id, created_at, archived_at, updated_at, updated_by, sharing)
         values ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9::jsonb)
         on conflict (id) do update set
           name = excluded.name, visibility = excluded.visibility,
           owner_id = excluded.owner_id, archived_at = excluded.archived_at,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by, sharing = excluded.sharing`,
        [project.id, project.name, JSON.stringify(project.visibility), project.ownerId,
         project.createdAt, project.archivedAt ?? null, project.updatedAt ?? null, project.updatedBy ?? null,
         project.sharing ? JSON.stringify(project.sharing) : null],
      );
    },
    async getProject(id) {
      const { rows } = await pool.query('select * from projects where id = $1', [id]);
      return rows[0] ? projectFromRow(rows[0]) : null;
    },
    async listProjects() {
      const { rows } = await pool.query('select * from projects order by created_at desc');
      return rows.map(projectFromRow);
    },
    async observeProjectTransferMetadata(projectId, limits) {
      const bounds = validateProjectTransferMetadataLimits(limits);
      // Separate limited SELECTs deliberately make no snapshot-consistency
      // promise. Do not load session meta, asset configuration or part bodies.
      const [sessions, files, folders, members, links] = await Promise.all([
        pool.query(`select id, project_id, tool_id, tool_version, rev, updated_at from sessions
          where project_id=$1 and deleted_at is null order by id collate "C" limit $2`, [projectId, bounds.sessions + 1]),
        pool.query(`select id, project_id, size, checksum, content_type, jsonb_array_length(parts) as part_count from project_files
          where project_id=$1 and ready order by id collate "C" limit $2`, [projectId, bounds.files + 1]),
        pool.query(`select id, project_id, parent_id from project_folders
          where project_id=$1 order by id collate "C" limit $2`, [projectId, bounds.folders + 1]),
        pool.query(`select project_id, user_id, role, expires_at from project_members
          where project_id=$1 order by user_id collate "C" limit $2`, [projectId, bounds.members + 1]),
        pool.query(`select folder_id, kind, ref from project_folder_items
          where project_id=$1 order by folder_id collate "C", kind collate "C", ref collate "C" limit $2`, [projectId, bounds.sessions + bounds.files + 1]),
      ]);
      const observed: ProjectTransferMetadata = {
        sessions: sessions.rows.map(row => ({ id: row.id as string, projectId: row.project_id as string, toolId: row.tool_id as string,
          toolVersion: row.tool_version as string, rev: Number(row.rev), updatedAt: new Date(row.updated_at as string).toISOString() })),
        files: files.rows.map(row => ({ id: row.id as string, projectId: row.project_id as string, size: Number(row.size),
          checksum: row.checksum as string, contentType: row.content_type as string, partCount: Number(row.part_count) })),
        folders: folders.rows.map(row => ({ id: row.id as string, projectId: row.project_id as string, parentId: row.parent_id as string | null, items: [] })),
        members: members.rows.map(row => ({ projectId: row.project_id as string, userId: row.user_id as string, role: row.role as ProjectMemberRole,
          ...(row.expires_at ? { expiresAt: new Date(row.expires_at as string).toISOString() } : {}) })),
        folderLinksTruncated: links.rows.length > bounds.sessions + bounds.files,
      };
      const byId = new Map(observed.folders.map(row => [row.id, row]));
      for (const row of links.rows.slice(0, bounds.sessions + bounds.files)) {
        byId.get(row.folder_id as string)?.items.push({ kind: row.kind as 'session' | 'file', ref: row.ref as string });
      }
      return observed;
    },
    async putProjectFolder(folder) {
      const result = await pool.query(`insert into project_folders (id,project_id,parent_id,name,created_at,created_by)
        values ($1,$2,$3,$4,$5,$6) on conflict (id) do update set name=excluded.name
        where project_folders.project_id=excluded.project_id and project_folders.parent_id is not distinct from excluded.parent_id`,
        [folder.id, folder.projectId, folder.parentId, folder.name, folder.createdAt, folder.createdBy]);
      if (!result.rowCount) throw new Error('Invalid folder project or parent');
    },
    async listProjectFolders(projectId) {
      const { rows } = await pool.query(`select f.*,coalesce(jsonb_agg(jsonb_build_object('kind',i.kind,'ref',i.ref))
        filter (where i.ref is not null),'[]'::jsonb) as items from project_folders f
        left join project_folder_items i on i.folder_id=f.id and i.project_id=f.project_id
        where f.project_id=$1 group by f.id order by f.created_at,f.id`, [projectId]);
      return rows.map(r => ({ id: r.id, projectId: r.project_id, parentId: r.parent_id, name: r.name,
        createdAt: new Date(r.created_at as string).toISOString(), createdBy: r.created_by, items: r.items } as ProjectFolderRecord));
    },
    async assignProjectFolderItem(projectId, folderId, kind, ref) {
      if (folderId) await pool.query(`insert into project_folder_items (project_id,folder_id,kind,ref) values ($1,$2,$3,$4)
        on conflict (project_id,kind,ref) do update set folder_id=excluded.folder_id`, [projectId, folderId, kind, ref]);
      else await pool.query('delete from project_folder_items where project_id=$1 and kind=$2 and ref=$3', [projectId, kind, ref]);
    },
    async moveProjectFolder(projectId, folderId, parentId) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select id from projects where id=$1 for update', [projectId]);
        const { rows } = await client.query('select id,parent_id from project_folders where project_id=$1 for update', [projectId]);
        const folders = new Map<string, string | null>(rows.map(r => [String(r.id), r.parent_id as string | null]));
        if (!folders.has(folderId)) { await client.query('rollback'); return 'missing'; }
        const seen = new Set([folderId]); let next = parentId;
        while (next) {
          if (seen.has(next) || !folders.has(next)) { await client.query('rollback'); return 'invalid'; }
          seen.add(next); next = folders.get(next) ?? null;
        }
        await client.query('update project_folders set parent_id=$3 where project_id=$1 and id=$2', [projectId, folderId, parentId]);
        await client.query('commit'); return 'moved';
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async deleteProjectFolder(projectId, folderId) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select id from projects where id=$1 for update', [projectId]);
        const found = await client.query('select parent_id from project_folders where project_id=$1 and id=$2 for update', [projectId, folderId]);
        if (!found.rows.length) { await client.query('rollback'); return false; }
        const parentId = found.rows[0]!.parent_id;
        if (parentId) await client.query('update project_folder_items set folder_id=$3 where project_id=$1 and folder_id=$2', [projectId, folderId, parentId]);
        else await client.query('delete from project_folder_items where project_id=$1 and folder_id=$2', [projectId, folderId]);
        await client.query('update project_folders set parent_id=$3 where project_id=$1 and parent_id=$2', [projectId, folderId, parentId]);
        await client.query('delete from project_folders where project_id=$1 and id=$2', [projectId, folderId]);
        await client.query('commit'); return true;
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    // Budgets count ready files and unfinished uploads that have not expired
    // (`ready or expires_at > now()`), the same rule as the memory store.
    async reserveProjectFile(file, limits) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        // One lock for every reservation: the instance budget spans projects,
        // and a per-project row lock would let two projects both pass it.
        await client.query('select pg_advisory_xact_lock($1)', [PROJECT_FILES_LOCK_KEY]);
        const project = await client.query('select id from projects where id = $1', [file.projectId]);
        if (!project.rows.length) { await client.query('rollback'); return 'refused'; }
        const { rows } = await client.query(
          `select coalesce(sum(size + $3) filter (where project_id = $1), 0) as project_used, coalesce(sum(size + $3), 0) as instance_used,
             count(*) filter (where not ready and created_by = $2) as pending,
             coalesce(sum(size) filter (where not ready and created_by = $2), 0) as pending_bytes
           from project_files where ready or expires_at > now()`, [file.projectId, file.createdBy, PROJECT_FILE_OVERHEAD_BYTES]);
        const row = rows[0]!;
        const charge = file.size + PROJECT_FILE_OVERHEAD_BYTES;
        const refusal = Number(row.pending) >= limits.maxPending || Number(row.pending_bytes) + file.size > limits.maxPendingBytes ? 'pending'
          : Number(row.project_used) + charge > limits.projectBudgetBytes ? 'project-budget'
          : Number(row.instance_used) + charge > limits.instanceBudgetBytes ? 'instance-budget' : null;
        if (refusal) { await client.query('rollback'); return refusal; }
        const inserted = await client.query(
          `insert into project_files (id, project_id, name, size, checksum, content_type, parts, asset, created_by, created_at, expires_at, ready)
           values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,false) on conflict (id) do nothing returning id`,
          [file.id, file.projectId, file.name, file.size, file.checksum, file.contentType,
           JSON.stringify(file.parts), JSON.stringify(file.asset), file.createdBy, file.createdAt, file.expiresAt]);
        await client.query('commit');
        return inserted.rows.length === 1 ? 'reserved' : 'refused';
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async getProjectFile(id) {
      const { rows } = await pool.query('select * from project_files where id = $1', [id]);
      return rows[0] ? projectFileFromRow(rows[0]) : null;
    },
    async listProjectFiles(projectId) {
      const { rows } = await pool.query('select * from project_files where project_id = $1 and ready order by created_at desc, id collate "C"', [projectId]);
      return rows.map(projectFileFromRow);
    },
    async listUnfinishedProjectFiles(filter, limit) {
      const { rows } = await pool.query(
        `select * from project_files where not ready and ($1::text is null or created_by = $1)
           and ($2::timestamptz is null or expires_at <= $2) and ($4::text is null or project_id = $4)
           and ($5::timestamptz is null or expires_at > $5) order by expires_at, id collate "C" limit $3`,
        [filter.createdBy ?? null, filter.expiredBy ?? null, limit, filter.projectId ?? null, filter.activeAt ?? null]);
      return rows.map(projectFileFromRow);
    },
    async projectFileUsage(projectId) {
      const { rows } = await pool.query(
        `select coalesce(sum(size + $2) filter (where project_id = $1), 0) as project_used, coalesce(sum(size + $2), 0) as instance_used
           from project_files where ready or expires_at > now()`, [projectId, PROJECT_FILE_OVERHEAD_BYTES]);
      return { projectBytes: Number(rows[0]?.project_used ?? 0), instanceBytes: Number(rows[0]?.instance_used ?? 0) };
    },
    async touchProjectFile(id, expiresAt) {
      const { rows } = await pool.query(
        `update project_files set expires_at = case when ready then expires_at else greatest(expires_at, $2::timestamptz) end
           where id = $1 and (ready or expires_at > now()) returning id`, [id, expiresAt]);
      return rows.length === 1;
    },
    async completeProjectFile(id) {
      const { rows } = await pool.query('update project_files set ready = true where id = $1 and (ready or expires_at > now()) returning id', [id]);
      return rows.length === 1;
    },
    async deleteProjectFile(id) {
      const { rowCount } = await pool.query('delete from project_files where id = $1', [id]);
      return (rowCount ?? 0) > 0;
    },
    async renameProjectFile(projectId, id, name) {
      const { rowCount } = await pool.query('update project_files set name = $3 where project_id = $1 and id = $2 and ready = true', [projectId, id, name]);
      return (rowCount ?? 0) === 1;
    },
    async listSessionsUsingProjectFile(projectId, fileId) {
      // The match runs in the database, so no session document leaves it.
      const { rows } = await pool.query(
        `select id, project_id, tool_id, tool_version, meta, created_by, updated_by, rev, updated_at, deleted_at
           from sessions where project_id = $1 and deleted_at is null and strpos(inputs::text, $2) > 0 order by updated_at desc, id collate "C"`,
        [projectId, projectFileAssetId(fileId)]);
      return rows.map((r) => {
        const { inputs: _inputs, ...summary } = sessionFromRow(r);
        return summary;
      });
    },
    async listProjectMembers(projectId) {
      const { rows } = await pool.query(
        'select * from project_members where project_id = $1 order by added_at, user_id', [projectId],
      );
      return rows.map(projectMemberFromRow);
    },
    async getProjectMember(projectId, userId) {
      const { rows } = await pool.query(
        'select * from project_members where project_id = $1 and user_id = $2', [projectId, userId],
      );
      return rows[0] ? projectMemberFromRow(rows[0]) : null;
    },
    async createDocumentAgent(rec) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const creator = await client.query('select id from users where id = $1 and disabled_at is null for update', [rec.createdBy]);
        const session = await client.query('select id from sessions where id = $1 and project_id = $2 and deleted_at is null', [rec.sessionId, rec.projectId]);
        const count = await client.query(`select count(*)::int as n from (
          select id from document_agents where created_by = $1 and revoked_at is null and expires_at > $2
          union all select id from project_agents where created_by = $1 and revoked_at is null and expires_at > $2
          union all select id from account_agents where created_by = $1 and revoked_at is null and expires_at > $2) active`, [rec.createdBy, rec.createdAt]);
        if (rec.userId !== rec.createdBy || !creator.rows.length || !session.rows.length || Number(count.rows[0]?.n) >= 16) { await client.query('rollback'); return false; }
        await client.query(`insert into document_agents (id, session_id, project_id, user_id, created_by, label, role, token_hash, created_at, expires_at)
          values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [rec.id, rec.sessionId, rec.projectId, rec.userId, rec.createdBy, rec.label, rec.role, rec.tokenHash, rec.createdAt, rec.expiresAt]);
        await client.query('commit'); return true;
      } catch (error) { await client.query('rollback'); if ((error as { code?: string }).code === '23505') return false; throw error; }
      finally { client.release(); }
    },
    async getDocumentAgent(id) { const { rows } = await pool.query('select * from document_agents where id = $1', [id]); return rows[0] ? documentAgentFromRow(rows[0]) : null; },
    async findDocumentAgentByHash(hash) { const { rows } = await pool.query('select * from document_agents where token_hash = $1', [hash]); return rows[0] ? documentAgentFromRow(rows[0]) : null; },
    async listDocumentAgents(sessionId) { const { rows } = await pool.query('select * from document_agents where session_id = $1 order by created_at, id', [sessionId]); return rows.map(documentAgentFromRow); },
    async revokeDocumentAgent(id, at) {
      await pool.query('update document_agents set revoked_at = $2 where id = $1 and revoked_at is null', [id, at]);
    },
    async createProjectAgent(rec) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const creator = await client.query('select id from users where id = $1 and disabled_at is null for update', [rec.createdBy]);
        const project = await client.query('select id from projects where id = $1', [rec.projectId]);
        const count = await client.query(`select count(*)::int as n from (
          select id from document_agents where created_by = $1 and revoked_at is null and expires_at > $2
          union all select id from project_agents where created_by = $1 and revoked_at is null and expires_at > $2
          union all select id from account_agents where created_by = $1 and revoked_at is null and expires_at > $2) active`, [rec.createdBy, rec.createdAt]);
        if (rec.userId !== rec.createdBy || !creator.rows.length || !project.rows.length || Number(count.rows[0]?.n) >= 16) { await client.query('rollback'); return false; }
        await client.query(`insert into project_agents (id, project_id, user_id, created_by, label, role, token_hash, created_at, expires_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [rec.id, rec.projectId, rec.userId, rec.createdBy, rec.label, rec.role, rec.tokenHash, rec.createdAt, rec.expiresAt]);
        await client.query('commit'); return true;
      } catch (error) { await client.query('rollback'); if ((error as { code?: string }).code === '23505') return false; throw error; }
      finally { client.release(); }
    },
    async getProjectAgent(id) { const { rows } = await pool.query('select * from project_agents where id = $1', [id]); return rows[0] ? projectAgentFromRow(rows[0]) : null; },
    async findProjectAgentByHash(hash) { const { rows } = await pool.query('select * from project_agents where token_hash = $1', [hash]); return rows[0] ? projectAgentFromRow(rows[0]) : null; },
    async listProjectAgents(projectId) { const { rows } = await pool.query('select * from project_agents where project_id = $1 order by created_at, id', [projectId]); return rows.map(projectAgentFromRow); },
    async revokeProjectAgent(id, at) { await pool.query('update project_agents set revoked_at = $2 where id = $1 and revoked_at is null', [id, at]); },
    async createAccountAgent(rec) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const creator = await client.query('select id from users where id = $1 and disabled_at is null for update', [rec.createdBy]);
        const count = await client.query(`select count(*)::int as n from (
          select id from document_agents where created_by = $1 and revoked_at is null and expires_at > $2
          union all select id from project_agents where created_by = $1 and revoked_at is null and expires_at > $2
          union all select id from account_agents where created_by = $1 and revoked_at is null and expires_at > $2) active`, [rec.createdBy, rec.createdAt]);
        if (rec.userId !== rec.createdBy || !creator.rows.length || Number(count.rows[0]?.n) >= 16) { await client.query('rollback'); return false; }
        await client.query(`insert into account_agents (id, user_id, created_by, label, role, token_hash, created_at, expires_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8)`, [rec.id, rec.userId, rec.createdBy, rec.label, rec.role, rec.tokenHash, rec.createdAt, rec.expiresAt]);
        await client.query('commit'); return true;
      } catch (error) { await client.query('rollback'); if ((error as { code?: string }).code === '23505') return false; throw error; }
      finally { client.release(); }
    },
    async getAccountAgent(id) { const { rows } = await pool.query('select * from account_agents where id = $1', [id]); return rows[0] ? accountAgentFromRow(rows[0]) : null; },
    async findAccountAgentByHash(hash) { const { rows } = await pool.query('select * from account_agents where token_hash = $1', [hash]); return rows[0] ? accountAgentFromRow(rows[0]) : null; },
    async listAccountAgents(userId) { const { rows } = await pool.query('select * from account_agents where created_by = $1 order by created_at, id', [userId]); return rows.map(accountAgentFromRow); },
    async listAllAccountAgents() { const { rows } = await pool.query('select * from account_agents order by created_at, id'); return rows.map(accountAgentFromRow); },
    async revokeAccountAgent(id, at) { await pool.query('update account_agents set revoked_at = $2 where id = $1 and revoked_at is null', [id, at]); },
    async createAgentSession(session, agentId, requestId, digest) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const agent = await client.query(`select a.id from project_agents a join users u on u.id = a.created_by
          where a.id = $1 and a.project_id = $2 and a.created_by = $3 and a.role = 'editor'
          and a.revoked_at is null and a.expires_at > now() and u.disabled_at is null for update of a`, [agentId, session.projectId, session.createdBy]);
        if (!agent.rows.length) { await client.query('rollback'); return 'refused'; }
        const previous = await client.query('select digest, session_id from agent_session_creations where agent_id = $1 and request_id = $2', [agentId, requestId]);
        if (previous.rows[0]) { await client.query('rollback'); return previous.rows[0].digest === digest && previous.rows[0].session_id === session.id ? 'replayed' : 'conflict'; }
        const count = await client.query('select count(*)::int as n from agent_session_creations where agent_id = $1', [agentId]);
        if (Number(count.rows[0]?.n) >= 1000) { await client.query('rollback'); return 'refused'; }
        const inserted = await client.query(`insert into sessions (id, project_id, tool_id, tool_version, inputs, meta, created_by, updated_by, rev, updated_at)
          values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10) on conflict (id) do nothing returning id`,
          [session.id, session.projectId, session.toolId, session.toolVersion, JSON.stringify(session.inputs), JSON.stringify(session.meta), session.createdBy, session.updatedBy, session.rev, session.updatedAt]);
        if (!inserted.rows.length) { await client.query('rollback'); return 'conflict'; }
        await client.query('insert into agent_session_creations (agent_id, request_id, digest, session_id) values ($1,$2,$3,$4)', [agentId, requestId, digest, session.id]);
        await client.query('commit'); return 'created';
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async listUserProjectMemberships(userId) {
      const { rows } = await pool.query('select * from project_members where user_id = $1', [userId]);
      return rows.map(projectMemberFromRow);
    },
    async putProjectMember(rec) {
      await pool.query(
        `insert into project_members (project_id, user_id, role, added_by, added_at, expires_at)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (project_id, user_id) do update set role = excluded.role, expires_at = excluded.expires_at`,
        [rec.projectId, rec.userId, rec.role, rec.addedBy, rec.addedAt, rec.expiresAt ?? null],
      );
    },
    async updateProjectMemberRole(projectId, userId, role) {
      const { rows } = await pool.query(
        'update project_members set role = $3 where project_id = $1 and user_id = $2 returning *', [projectId, userId, role],
      );
      return rows[0] ? projectMemberFromRow(rows[0]) : null;
    },
    async deleteProjectMember(projectId, userId) {
      const { rowCount } = await pool.query(
        'delete from project_members where project_id = $1 and user_id = $2', [projectId, userId],
      );
      return (rowCount ?? 0) > 0;
    },
    async getUsersByIds(ids) {
      const unique = [...new Set(ids)];
      if (!unique.length) return [];
      const { rows } = await pool.query('select * from users where id = any($1::text[])', [unique]);
      return rows.map(userFromRow);
    },
    async getCommentThread(id) {
      const { rows } = await pool.query('select data from canvas_comment_threads where id = $1', [id]);
      return rows[0] ? rows[0].data as CommentThread : null;
    },
    async listCommentThreads(sessionId) {
      const { rows } = await pool.query('select data from canvas_comment_threads where session_id = $1 order by updated_at, id limit $2', [sessionId, COMMENT_THREAD_LIMIT]);
      return rows.map(row => row.data as CommentThread);
    },
    async createCommentThread(thread) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const session = await client.query('select id from sessions where id = $1 and deleted_at is null for update', [thread.sessionId]);
        if (!session.rows.length) { await client.query('rollback'); return 'limit'; }
        const prior = await client.query('select id from canvas_comment_threads where id = $1', [thread.id]);
        if (prior.rows.length) { await client.query('rollback'); return 'exists'; }
        const count = await client.query('select count(*)::int as n from canvas_comment_threads where session_id = $1', [thread.sessionId]);
        if (Number(count.rows[0]?.n) >= COMMENT_THREAD_LIMIT) { await client.query('rollback'); return 'limit'; }
        const result = await client.query('insert into canvas_comment_threads (id, session_id, revision, data, updated_at) values ($1,$2,$3,$4::jsonb,$5) on conflict (id) do nothing',
          [thread.id, thread.sessionId, thread.revision, JSON.stringify(thread), thread.updatedAt]);
        await client.query('commit'); return result.rowCount ? 'created' : 'exists';
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async casCommentThread(thread, expectedRevision) {
      const result = await pool.query(`update canvas_comment_threads set revision = $3, data = $4::jsonb, updated_at = $5
        where id = $1 and session_id = $2 and revision = $6
        and exists (select 1 from sessions where id = $2 and deleted_at is null)`,
        [thread.id, thread.sessionId, thread.revision, JSON.stringify(thread), thread.updatedAt, expectedRevision]);
      return result.rowCount === 1;
    },
    async getCommentThreadsByIds(ids) {
      const unique = [...new Set(ids)];
      if (!unique.length) return [];
      const { rows } = await pool.query('select id, data from canvas_comment_threads where id = any($1::text[])', [unique]);
      const byId = new Map(rows.map((row) => [row.id as string, row.data as CommentThread]));
      return unique.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
    },
    async readCommentState(userId, sessionId) {
      const now = new Date().toISOString();
      await pool.query(`insert into canvas_comment_read_floors (user_id, session_id, floor_at)
        select $1::text, $2::text, $3::timestamptz
         where exists (select 1 from users where id = $1) and exists (select 1 from sessions where id = $2)
        on conflict (user_id, session_id) do nothing`, [userId, sessionId, now]);
      const [floor, reads] = await Promise.all([
        pool.query('select floor_at from canvas_comment_read_floors where user_id = $1 and session_id = $2', [userId, sessionId]),
        pool.query('select thread_id, read_at from canvas_comment_reads where user_id = $1 and session_id = $2', [userId, sessionId]),
      ]);
      return {
        reads: Object.fromEntries(reads.rows.map((r) => [r.thread_id as string, new Date(r.read_at as string).toISOString()])),
        floorAt: floor.rows[0] ? new Date(floor.rows[0].floor_at as string).toISOString() : now,
      };
    },
    async markCommentsRead(userId, sessionId, entries) {
      // One entry per thread (the latest), never later than now: a duplicate
      // would make the upsert touch one row twice, which Postgres refuses.
      const now = Date.now(), latest = new Map<string, number>();
      for (const { threadId, at } of entries) {
        const ms = Math.min(Date.parse(at), now);
        if (typeof threadId === 'string' && Number.isFinite(ms)) latest.set(threadId, Math.max(latest.get(threadId) ?? ms, ms));
      }
      if (!latest.size) return;
      await pool.query(`insert into canvas_comment_reads (user_id, thread_id, session_id, read_at)
        select $1::text, t.id, t.session_id, e.at
          from unnest($3::text[], $4::timestamptz[]) as e(thread_id, at)
          join canvas_comment_threads t on t.id = e.thread_id and t.session_id = $2
         where exists (select 1 from users where id = $1)
        on conflict (user_id, thread_id) do update set read_at = excluded.read_at
         where canvas_comment_reads.read_at < excluded.read_at`,
      [userId, sessionId, [...latest.keys()], [...latest.values()].map((ms) => new Date(ms).toISOString())]);
    },
    async upsertCommentNotice(n) {
      // A retry of the same message changes nothing but the mention upgrade.
      // The id is derived from (user, thread), so the table has two unique
      // indexes on one key; a racing first insert can trip the one that is not
      // the conflict target. The next attempt then finds the row and updates it.
      for (let attempt = 0; ; attempt++) {
        try { return await upsertCommentNoticeOnce(n); } catch (error) {
          if ((error as { code?: string }).code !== '23505' || attempt >= 2) throw error;
        }
      }
    },
    async listCommentNotices(userId, limit) {
      const { rows } = await pool.query(
        'select * from comment_notices where user_id = $1 order by created_at desc, id collate "C" desc limit $2',
        [userId, noticeListLimit(limit)]);
      return rows.map(commentNoticeFromRow);
    },
    async deleteCommentNotices(userId, by) {
      const ids = by.ids ?? [], threadIds = by.threadIds ?? [], sessionIds = by.sessionIds ?? [];
      if (!ids.length && !threadIds.length && !sessionIds.length) return 0;
      const { rowCount } = await pool.query(`delete from comment_notices where user_id = $1
        and (id = any($2::text[]) or thread_id = any($3::text[]) or session_id = any($4::text[]))`, [userId, ids, threadIds, sessionIds]);
      return rowCount ?? 0;
    },
    async countNoticesByActorSince(actorId, sinceIso) {
      const { rows } = await pool.query('select count(*)::int as n from comment_notices where actor_id = $1 and created_at >= $2',
        [actorId, new Date(sinceIso).toISOString()]);
      return Number(rows[0]?.n ?? 0);
    },
    async pruneCommentNotices(userId, keep, olderThanIso) {
      const { rowCount } = await pool.query(`delete from comment_notices where user_id = $1 and (created_at < $3 or id not in (
          select id from comment_notices where user_id = $1 order by created_at desc, id collate "C" desc limit $2))`,
      [userId, noticeKeepCount(keep), new Date(olderThanIso).toISOString()]);
      return rowCount ?? 0;
    },
    async recordMentionSends(threadId, messageId, userIds, at) {
      const stamp = new Date(at).toISOString(), unique = [...new Set(userIds)];
      if (!unique.length) return [];
      const { rows } = await pool.query(`insert into comment_mention_sends (thread_id, message_id, user_id, at)
        select $1::text, $2::text, u.id, $4::timestamptz from users u
         where u.id = any($3::text[]) and exists (select 1 from canvas_comment_threads where id = $1)
        on conflict do nothing returning user_id`, [threadId, messageId, unique, stamp]);
      const fresh = new Set(rows.map((r) => r.user_id as string));
      return unique.filter((id) => fresh.has(id));
    },
    async forgetMentionSends(threadId, messageId, userIds) {
      const unique = [...new Set(userIds)];
      if (!unique.length) return 0;
      const { rowCount } = await pool.query('delete from comment_mention_sends where thread_id = $1 and message_id = $2 and user_id = any($3::text[])',
        [threadId, messageId, unique]);
      return rowCount ?? 0;
    },
    async putSession(session) {
      const result = await pool.query(
        `insert into sessions (id, project_id, tool_id, tool_version, inputs, meta,
           created_by, updated_by, rev, updated_at, deleted_at)
         values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)
         on conflict (id) do update set
           inputs = excluded.inputs, meta = excluded.meta, updated_by = excluded.updated_by,
           rev = excluded.rev, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
           where sessions.collab_lease_until is null or sessions.collab_lease_until <= clock_timestamp()`,
        [session.id, session.projectId, session.toolId, session.toolVersion,
         JSON.stringify(session.inputs), JSON.stringify(session.meta), session.createdBy,
         session.updatedBy, session.rev, session.updatedAt, session.deletedAt ?? null],
      );
      if (result.rowCount === 0) throw new Error('collab-active');
    },
    async casSession(next, expectedRev) {
      // One statement, so the compare and the set cannot be separated by anything.
      // `deleted_at` is deliberately NOT in the SET list and `is null` is in the
      // WHERE: a CAS can neither tombstone nor resurrect.
      const res = await pool.query(
        `update sessions set inputs = $2::jsonb, meta = $3::jsonb, updated_by = $4,
            rev = $5, updated_at = $6
          where id = $1 and rev = $7 and deleted_at is null
            and (collab_lease_until is null or collab_lease_until <= clock_timestamp())`,
        [next.id, JSON.stringify(next.inputs), JSON.stringify(next.meta), next.updatedBy,
         next.rev, next.updatedAt, expectedRev],
      );
      return res.rowCount === 1;
    },
    async putDesignFieldReply(reply) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select id from sessions where id = $1 for update', [reply.sessionId]);
        const existing = await client.query('select id from design_field_replies where id = $1', [reply.id]);
        if (existing.rowCount) { await client.query('commit'); return 'exists'; }
        const pending = await client.query("select count(*)::int as n from design_field_replies where session_id = $1 and state = 'pending'", [reply.sessionId]);
        if (Number(pending.rows[0]?.n) >= MAX_PENDING_DESIGN_REPLIES) { await client.query('commit'); return 'full'; }
        await client.query("insert into design_field_replies (id, session_id, link_id, state, payload, created_at) values ($1, $2, $3, 'pending', $4::jsonb, $5)",
          [reply.id, reply.sessionId, reply.linkId, JSON.stringify(reply.payload), reply.createdAt]);
        await client.query('commit');
        return 'saved';
      } catch (err) { await client.query('rollback'); throw err; } finally { client.release(); }
    },
    async getDesignFieldReply(id) {
      const r = await pool.query('select * from design_field_replies where id = $1', [id]);
      return r.rows[0] ? fieldReplyFromRow(r.rows[0]) : null;
    },
    async listDesignFieldReplies(sessionId) {
      const r = await pool.query("select * from design_field_replies where session_id = $1 and state = 'pending' order by created_at, id", [sessionId]);
      return r.rows.map(fieldReplyFromRow);
    },
    async declineDesignFieldReply(sessionId, id, at) {
      const r = await pool.query("update design_field_replies set state = 'declined', decided_at = $3, payload = jsonb_set(payload, '{changes}', '{}'::jsonb) where session_id = $1 and id = $2 and state = 'pending'", [sessionId, id, at]);
      return r.rowCount === 1;
    },
    async commitSessionRevision(commit) {
      const write = sessionRevisionCommitVersion(commit);
      const { next, expectedRev } = commit;
      const client = await pool.connect();
      try {
        await client.query('begin');
        // casSession's statement. The row lock it takes is held to the end, so the
        // revision, version and audit rows below are written against this head.
        const head = await client.query(
          `update sessions set inputs = $2::jsonb, meta = $3::jsonb, updated_by = $4, rev = $5, updated_at = $6
            where id = $1 and rev = $7 and deleted_at is null
              and (collab_lease_until is null or collab_lease_until <= clock_timestamp())
            returning *`,
          [next.id, JSON.stringify(next.inputs), JSON.stringify(next.meta), next.updatedBy, next.rev, next.updatedAt, expectedRev],
        );
        if (!head.rows[0]) {
          await client.query('rollback');
          return { committed: false };
        }
        if (commit.fieldReply && !await acceptFieldReply(client, next.id, commit.fieldReply, next.updatedAt)) {
          await client.query('rollback'); return { committed: false };
        }
        // A row left at this rev is replaced: the revision must record this head.
        await client.query(
          `insert into session_revisions (session_id, rev, inputs, meta, actor, at)
           values ($1, $2, $3::jsonb, $4::jsonb, $5, $6)
           on conflict (session_id, rev) do update set inputs = excluded.inputs, meta = excluded.meta, actor = excluded.actor, at = excluded.at`,
          [next.id, next.rev, JSON.stringify(next.inputs), JSON.stringify(next.meta), commit.actor, next.updatedAt],
        );
        await client.query(
          `delete from session_revisions where session_id = $1 and rev not in
            (select rev from session_revisions where session_id = $1 order by rev desc limit $2)`,
          [next.id, SESSION_REVISION_LIMIT],
        );
        const version = write ? await putVersionInTransaction(client, write) : undefined;
        if (commit.audit) await appendAuditInTransaction(client, commit.audit);
        await client.query('commit');
        return { committed: true, session: sessionFromRow(head.rows[0]), ...(version !== undefined ? { version } : {}) };
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async getSession(id) {
      const { rows } = await pool.query('select * from sessions where id = $1', [id]);
      return rows[0] ? sessionFromRow(rows[0]) : null;
    },
    async listSessions(projectId) {
      const { rows } = await pool.query(
        'select * from sessions where project_id = $1 and deleted_at is null order by updated_at desc',
        [projectId],
      );
      return rows.map(sessionFromRow);
    },
    async listSessionSummaries(projectId) {
      // Every column but inputs: a listing must not pull each stored document.
      const { rows } = await pool.query(
        `select id, project_id, tool_id, tool_version, meta, created_by, updated_by, rev, updated_at, deleted_at
           from sessions where project_id = $1 and deleted_at is null order by updated_at desc`,
        [projectId],
      );
      return rows.map((r) => {
        const { inputs: _inputs, ...summary } = sessionFromRow(r);
        return summary;
      });
    },
    async projectSessionStats(projectId) {
      const { rows } = await pool.query(
        `select project_id, count(*) as count, max(updated_at) as updated_at,
                (array_agg(updated_by order by updated_at desc, id desc))[1] as updated_by
           from sessions
          where deleted_at is null and ($1::text is null or project_id = $1) group by project_id`,
        [projectId ?? null],
      );
      return rows.map((r) => ({
        projectId: r.project_id as string,
        count: Number(r.count),
        updatedAt: new Date(r.updated_at as string).toISOString(),
        ...(r.updated_by ? { updatedBy: r.updated_by as string } : {}),
      }));
    },
    async listSessionsFiltered(filter) {
      const clauses = ['deleted_at is null'];
      const values: unknown[] = [];
      if (filter.projectId !== undefined) addClause(clauses, values, 'project_id', filter.projectId);
      if (filter.toolId !== undefined) addClause(clauses, values, 'tool_id', filter.toolId);
      const { rows } = await pool.query(
        `select * from sessions where ${clauses.join(' and ')} order by updated_at desc`, values,
      );
      return rows.map(sessionFromRow);
    },
    async appendSessionRevision(rev) {
      // Idempotent on (session_id, rev): a replayed op yields one revision.
      await pool.query(
        `insert into session_revisions (session_id, rev, inputs, meta, actor, at)
         values ($1, $2, $3::jsonb, $4::jsonb, $5, $6)
         on conflict (session_id, rev) do nothing`,
        [rev.sessionId, rev.rev, JSON.stringify(rev.inputs), JSON.stringify(rev.meta), rev.actor, rev.at],
      );
      // Keep the bound on disk, not only on read: every REST save appends a
      // whole document, so without this the table grows by one row per PUT
      // for ever. Same prune as commitCollab. A failed prune leaves extra rows
      // that the next save removes, so the two statements need no transaction.
      await pool.query(
        `delete from session_revisions where session_id = $1 and rev not in
          (select rev from session_revisions where session_id = $1 order by rev desc limit $2)`,
        [rev.sessionId, SESSION_REVISION_LIMIT],
      );
    },
    async listSessionRevisions(sessionId) {
      const { rows } = await pool.query(
        'select * from session_revisions where session_id = $1 order by rev desc limit $2',
        [sessionId, SESSION_REVISION_LIMIT],
      );
      return rows.map((r) => ({
        sessionId: r.session_id as string,
        rev: Number(r.rev),
        inputs: (r.inputs as Record<string, unknown>) ?? {},
        meta: (r.meta as Record<string, unknown>) ?? {},
        actor: r.actor as string,
        at: new Date(r.at as string).toISOString(),
      })) as SessionRevision[];
    },

    // Durable room ownership, convergence checkpoints, journal and receipts.
    async claimCollab(sessionId, owner, ttlMs) {
      const result = await pool.query(`update sessions set collab_owner=$2,
        collab_lease_until=clock_timestamp()+($3 * interval '1 millisecond')
        where id=$1 and deleted_at is null and (collab_owner=$2 or collab_lease_until is null or collab_lease_until<=clock_timestamp())`, [sessionId, owner, ttlMs]);
      return result.rowCount === 1;
    },
    async releaseCollab(sessionId, owner) {
      await pool.query('update sessions set collab_owner=null, collab_lease_until=null where id=$1 and collab_owner=$2', [sessionId, owner]);
    },
    async collabLeaseActive(sessionId) {
      // The same clock and predicate `casSession` and `putSession` refuse on.
      const { rows } = await pool.query('select 1 from sessions where id=$1 and collab_lease_until>clock_timestamp()', [sessionId]);
      return rows.length === 1;
    },
    async getCollabCheckpoint(sessionId) {
      const { rows } = await pool.query('select revision, head_revision, checkpoint from collab_checkpoints where session_id=$1', [sessionId]);
      return rows[0] ? { revision: Number(rows[0].revision), headRevision: Number(rows[0].head_revision), checkpoint: rows[0].checkpoint as CanvasCheckpoint } : null;
    },
    async getCollabJournal(sessionId, afterRevision) {
      const { rows } = await pool.query('select revision, ops from collab_journal where session_id=$1 and revision>$2 order by revision', [sessionId, afterRevision]);
      return rows.map(row => ({ revision: Number(row.revision), ops: row.ops as CanvasOp[] }));
    },
    async getCollabReceipts(sessionId, principal, ids) {
      const { rows } = await pool.query('select id, digest, accepted, revision from collab_receipts where session_id=$1 and principal=$2 and id=any($3::text[])', [sessionId, principal, ids]);
      return rows.map(r => ({ id: r.id as string, digest: r.digest as string, accepted: r.accepted as boolean, revision: Number(r.revision) }));
    },
    async commitCollab(batch) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const locked = await client.query(`select rev from sessions where id=$1 and rev=$2 and deleted_at is null
          and collab_owner=$3 and collab_lease_until>clock_timestamp() for update`, [batch.sessionId, batch.expectedRev, batch.owner]);
        if (!locked.rows[0]) throw new Error('collab-owner-conflict');
        const rev = batch.expectedRev + 1, at = new Date().toISOString();
        await client.query('update sessions set inputs=$2::jsonb, rev=$3, updated_at=$4, updated_by=$5 where id=$1',
          [batch.sessionId, JSON.stringify(batch.inputs), rev, at, batch.updatedBy]);
        if (batch.checkpoint) {
          await client.query(`insert into collab_checkpoints(session_id,revision,head_revision,checkpoint) values($1,$2,$2,$3::jsonb)
            on conflict(session_id) do update set revision=excluded.revision, head_revision=excluded.head_revision, checkpoint=excluded.checkpoint`,
          [batch.sessionId, rev, JSON.stringify(batch.checkpoint)]);
          await client.query('delete from collab_journal where session_id=$1 and revision<=$2', [batch.sessionId, rev]);
        } else {
          const advanced = await client.query('update collab_checkpoints set head_revision=$2 where session_id=$1 and head_revision=$3',
            [batch.sessionId, rev, batch.expectedRev]);
          if (advanced.rowCount !== 1) throw new Error('collab-checkpoint-required');
          await client.query('insert into collab_journal(session_id,revision,ops) values($1,$2,$3::jsonb)', [batch.sessionId, rev, JSON.stringify(batch.ops)]);
        }
        if (batch.fieldReply && !await acceptFieldReply(client, batch.sessionId, batch.fieldReply, at)) throw new Error('field-reply-conflict');
        await insertCollabReceipts(client, batch.sessionId, batch.principal, batch.receipts, rev);
        await client.query('commit');
        return rev;
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async commitCollabReceipts(batch) {
      if (batch.receipts.some(r => r.accepted)) throw new Error('collab-accepted-receipt-needs-commit');
      const client = await pool.connect();
      try {
        await client.query('begin');
        // The commitCollab fence, holding the row lock until the receipts are in,
        // and writing nothing to the session row itself.
        const locked = await client.query(`select 1 from sessions where id=$1 and rev=$2 and deleted_at is null
          and collab_owner=$3 and collab_lease_until>clock_timestamp() for update`, [batch.sessionId, batch.expectedRev, batch.owner]);
        if (!locked.rows[0]) throw new Error('collab-owner-conflict');
        await insertCollabReceipts(client, batch.sessionId, batch.principal, batch.receipts, batch.expectedRev);
        await client.query('commit');
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },

    async putCollabSnapshot(snap) {
      await pool.query(
        `insert into collab_room_snapshots (session_id, inputs, base_rev, ops, updated_at)
         values ($1, $2::jsonb, $3, $4, $5)
         on conflict (session_id) do update set
           inputs = excluded.inputs, base_rev = excluded.base_rev,
           ops = excluded.ops, updated_at = excluded.updated_at`,
        [snap.sessionId, JSON.stringify(snap.inputs), snap.baseRev, snap.ops, snap.updatedAt],
      );
    },
    async getCollabSnapshot(sessionId) {
      const { rows } = await pool.query('select * from collab_room_snapshots where session_id = $1', [sessionId]);
      const r = rows[0];
      if (!r) return null;
      return {
        sessionId: r.session_id as string,
        inputs: (r.inputs as Record<string, unknown>) ?? {},
        baseRev: Number(r.base_rev),
        ops: Number(r.ops),
        updatedAt: new Date(r.updated_at as string).toISOString(),
      } satisfies CollabSnapshot;
    },
    async deleteCollabSnapshot(sessionId) {
      await pool.query('delete from collab_room_snapshots where session_id = $1', [sessionId]);
    },
    ...versionMethods,

    // The sharing ladder (migration 0060; lolly plan 299 M1).
    async setProjectMemberExpiry(projectId, userId, expiresAt) {
      const { rows } = await pool.query(
        'update project_members set expires_at = $3 where project_id = $1 and user_id = $2 returning *', [projectId, userId, expiresAt],
      );
      return rows[0] ? projectMemberFromRow(rows[0]) : null;
    },
    async listShareGroups() {
      const { rows } = await pool.query(`${SHARE_GROUP_SELECT} order by g.name, g.id`);
      return rows.map(shareGroupFromRow);
    },
    async getShareGroup(id) {
      const { rows } = await pool.query(`${SHARE_GROUP_SELECT} where g.id = $1`, [id]);
      return rows[0] ? shareGroupFromRow(rows[0]) : null;
    },
    async putShareGroup(group) {
      await pool.query(
        `insert into share_groups (id, name, description, owner_id, managers, created_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
         on conflict (id) do update set name = excluded.name, description = excluded.description,
           owner_id = excluded.owner_id, managers = excluded.managers, updated_at = excluded.updated_at`,
        [group.id, group.name, group.description ?? null, group.ownerId, JSON.stringify(group.managers),
         group.createdBy, group.createdAt, group.updatedAt ?? null],
      );
    },
    async deleteShareGroup(id) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('delete from share_groups where id = $1', [id]);
        await client.query("update users set share_groups = share_groups - $1::text where share_groups @> jsonb_build_array($1::text)", [id]);
        await client.query('commit');
      } catch (error) { await client.query('rollback'); throw error; }
      finally { client.release(); }
    },
    async listShareGroupMembers(id) {
      const { rows } = await pool.query("select * from users where share_groups @> jsonb_build_array($1::text) order by id", [id]);
      return rows.map(userFromRow);
    },
    async setUserShareGroups(userId, ids) {
      const { rows } = await pool.query(
        'update users set share_groups = $2::jsonb where id = $1 returning *', [userId, JSON.stringify([...new Set(ids.filter(Boolean))])],
      );
      return rows[0] ? userFromRow(rows[0]) : null;
    },
    async addUserShareGroup(userId, groupId) {
      // Appends in one statement, and only while the group exists, so a group
      // deleted in the meantime leaves no id behind.
      const { rows } = await pool.query(
        `update users set share_groups = case when share_groups @> jsonb_build_array($2::text) then share_groups
           else share_groups || jsonb_build_array($2::text) end
         where id = $1 and exists (select 1 from share_groups where id = $2) returning *`, [userId, groupId],
      );
      return rows[0] ? userFromRow(rows[0]) : null;
    },
    async removeUserShareGroup(userId, groupId) {
      const { rows } = await pool.query('update users set share_groups = share_groups - $2::text where id = $1 returning *', [userId, groupId]);
      return rows[0] ? userFromRow(rows[0]) : null;
    },
    async listProjectUserState(userId) {
      const { rows } = await pool.query('select * from project_user_state where user_id = $1', [userId]);
      return rows.map(projectUserStateFromRow);
    },
    async putProjectUserState(userId, projectId, change) {
      const listedGiven = change.listed !== undefined;
      const { rows } = await pool.query(
        `insert into project_user_state (user_id, project_id, listed, last_opened_at)
         values ($1, $2, $3, $4)
         on conflict (user_id, project_id) do update set
           listed = case when $5 then excluded.listed else project_user_state.listed end,
           last_opened_at = coalesce(excluded.last_opened_at, project_user_state.last_opened_at)
         returning *`,
        [userId, projectId, change.listed ?? null, change.lastOpenedAt ?? null, listedGiven],
      );
      return projectUserStateFromRow(rows[0]!);
    },

    async pendingMigrations() {
      return pendingAgainst(pool); // read-only; safe on a pending schema
    },
    async close() {
      await Promise.all([pool.end(), submissionPool.end(), assetLockPool.end()]);
    },
  };
}

const iso = (value: unknown): string => new Date(value as string).toISOString();
const VERSION_SUMMARY_COLUMNS = `v.id, v.session_id, v.rev, v.kind, v.label, v.contributors, v.created_by, v.restored_from, v.before_id, v.at, c.bytes,
  v.pinned, v.annotation_rev`;
const VERSIONS_WITH_CONTENT = 'session_versions v join session_version_contents c on c.session_id = v.session_id and c.digest = v.digest';
const VERSION_ROW_COLUMNS = 'id, session_id, kind, digest, at, created_by, request_id, before_id, label, pinned, kept_by';

function versionSummaryFromRow(r: Record<string, unknown>): SessionVersionSummary {
  return {
    id: r.id as string, sessionId: r.session_id as string, rev: Number(r.rev), kind: r.kind as SessionVersionSummary['kind'],
    ...(r.label !== null && r.label !== undefined ? { label: r.label as string } : {}),
    contributors: (r.contributors as SessionVersionSummary['contributors']) ?? [],
    ...(r.created_by ? { createdBy: r.created_by as string } : {}),
    ...(r.restored_from ? { restoredFrom: r.restored_from as string } : {}),
    ...(r.before_id ? { beforeId: r.before_id as string } : {}),
    bytes: Number(r.bytes), at: iso(r.at), pinned: r.pinned === true, annotationRev: Number(r.annotation_rev),
  };
}

function versionRowFromRow(r: Record<string, unknown>): SessionVersionRow {
  return {
    id: r.id as string, sessionId: r.session_id as string, kind: r.kind as SessionVersionRow['kind'], digest: r.digest as string, at: iso(r.at),
    ...(r.created_by !== null && r.created_by !== undefined ? { createdBy: r.created_by as string } : {}),
    ...(r.request_id !== null && r.request_id !== undefined ? { requestId: r.request_id as string } : {}),
    ...(r.before_id ? { beforeId: r.before_id as string } : {}),
    ...(r.label !== null && r.label !== undefined ? { label: r.label as string } : {}),
    ...(r.pinned === true ? { pinned: true } : {}),
    ...(r.kept_by !== null && r.kept_by !== undefined ? { keptBy: r.kept_by as string } : {}),
  };
}

type VersionMethods = 'configureVersionLimits' | 'putSessionVersion' | 'listSessionVersions' | 'listVersionHistory' | 'getSessionVersion'
  | 'annotateSessionVersion' | 'deleteSessionVersion' | 'deleteSessionVersions';

/**
 * Session versions (plan 76 M4 R2, migrations 0053 and 0072). Every write,
 * annotation and delete holds SESSION_VERSIONS_LOCK_KEY for its transaction,
 * reads the document's rows, and applies the shared `planSessionVersionPut` or
 * `planSessionVersionAnnotate`, so the memory driver keeps the same rules.
 * Contents no version uses any more are deleted in the same transaction.
 */
function createPostgresVersions(pool: PgPool): Pick<Store, VersionMethods> & {
  /** `putSessionVersion` inside the caller's open transaction on `client`: takes
   *  the version lock, which the transaction then holds until it ends. */
  putVersionInTransaction(client: PgClient, w: SessionVersionWrite & { at: string }): Promise<SessionVersionPut>;
} {
  let limits: SessionVersionLimits = resolveVersionLimits({});
  const locked = async <T>(work: (client: PgClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock($1)', [SESSION_VERSIONS_LOCK_KEY]);
      const result = await work(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally { client.release(); }
  };
  /** Delete the versions with these ids; returns the sessions they belonged to.
   *  The foreign keys unset references to them. */
  const dropVersions = async (client: PgClient, ids: string[]): Promise<string[]> => {
    if (!ids.length) return [];
    const { rows } = await client.query('delete from session_versions where id = any($1::text[]) returning session_id', [ids]);
    return [...new Set(rows.map((r) => r.session_id as string))];
  };
  const dropUnusedContents = async (client: PgClient, sessionIds: string[]): Promise<void> => {
    if (!sessionIds.length) return;
    await client.query(`delete from session_version_contents c where c.session_id = any($1::text[])
      and not exists (select 1 from session_versions v where v.session_id = c.session_id and v.digest = c.digest)`, [sessionIds]);
  };
  const summaryById = async (client: PgClient, id: string): Promise<SessionVersionSummary> => {
    const { rows } = await client.query(`select ${VERSION_SUMMARY_COLUMNS} from ${VERSIONS_WITH_CONTENT} where v.id = $1`, [id]);
    return versionSummaryFromRow(rows[0]!);
  };

  /** One version write, on a transaction that holds the version lock. */
  const putVersionLocked = async (client: PgClient, w: SessionVersionWrite & { at: string }, content: { digest: string; bytes: number }): Promise<SessionVersionPut> => {
    const session = await client.query('select deleted_at from sessions where id = $1', [w.sessionId]);
    if (!session.rows[0] || session.rows[0].deleted_at) throw new Error('session-gone');
    const mine = (await client.query(`select ${VERSION_ROW_COLUMNS} from session_versions where session_id = $1`, [w.sessionId])).rows.map(versionRowFromRow);
    for (const ref of [w.restoredFrom, w.beforeId]) if (ref !== undefined && !mine.some((r) => r.id === ref)) throw new Error('version-reference');
    const stored = await client.query('select digest, bytes from session_version_contents where session_id = $1', [w.sessionId]);
    const id = sessionVersionId();
    const plan = await planSessionVersionPut(w, id, content, {
      rows: mine,
      contents: new Map(stored.rows.map((r) => [r.digest as string, Number(r.bytes)])),
      // One row, kept by migration 0053's triggers.
      instanceBytes: async () => Number((await client.query('select coalesce((select bytes from session_version_totals where id), 0)::bigint as n')).rows[0]!.n),
      instanceRows: async () => {
        const rows = (await client.query(`select ${VERSION_ROW_COLUMNS} from session_versions`)).rows.map(versionRowFromRow);
        const all = (await client.query('select session_id, digest, bytes from session_version_contents')).rows;
        return { rows, contents: new Map(all.map((r) => [`${r.session_id as string} ${r.digest as string}`, Number(r.bytes)])) };
      },
    }, limits);
    if (plan.action === 'refuse') return plan.reason;
    if (plan.action === 'return') return { version: await summaryById(client, plan.id), created: false };
    if (plan.action === 'skip') {
      const latest = mine.sort(newestVersionFirst)[0];
      return latest ? { version: await summaryById(client, latest.id), created: false } : 'version-space';
    }
    if (plan.contentIsNew) {
      await client.query(`insert into session_version_contents (session_id, digest, inputs, bytes) values ($1, $2, $3::jsonb, $4)
        on conflict (session_id, digest) do nothing`, [w.sessionId, content.digest, JSON.stringify(w.inputs), content.bytes]);
    }
    await client.query(`insert into session_versions (id, session_id, rev, kind, label, digest, meta, contributors,
        created_by, restored_from, before_id, request_id, at)
      values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13)`,
    [id, w.sessionId, w.rev, w.kind, w.label ?? null, content.digest, JSON.stringify(w.meta), JSON.stringify(w.contributors),
      w.createdBy ?? null, w.restoredFrom ?? null, w.beforeId ?? null, w.requestId ?? null, w.at]);
    const touched = await dropVersions(client, plan.drops);
    await dropUnusedContents(client, [...new Set([w.sessionId, ...touched])]);
    return { version: await summaryById(client, id), created: true };
  };
  const putVersionInTransaction = async (client: PgClient, w: SessionVersionWrite & { at: string }): Promise<SessionVersionPut> => {
    const content = sessionVersionContent(w.inputs);
    await client.query('select pg_advisory_xact_lock($1)', [SESSION_VERSIONS_LOCK_KEY]);
    return putVersionLocked(client, w, content);
  };

  return {
    putVersionInTransaction,
    configureVersionLimits(next) { limits = resolveVersionLimits(next); },
    async putSessionVersion(input) {
      const w = normalizeSessionVersionWrite(input);
      const content = sessionVersionContent(w.inputs);
      return locked((client) => putVersionLocked(client, w, content));
    },
    async listSessionVersions(sessionId, opts) {
      const limit = versionListLimit(opts.limit);
      if (opts.before === undefined) {
        const { rows } = await pool.query(`select ${VERSION_SUMMARY_COLUMNS} from ${VERSIONS_WITH_CONTENT}
          where v.session_id = $1 order by v.at desc, v.id collate "C" desc limit $2`, [sessionId, limit]);
        return rows.map(versionSummaryFromRow);
      }
      // One statement, so the cursor row and the page are read together. A cursor
      // that is not a version of this session matches no row, so the page is empty.
      const { rows } = await pool.query(`with b as (select at, id from session_versions where session_id = $1 and id = $2)
        select ${VERSION_SUMMARY_COLUMNS} from ${VERSIONS_WITH_CONTENT}, b
         where v.session_id = $1 and (v.at < b.at or (v.at = b.at and v.id collate "C" < b.id collate "C"))
         order by v.at desc, v.id collate "C" desc limit $3`, [sessionId, opts.before, limit]);
      return rows.map(versionSummaryFromRow);
    },
    async listVersionHistory(q) {
      if (!q.projectIds.length) return [];
      const values: unknown[] = [[...q.projectIds], [...(q.exceptSessionIds ?? [])]];
      const where = ['s.deleted_at is null', 's.project_id = any($1::text[])', 'not (v.session_id = any($2::text[]))'];
      const param = (value: unknown): string => `$${values.push(value)}`;
      if (q.toolId !== undefined) where.push(`s.tool_id = ${param(q.toolId)}`);
      if (q.kinds) where.push(`v.kind = any(${param([...q.kinds])}::text[])`);
      // versionKept, in SQL.
      if (q.kept) where.push(`(v.kind = 'named' or v.label is not null or v.pinned)`);
      if (q.from !== undefined) where.push(`v.at >= ${param(q.from)}::timestamptz`);
      if (q.to !== undefined) where.push(`v.at <= ${param(q.to)}::timestamptz`);
      if (q.after) {
        // `v.at <= at` says again what the or says, as a bound the index can start
        // from. With the or alone, every later page read the index from the newest
        // version in the instance down to its position.
        const at = `${param(q.after.at)}::timestamptz`, id = param(q.after.id);
        where.push(`v.at <= ${at}`, `(v.at < ${at} or (v.at = ${at} and v.id collate "C" < ${id} collate "C"))`);
      }
      // Migration 0076's index serves this order, so a page starts at its position
      // and stops after `limit` rows match.
      const { rows } = await pool.query(`select ${VERSION_SUMMARY_COLUMNS}, s.project_id, s.tool_id, s.tool_version, s.meta -> 'label' as session_label
          from ${VERSIONS_WITH_CONTENT} join sessions s on s.id = v.session_id
         where ${where.join(' and ')}
         order by v.at desc, v.id collate "C" desc limit ${param(versionListLimit(q.limit))}`, values);
      return rows.map((r) => versionHistoryEntry(versionSummaryFromRow(r), {
        projectId: r.project_id as string, toolId: r.tool_id as string, toolVersion: r.tool_version as string, meta: { label: r.session_label },
      }));
    },
    async getSessionVersion(sessionId, id) {
      const { rows } = await pool.query(`select ${VERSION_SUMMARY_COLUMNS}, v.meta, c.inputs from ${VERSIONS_WITH_CONTENT}
        where v.session_id = $1 and v.id = $2`, [sessionId, id]);
      const r = rows[0];
      return r ? { ...versionSummaryFromRow(r), inputs: (r.inputs as Record<string, unknown>) ?? {}, meta: (r.meta as Record<string, unknown>) ?? {} } : null;
    },
    async annotateSessionVersion(sessionId, id, input) {
      const change = normalizeSessionVersionAnnotation(input);
      return locked(async (client): Promise<SessionVersionAnnotate> => {
        const session = await client.query('select deleted_at from sessions where id = $1', [sessionId]);
        if (!session.rows[0] || session.rows[0].deleted_at) throw new Error('session-gone');
        const { rows } = await client.query(`select ${VERSION_ROW_COLUMNS}, annotation_rev from session_versions where session_id = $1`, [sessionId]);
        const target = rows.find((r) => r.id === id);
        if (!target) return 'not-found';
        const plan = planSessionVersionAnnotate(rows.map(versionRowFromRow), versionRowFromRow(target), Number(target.annotation_rev), change);
        if (plan.action === 'refuse') return plan.reason;
        if (plan.action === 'same') return { version: await summaryById(client, id), changed: false };
        await client.query(`update session_versions set label = $2, pinned = $3, kept_by = $4, annotation_rev = annotation_rev + 1
          where id = $1`, [id, plan.label ?? null, plan.pinned, plan.keptBy ?? null]);
        return { version: await summaryById(client, id), changed: true };
      });
    },
    async deleteSessionVersion(sessionId, id) {
      return locked(async (client) => {
        // The row, its own 'before' row, and any rows whose 'before' it is: the
        // subquery reads the table as it was before this statement.
        const { rows } = await client.query(`delete from session_versions where session_id = $1 and (id = $2 or before_id = $2
            or id = (select before_id from session_versions where session_id = $1 and id = $2))
          returning id`, [sessionId, id]);
        if (!rows.some((r) => r.id === id)) return false;
        await dropUnusedContents(client, [sessionId]);
        return true;
      });
    },
    async deleteSessionVersions(sessionId) {
      return locked(async (client) => {
        const gone = await client.query('delete from session_versions where session_id = $1', [sessionId]);
        await client.query('delete from session_version_contents where session_id = $1', [sessionId]);
        return gone.rowCount ?? 0;
      });
    },
  };
}
