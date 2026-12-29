import { memoryJoinLinks } from './join-links-memory.ts';
import { containmentAudit, type ContainmentCommand, type HoldScope } from '../programmes/hold.ts';
import { MAX_PENDING_DESIGN_REPLIES, type DesignFieldReply } from './types.ts';
import { createMemoryOidcLogout } from '../iam/oidc-logout-memory.ts';
import { createMemoryEventSubscriptions } from '../events/store.ts';
import { createMemoryMemberSessions } from '../iam/member-sessions-store.ts';
import { COMMENT_THREAD_LIMIT, type CommentThread } from '@lolly-tools/core/canvas-review-v1';
import type { CanvasCheckpoint, CanvasOp } from '@lolly-tools/core/canvas-op-v1';
import { matchesAudit } from '../audit/filter.ts';
import { createMemorySubjects } from '../privacy/memory.ts';
import { LastOwnerError } from '../privacy/subject.ts';
import { activeProjectFile, projectFileAssetId, projectFileCharge, type ProjectFileRecord } from '../projects/files.ts';
import { initialBrandState } from '../brand/state.ts';
import type { CollabReceipt } from './types.ts';
import type { ProjectFolderRecord } from './types.ts';
import type { AccountAgentRecord, DocumentAgentRecord, ProjectAgentRecord } from './types.ts';
import {
  newestVersionFirst, normalizeSessionVersionAnnotation, normalizeSessionVersionWrite, planSessionVersionAnnotate, planSessionVersionPut,
  resolveVersionLimits, sessionRevisionCommitVersion, sessionVersionContent, sessionVersionId, versionHistoryEntry, versionKept, versionListLimit,
  type SessionVersion, type SessionVersionAnnotate, type SessionVersionLimits, type SessionVersionPut, type SessionVersionRow, type SessionVersionSummary,
  type SessionVersionWrite,
} from './types.ts';
import type { ProjectUserStateRecord, ShareGroupRecord } from './types.ts';
/**
 * In-memory Store - dev, tests, and the evaluation container's default.
 * Postgres driver lands beside this (migrations/0001_init.sql is the schema).
 */
import { canonicalJson, randomId, sha256Hex } from '../lib/crypto.ts';
import { publicationRejectedError } from '../catalog/verify-signed-pack.ts';
import { nextEvent, type AuditAnchor, type AuditEvent, type AuditEventBody } from '../audit/chain.ts';
import { clientBucket, type ClientInfo } from '../fleet/client-header.ts';
import { approvalRevision, eligibleForCurrentStep, type Approval, type Chain } from '../approvals/engine.ts';
import { roleFromGroups, type Grant, type RoleGroups } from '../rbac/evaluate.ts';
import type { ToolOverlay } from '../policy/overlay.ts';
import { hasFlagOpinion, type FlagGovernance } from '../policy/feature-flags.ts';
import type { InjectableRecord } from '../injectables/types.ts';
import type { LinkRecord } from '../links/sign.ts';
import type { StoredEvent } from '../telemetry/ingest.ts';
import type { Message } from '../inbox/target.ts';
import type { LifecycleRow } from '../catalog/lifecycle.ts';
import type { CredentialRow } from '../catalog/credentials.ts';
import type { InstanceAssetRecord } from '../catalog/instance-assets.ts';
import { sortFields, type AssetMetaRecord, type CatalogFieldDef } from '../catalog/asset-meta.ts';
import type { CatalogTagRule } from '../catalog/tag-rules.ts';
import type { FirstExperiencePolicy } from '../policy/first-experience.ts';
import { sortCollections, type CollectionRecord } from '../catalog/collections.ts';
import { sortProgrammes, withPartnerMarker, type ProgrammeRecord } from '../programmes/types.ts';
import type { CompanyRecord, MembershipRecord } from '../programmes/people.ts';
import type { PartnerDomainRecord } from '../programmes/domains.ts';
import type { PartnerFolderRecord } from '../programmes/folders.ts';
import type { ProgrammeExitRecord } from '../programmes/exit.ts';
import type { CompanyProfileRecord, CompanyProfileRevision } from '../programmes/profile.ts';
import type { AssetLicenceRecord, AssetRightsMarkRecord } from '../catalog/rights.ts';
import type { RightsChoiceRecord } from '../programmes/rights.ts';
import { rightsChoicePicked } from '../programmes/rights-pick.ts';
import type { InstanceDefaultRecord } from '../catalog/rights-mode.ts';
import type { AssetVersionRecord } from '../catalog/versions.ts';
import type { ProviderRecord } from '../catalog/providers/types.ts';
import type { DeliveryRecord, DeliveryResultRecord } from '../delivery/types.ts';
import { PLACEMENT_MAX_HOSTS, summarisePlacementUse, type PlacementRecord, type PlacementUseRow } from '../placements/types.ts';
import { createMemoryPasskeys } from '../iam/passkeys/memory.ts';
import { batchReadyMessage } from '../renders/batch.ts';
import { createMemoryRenderStore } from '../renders/memory.ts';
import { createMemoryBrandPageStore } from '../brand-pages/store.ts';
import { createMemoryBrandEditStore } from '../brand/edit-store.ts';
import { createMemoryRenderApiStore } from '../render-api/store.ts';
import { createMemoryUploadStore } from '../uploads/memory.ts';
import { createMemoryCampaignAndTriggerStore } from '../campaigns/store.ts';
import { createMemorySocialStore } from '../comments/social-store.ts';
import {
  COMMENT_NOTICE_COUNT_MAX, SESSION_REVISION_LIMIT, UNRECORDED_CALLBACK_ATTEMPT, automationCallbackSummary, commentNoticeId, effectiveGroups, noticeKeepCount, noticeListLimit, validateProjectTransferMetadataLimits,
  type ProjectTransferMetadata,
  type CommentNotice,
  type AccessRequestAnswer, type AccessRequestMatch, type AccessRequestRecord,
  type ApiTokenRecord, type TokenUsageDay, type AutomationCallbackRecord, type AutomationJobRecord, type EdgeCredentialRecord, type EdgePurgeRecord, type CollabSnapshot, type DeviceCodeRecord, type FleetRow, type InstallRow, type InvitationRecord, type LocalGroupRecord, type NewInvitationRecord, type PasswordAttempt, type PasswordCredentialRecord, type PasswordLinkRecord, type ProjectMemberRecord, type ProjectRecord, type ScimTokenRecord, type UserIdentityRecord,
  type SessionRecord, type SessionRevision, type SessionRevisionCommitResult, type Store, type SubmitQuotaRow, type UserRecord,
} from './types.ts';

// Grants have no exposed id - they're identified by their full tuple.
const sameGrant = (a: Grant, b: Grant): boolean =>
  a.principal === b.principal && a.action === b.action && a.resource === b.resource && a.effect === b.effect;

export function createMemoryStore(seed?: { grants?: Grant[]; overlays?: ToolOverlay[]; messages?: Message[]; flagGovernance?: FlagGovernance[]; injectables?: InjectableRecord[]; programmes?: ProgrammeRecord[] }): Store {
  const memberSessions = createMemoryMemberSessions();
  let catalogDelivery = { fingerprint: '', seq: 0, publicationGeneration: -1, publicationDigest: '' };
  const catalogSnapshots = new Map<string, import('./types.ts').CatalogDeliverySnapshot>();
  let roleGroups: RoleGroups = {};
  const mapped = (user: UserRecord): UserRecord => ({ ...user, role: roleFromGroups(user.groups, roleGroups) });
  let brandState = initialBrandState();
  const users = new Map<string, UserRecord>(); // by sub
  const localGroups = new Map<string, LocalGroupRecord>(); // registry, by name
  const shareGroups = new Map<string, ShareGroupRecord>(); // user-made groups (0060), by id
  const projectUserState = new Map<string, ProjectUserStateRecord>(); // per-person project view (0061)
  const scimTokens = new Map<string, ScimTokenRecord>(); // SCIM provisioning bearers, by id
  const apiTokens = new Map<string, ApiTokenRecord>(); // service tokens (plans/35), by id
  const tokenUsage = new Map<string, TokenUsageDay & { minute?: string; minuteCalls: number }>(); // plans/82 M7, by `${tokenId} ${day}`
  const usageRow = (tokenId: string, day: string) => {
    const key = `${tokenId} ${day}`;
    let row = tokenUsage.get(key);
    if (!row) { row = { tokenId, day, calls: 0, renders: 0, busiestMinute: 0, rateLimited: 0, budgetRefused: 0, minuteCalls: 0 }; tokenUsage.set(key, row); }
    return row;
  };
  const publicUsage = ({ minute: _minute, minuteCalls: _calls, ...row }: TokenUsageDay & { minute?: string; minuteCalls: number }): TokenUsageDay => ({ ...row });
  const documentAgents = new Map<string, DocumentAgentRecord>();
  const projectAgents = new Map<string, ProjectAgentRecord>();
  const accountAgents = new Map<string, AccountAgentRecord>();
  const agentCreations = new Map<string, { digest: string; sessionId: string }>();
  const invitations = new Map<string, InvitationRecord>(); // plans/74 W-ID-2, by id
  const joinLinks = new Map<string, import('./join-links.ts').JoinLinkRecord>();
  const identities = new Map<string, UserIdentityRecord>(); // plans/74 linked sign-ins, by identitySub
  const passwordCredentials = new Map<string, PasswordCredentialRecord>(); // plans/74, by lowercased email
  const passwordLinks = new Map<string, PasswordLinkRecord>(); // plans/74, by token hash
  const accessRequests = new Map<string, AccessRequestRecord>(); // plans/75 G13, by id
  const userById = (id: string): UserRecord | undefined => {
    for (const u of users.values()) if (u.id === id) return u;
    return undefined;
  };
  /** A share group as Postgres would return it after an erasure: an owner
   *  whose account is gone reads as null and gone managers drop out. */
  const liveShareGroup = (g: ShareGroupRecord): ShareGroupRecord => ({
    ...structuredClone(g),
    ownerId: g.ownerId && userById(g.ownerId) ? g.ownerId : null,
    managers: g.managers.filter((m) => userById(m)),
  });
  const passkeys = createMemoryPasskeys(userById);
  const copyInvitation = (r: InvitationRecord): InvitationRecord => ({
    ...r, groups: [...r.groups], projects: (r.projects ?? []).map((p) => ({ ...p })),
  });
  const activeInvitation = (email: string): InvitationRecord | undefined => {
    const e = email.trim().toLowerCase();
    for (const r of invitations.values()) if (r.email === e && !r.revokedAt) return r;
    return undefined;
  };
  const newestFirst = (a: InvitationRecord, b: InvitationRecord): number =>
    (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1);
  // Access requests (migration 0044). A row is "live open" while its status
  // is open and its expiry is after `now`; the key is the partial unique
  // index's (kind, email, project, invitation).
  const REQUEST_ROLE_RANK: Record<string, number> = { viewer: 1, commenter: 2, editor: 3, manager: 4 };
  const liveOpen = (r: AccessRequestRecord, now: string): boolean =>
    r.status === 'open' && Date.parse(r.expiresAt) > Date.parse(now);
  const requestKey = (r: Pick<AccessRequestRecord, 'kind' | 'email' | 'projectId' | 'invitationId'>): string =>
    `${r.kind}\n${r.email}\n${r.projectId ?? ''}\n${r.invitationId ?? ''}`;
  const requestMatches = (r: AccessRequestRecord, q: AccessRequestMatch): boolean =>
    (!q.kind || r.kind === q.kind) && (!q.projectId || r.projectId === q.projectId)
    && (!q.userId || r.userId === q.userId) && (!q.email || r.email === q.email.trim().toLowerCase())
    && (!q.invitationId || r.invitationId === q.invitationId)
    && (!q.roleAtMost || (!!r.role && REQUEST_ROLE_RANK[r.role]! <= REQUEST_ROLE_RANK[q.roleAtMost]!));
  const copyRequest = (r: AccessRequestRecord): AccessRequestRecord => ({ ...r });
  const answerRequest = (r: AccessRequestRecord, a: AccessRequestAnswer): AccessRequestRecord => {
    const next: AccessRequestRecord = {
      ...r, status: a.status, answeredAt: a.at,
      ...(a.by ? { answeredBy: a.by } : {}), ...(a.role ? { answerRole: a.role } : {}),
      ...(a.resultInvitationId ? { resultInvitationId: a.resultInvitationId } : {}),
    };
    accessRequests.set(r.id, next);
    return copyRequest(next);
  };
  /** Postgres cascades a request away with its user, project or invitation. */
  const dropRequestsWhere = (gone: (r: AccessRequestRecord) => boolean): void => {
    for (const [k, r] of accessRequests) if (gone(r)) accessRequests.delete(k);
  };
  const automationJobs = new Map<string, AutomationJobRecord>();
  const automationCallbacks = new Map<string, AutomationCallbackRecord>(); // by subject id, as Postgres keeps one per subject
  const edgePurges = new Map<string, EdgePurgeRecord>();
  const edgeCredentials = new Map<string, EdgeCredentialRecord>();
  /** Match Postgres: a job that settles with a callback URL gets its outbox entry in the same write. */
  const storeAutomationJob = (job: AutomationJobRecord, extra: Partial<AutomationJobRecord> = {}): void => {
    const stored: AutomationJobRecord = { ...structuredClone(job), ...extra };
    delete stored.callback;
    automationJobs.set(job.id, stored);
    if (!stored.callbackUrl || (stored.state !== 'done' && stored.state !== 'failed') || automationCallbacks.has(job.id)) return;
    const at = new Date().toISOString();
    automationCallbacks.set(job.id, { id: `cbk_${randomId(16)}`, jobId: job.id, principal: stored.principal, url: stored.callbackUrl, state: 'pending', attempt: 0, nextAttemptAt: at, leaseToken: 0, createdAt: at, updatedAt: at });
  };
  /** A job as a reader sees it: the callback summary and flag come from the outbox entry. */
  const readAutomationJob = (job: AutomationJobRecord): AutomationJobRecord => {
    const copy = structuredClone(job);
    const callback = automationCallbacks.get(job.id);
    if (callback) {
      copy.callbackFailed = callback.state !== 'acknowledged';
      copy.callback = automationCallbackSummary(callback);
    }
    return copy;
  };
  const deliveries = new Map<string, DeliveryRecord>();
  const deliveryResults = new Map<string, DeliveryResultRecord>();
  const placements = new Map<string, PlacementRecord>();
  const placementUse = new Map<string, Map<string, PlacementUseRow>>();
  const deliveryCredentials = new Map<string, EdgeCredentialRecord>();
  let siemCursor = 0; // highest audit seq confirmed delivered to the SIEM receiver
  let auditAnchor: AuditAnchor | null = null; // retention trim boundary (plans/35 wave 3)
  let auditMacKey: string | undefined;
  const deviceCodes = new Map<string, DeviceCodeRecord>(); // device sign-in codes, by deviceCode
  const pruneDeviceCodes = (): void => {
    const now = new Date().toISOString();
    for (const [k, r] of deviceCodes) if (r.expiresAt <= now) deviceCodes.delete(k);
  };
  const grants: Grant[] = [...(seed?.grants ?? [])];
  const overlays = new Map<string, ToolOverlay>((seed?.overlays ?? []).map((o) => [o.toolId, o]));
  const flagGovernance = new Map<string, FlagGovernance>((seed?.flagGovernance ?? []).map((g) => [g.id, g]));
  const injectables = new Map<string, InjectableRecord>((seed?.injectables ?? []).map((r) => [r.id, r]));
  const links = new Map<string, LinkRecord>();
  const audit: AuditEvent[] = [];
  const events: StoredEvent[] = [];
  const messages = new Map<string, Message>((seed?.messages ?? []).map((m) => [m.id, m]));
  const acks = new Map<string, Set<string>>(); // userId -> message ids
  const fleet = new Map<string, FleetRow>();
  const installs = new Map<string, InstallRow>();
  const chains = new Map<string, Chain>();
  const approvals = new Map<string, Approval>();
  const brandPages = createMemoryBrandPageStore();
  const brandEdits = createMemoryBrandEditStore();
  const lifecycle = new Map<string, LifecycleRow>();
  const credentials = new Map<string, CredentialRow>();
  const instanceAssets = new Map<string, InstanceAssetRecord>();
  const catalogSubmissions = new Set<string>();
  const aliases = new Map<string, string>();
  const submitQuota = new Map<string, SubmitQuotaRow>();
  const catalogFields = new Map<string, CatalogFieldDef>();
  const tagRules = new Map<string, CatalogTagRule>();
  let firstExperience: FirstExperiencePolicy | null = null;
  const assetMeta = new Map<string, AssetMetaRecord>();
  const collections = new Map<string, CollectionRecord>();
  const programmes = new Map<string, ProgrammeRecord>((seed?.programmes ?? []).map((p) => [p.id, p]));
  const companies = new Map<string, CompanyRecord>();
  const memberships = new Map<string, MembershipRecord>();
  const partnerDomains = new Map<string, PartnerDomainRecord>();
  const partnerFolders = new Map<string, PartnerFolderRecord>();
  const commands = new Map<string, ContainmentCommand>();
  const holds = new Map<string, HoldScope>();
  let commandQueue = Promise.resolve();
  const programmeExits = new Map<string, ProgrammeExitRecord>();
  const companyProfiles = new Map<string, CompanyProfileRecord>();
  const rightsMarks = new Map<string, AssetRightsMarkRecord>();
  /** One promise chain per instance asset: withAssetLock runs callers one at a time. */
  const assetLocks = new Map<string, Promise<void>>();
  const assetLicences = new Map<string, AssetLicenceRecord>();
  const rightsChoices = new Map<string, RightsChoiceRecord>();
  // A memory store keeps nothing across starts, so the licence gate's default
  // is fixed at 'report' here (plans/82 M4); a test sets the mode in config.
  const instanceDefaults = new Map<string, InstanceDefaultRecord>([['catalog.partnerRights', { key: 'catalog.partnerRights', value: 'report', why: 'memory-store', decidedAt: new Date(0).toISOString() }]]);
  const companyProfileHistory = new Map<string, CompanyProfileRevision[]>();
  const folderKey = (k: { provider: string; path: string; programmeId: string; companyId?: string }) => [k.provider, k.path, k.programmeId, k.companyId ?? ''].join('\n');
  /** `${assetId} ${version}` (space-joined) - the composite key migration 0020 makes a
   *  primary key. One flat map keeps the memory driver's shape as close to the
   *  SQL one as a Map allows. */
  const assetVersions = new Map<string, AssetVersionRecord>();
  const providers = new Map<string, ProviderRecord>();
  const projects = new Map<string, ProjectRecord>();
  const projectFolders = new Map<string, ProjectFolderRecord>();
  const projectFiles = new Map<string, ProjectFileRecord>();
  // `${projectId} ${userId}` - the composite primary key of migration 0040.
  const projectMembers = new Map<string, ProjectMemberRecord>();
  const memberKey = (projectId: string, userId: string): string => `${projectId} ${userId}`;
  const commentThreads = new Map<string, CommentThread>();
  // Comment reads and notices (migrations 0051, 0052), keyed like their primary keys.
  const commentReads = new Map<string, { userId: string; threadId: string; sessionId: string; readAt: string }>(); // `${userId} ${threadId}`
  const commentReadFloors = new Map<string, string>(); // `${userId} ${sessionId}` -> floor
  const commentNotices = new Map<string, CommentNotice>(); // by id
  const mentionSends = new Map<string, string>(); // JSON [threadId, messageId, userId] -> at
  const noticeOrder = (a: CommentNotice, b: CommentNotice): number =>
    Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  /** Postgres cascades a person's reads, floors, received notices and mention
   *  sends away with their row; erasure also deletes the notices they caused. */
  const forgetCommentState = (userId: string, asActor: boolean): void => {
    for (const [k, r] of commentReads) if (r.userId === userId) commentReads.delete(k);
    for (const k of commentReadFloors.keys()) if (k.startsWith(`${userId} `)) commentReadFloors.delete(k);
    for (const [k, n] of commentNotices) if (n.userId === userId || (asActor && n.actorId === userId)) commentNotices.delete(k);
    for (const k of mentionSends.keys()) if ((JSON.parse(k) as string[])[2] === userId) mentionSends.delete(k);
  };
  const sessions = new Map<string, SessionRecord>();
  const fieldReplies = new Map<string, DesignFieldReply>();
  function prepareReply(session: SessionRecord, commit: import('./types.ts').FieldReplyCommit, at: string) {
    const reply = fieldReplies.get(commit.id);
    if (reply?.sessionId !== session.id || reply.state !== 'pending') return null;
    const files = commit.files.map(id => projectFiles.get(id));
    if (files.some(file => file?.projectId !== session.projectId || !file.ready && Date.parse(file.expiresAt) <= Date.now())) return null;
    const event = nextEvent(audit[audit.length - 1] ?? null, commit.audit, auditMacKey);
    return () => {
      for (const file of files) file!.ready = true;
      fieldReplies.set(reply.id, { ...reply, state: 'applied', decidedAt: at, payload: { ...reply.payload, changes: {} } });
      audit.push(event);
    };
  }
  const sessionRevisions = new Map<string, SessionRevision[]>(); // sessionId -> ascending by rev
  const collabOwners = new Map<string, { owner: string; until: number }>();
  const { serial: serialVersions, stage: stageVersion, ...versionMethods } = createMemoryVersions(sessions);
  const collabCheckpoints = new Map<string, { revision: number; headRevision: number; checkpoint: CanvasCheckpoint }>();
  const collabJournal = new Map<string, { revision: number; ops: CanvasOp[] }[]>();
  const collabReceipts = new Map<string, CollabReceipt>();
  const receiptKey = (session: string, principal: string, id: string): string => JSON.stringify([session, principal, id]);
  const collabSnapshots = new Map<string, CollabSnapshot>(); // sessionId -> the live room's doc

  const erasurePreview = (id: string) => ({
    references: {
      projects: [...projects.values()].filter((p) => p.ownerId === id).length,
      sessions: [...sessions.values()].filter((s) => s.createdBy === id || s.updatedBy === id).length,
      links: [...links.values()].filter((l) => l.createdBy === id).length,
      approvals: [...approvals.values()].filter((a) => a.createdBy === id).length,
      messageAcks: acks.get(id)?.size ?? 0,
      projectFiles: [...projectFiles.values()].filter((f) => f.ready && f.createdBy === id).length,
    },
    telemetryEvents: events.filter((e) => e.userId === id).length,
  });
  // Ready files, and unfinished uploads that have not expired: what the
  // budgets and the pending limit count.
  const liveProjectFiles = (now = Date.now()) => [...projectFiles.values()].filter((f) => activeProjectFile(f, now));

  return {
    ...createMemorySubjects({ users, identities, projectMembers, apiTokens, links, joinLinks, passwordLinks, events, installs, audit, roles: () => roleGroups, approvals, brandPageRevisionsBy: brandPages.brandPageRevisionsBy, brandEditRevisionsBy: brandEdits.brandEditRevisionsBy }),
    async catalogDeliverySequence(fingerprint, publication) {
      if (!/^[0-9a-f]{64}$/.test(fingerprint) || !/^[0-9a-f]{64}$/.test(publication.digest)
        || !Number.isSafeInteger(publication.generation) || publication.generation < 0) throw new Error('invalid catalog publication');
      if (publication.generation < catalogDelivery.publicationGeneration
        || (publication.generation === catalogDelivery.publicationGeneration && publication.digest !== catalogDelivery.publicationDigest)) {
        throw publicationRejectedError({ generation: catalogDelivery.publicationGeneration, digest: catalogDelivery.publicationDigest }, publication);
      }
      const changed = catalogDelivery.fingerprint !== fingerprint || catalogDelivery.publicationGeneration !== publication.generation;
      if (changed && catalogDelivery.seq === Number.MAX_SAFE_INTEGER) throw new Error('catalog sequence exhausted');
      catalogDelivery = { fingerprint, seq: catalogDelivery.seq + Number(changed),
        publicationGeneration: publication.generation, publicationDigest: publication.digest };
      return catalogDelivery.seq;
    },
    async acceptCatalogDeliveryPublication(publication, opts) {
      if (!/^[0-9a-f]{64}$/.test(publication.digest)
        || !Number.isSafeInteger(publication.generation) || publication.generation < 0) throw new Error('invalid catalog publication');
      const previous = catalogDelivery.publicationGeneration >= 0
        ? { seq: catalogDelivery.seq, generation: catalogDelivery.publicationGeneration, digest: catalogDelivery.publicationDigest }
        : null;
      if (!opts?.reset && previous && (publication.generation < previous.generation
        || (publication.generation === previous.generation && publication.digest !== previous.digest))) {
        throw publicationRejectedError(previous, publication);
      }
      if (previous && previous.seq === Number.MAX_SAFE_INTEGER) throw new Error('catalog sequence exhausted');
      const nextSeq = previous ? previous.seq + 1 : 1;
      if (!opts?.dryRun) {
        const fingerprint = sha256Hex(canonicalJson({ accept: true, generation: publication.generation, digest: publication.digest }));
        if (opts?.reset && previous && previous.digest !== publication.digest) catalogSnapshots.clear();
        catalogDelivery = { fingerprint, seq: nextSeq, publicationGeneration: publication.generation, publicationDigest: publication.digest };
      }
      return { seq: nextSeq, previous };
    },
    async putCatalogDeliverySnapshot(snapshot, now, maxBytes) {
      for (const [key, item] of catalogSnapshots) if (item.until <= now) catalogSnapshots.delete(key);
      const key = `${snapshot.scope}/${snapshot.kind}/${snapshot.hash}`;
      if (catalogSnapshots.has(key)) return true;
      let size = snapshot.bytes.length;
      for (const item of catalogSnapshots.values()) size += item.bytes.length;
      if (size > maxBytes) return false;
      catalogSnapshots.set(key, { ...structuredClone(snapshot), bytes: Buffer.from(snapshot.bytes) }); return true;
    },
    async getCatalogDeliverySnapshot(scope, kind, hash16, now) {
      const matches = [...catalogSnapshots.values()].filter(item => item.scope === scope && item.kind === kind && item.hash.startsWith(hash16) && item.until > now);
      if (matches.length !== 1) return null;
      return { ...structuredClone(matches[0]!), bytes: Buffer.from(matches[0]!.bytes) };
    },
    configureRoleGroups(mapping) { roleGroups = structuredClone(mapping); },
    storageKind: 'memory',
    ...createMemoryRenderStore({
      appendCallback(subject, principal, url) {
        const id = subject.renderId ?? subject.renderBatchId!;
        if (automationCallbacks.has(id)) return;
        const at = new Date().toISOString();
        automationCallbacks.set(id, { id: `cbk_${randomId(16)}`, ...subject, principal, url, state: 'pending', attempt: 0, nextAttemptAt: at, leaseToken: 0, createdAt: at, updatedAt: at });
      },
      callbackSummary(id) {
        const callback = automationCallbacks.get(id);
        return callback ? automationCallbackSummary(callback) : null;
      },
      deliveryNamesRender: (id) => [...deliveries.values()].some((delivery) => delivery.sourceRenderId === id),
      putBatchReadyMessage(batch) {
        const msg = batchReadyMessage(batch);
        const userId = msg?.audience.users?.[0];
        if (msg && userId && userById(userId)) messages.set(msg.id, msg);
      },
    }),
    ...createMemoryRenderApiStore(),
    ...brandPages,
    ...brandEdits,
    ...createMemoryUploadStore(),
    ...createMemoryCampaignAndTriggerStore(),
    ...createMemorySocialStore(),
    ...createMemoryOidcLogout(),
    ...memberSessions,
    ...createMemoryEventSubscriptions(),
    ...passkeys.store,
    brandPersistence: 'ephemeral',
    async getBrandState() { return structuredClone(brandState); },
    async casBrandState(expected, next, body) {
      if (brandState.revision !== expected) return null;
      const updated = structuredClone({ ...next, revision: expected + 1 });
      const event = nextEvent(audit[audit.length - 1] ?? null, body, auditMacKey);
      audit.push(event);
      brandState = updated;
      return structuredClone(brandState);
    },
    async upsertUserBySub(user) {
      const now = new Date().toISOString();
      const existing = users.get(user.sub);
      // Incoming groups are the IdP-authoritative set; local groups are durable.
      const idpGroups = [...new Set(user.groups.filter(Boolean))];
      const local = existing?.localGroups ?? [];
      const groups = effectiveGroups(idpGroups, local);
      const role = roleFromGroups(groups, roleGroups); // derived on the effective union
      const next: UserRecord = existing
        ? { ...existing, ...user, idpGroups, localGroups: local, groups, role, lastSeenAt: now }
        : { ...user, id: randomId(8), idpGroups, localGroups: local, groups, role, sessionEpoch: 0, createdAt: now, lastSeenAt: now };
      users.set(user.sub, next);
      return next;
    },
    async getUserBySub(sub) {
      const user = users.get(sub); return user ? mapped(user) : null;
    },
    async getUser(id) {
      for (const u of users.values()) if (u.id === id) return mapped(u);
      return null;
    },
    async findUsersByEmail(email) {
      const e = email.trim().toLowerCase();
      if (!e) return [];
      return [...users.values()].filter((u) => u.email.trim().toLowerCase() === e).map(mapped);
    },
    async setTelemetryConsent(userId, consent) {
      for (const u of users.values()) {
        if (u.id === userId) users.set(u.sub, { ...u, telemetryConsent: consent });
      }
    },
    async listUsers() {
      return [...users.values()].map(mapped);
    },
    async listUsersPage(opts) {
      let rows = [...users.values()].map(mapped);
      const q = opts.q?.trim().toLowerCase();
      if (q) {
        rows = rows.filter((u) =>
          [u.firstname, u.lastname, u.email].filter(Boolean).join(' ').toLowerCase().includes(q));
      }
      if (opts.prefix) {
        // First letter of the same key the name sort uses (name, else email).
        const first = (u: UserRecord): string =>
          ([u.firstname, u.lastname].filter(Boolean).join(' ').toLowerCase() || u.email.toLowerCase()).charAt(0);
        rows = opts.prefix === '#'
          ? rows.filter((u) => !/[a-z]/.test(first(u)))
          : rows.filter((u) => first(u) === opts.prefix);
      }
      if (opts.role) rows = rows.filter((u) => u.role === opts.role);
      if (opts.group) rows = rows.filter((u) => u.groups.includes(opts.group as string));
      if (opts.status === 'active') rows = rows.filter((u) => !u.disabledAt);
      else if (opts.status === 'disabled') rows = rows.filter((u) => !!u.disabledAt);
      const total = rows.length;
      const key = (u: UserRecord): string => {
        switch (opts.sort) {
          case 'email': return u.email.toLowerCase();
          case 'role': return u.role;
          case 'lastSeen': return u.lastSeenAt;
          default: return [u.firstname, u.lastname].filter(Boolean).join(' ').toLowerCase() || u.email.toLowerCase();
        }
      };
      const sign = opts.dir === 'desc' ? -1 : 1;
      rows.sort((a, b) => {
        const ka = key(a), kb = key(b);
        if (ka < kb) return -sign;
        if (ka > kb) return sign;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // stable tiebreak
      });
      return { rows: rows.slice(opts.offset, opts.offset + opts.limit), total };
    },
    async setUserScimIdp(userId, idp) {
      for (const u of users.values()) {
        if (u.id !== userId) continue;
        const next = { ...u, scimIdp: idp }; users.set(u.sub, next); return mapped(next);
      }
      return null;
    },
    async setLocalGroups(userId, local) {
      for (const u of users.values()) {
        if (u.id !== userId) continue;
        // Joining a partner programme also adds the partner marker, which
        // leaving it never removes (programmes/types.ts withPartnerMarker).
        const localGroupsNext = withPartnerMarker([...new Set(local.filter(Boolean))]);
        const groups = effectiveGroups(u.idpGroups, localGroupsNext);
        const next: UserRecord = { ...u, localGroups: localGroupsNext, groups, role: roleFromGroups(groups, roleGroups) };
        users.set(u.sub, next);
        return next;
      }
      return null;
    },
    async setUserDisabled(userId, disabledAt) {
      for (const u of users.values()) {
        if (u.id !== userId) continue;
        if (disabledAt && !u.disabledAt && roleFromGroups(u.groups, roleGroups) === 'owner'
          && ![...users.values()].some(other => other.id !== userId && !other.disabledAt && roleFromGroups(other.groups, roleGroups) === 'owner')) throw new LastOwnerError();
        const next: UserRecord = { ...u };
        // Disabling is also a revocation: any live session dies on its next request.
        if (disabledAt) { next.disabledAt = disabledAt; next.sessionEpoch = u.sessionEpoch + 1; }
        else delete next.disabledAt;
        users.set(u.sub, next);
        return mapped(next);
      }
      return null;
    },
    async bumpSessionEpoch(userId) {
      for (const u of users.values()) {
        if (u.id !== userId) continue;
        const next: UserRecord = { ...u, sessionEpoch: u.sessionEpoch + 1 };
        users.set(u.sub, next);
        return mapped(next);
      }
      return null;
    },

    async listLocalGroups() {
      return [...localGroups.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
    async putLocalGroup(group) {
      localGroups.set(group.name, group);
    },
    async deleteLocalGroup(name) {
      localGroups.delete(name);
      for (const u of users.values()) {
        if (!u.localGroups.includes(name)) continue;
        const local = u.localGroups.filter((g) => g !== name);
        const groups = effectiveGroups(u.idpGroups, local);
        users.set(u.sub, { ...u, localGroups: local, groups, role: roleFromGroups(groups, roleGroups) });
      }
    },

    async putScimToken(rec) {
      scimTokens.set(rec.id, { ...rec });
    },
    async listScimTokens() {
      return [...scimTokens.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },
    async findScimTokenByHash(tokenHash) {
      for (const t of scimTokens.values()) if (t.tokenHash === tokenHash) return { ...t };
      return null;
    },
    async touchScimToken(id, at) {
      const t = scimTokens.get(id);
      if (t) scimTokens.set(id, { ...t, lastUsedAt: at });
    },
    async revokeScimToken(id, at) {
      const t = scimTokens.get(id);
      if (!t || t.revokedAt) return false;
      scimTokens.set(id, { ...t, revokedAt: at });
      return true;
    },

    async putApiToken(rec) {
      const revokedAt = apiTokens.get(rec.id)?.revokedAt;
      apiTokens.set(rec.id, { ...rec, ...(revokedAt ? { revokedAt } : {}), ...(rec.limits ? { limits: { ...rec.limits } } : {}) });
    },
    async listApiTokens() {
      return [...apiTokens.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },
    async getApiToken(id) { const token = apiTokens.get(id); return token ? { ...token } : null; },
    async findApiTokenByHash(tokenHash) {
      for (const t of apiTokens.values()) if (t.tokenHash === tokenHash) return { ...t };
      return null;
    },
    async touchApiToken(id, at) {
      const t = apiTokens.get(id);
      if (t) apiTokens.set(id, { ...t, lastUsedAt: at });
    },
    async revokeApiToken(id, at) {
      const t = apiTokens.get(id);
      if (!t || t.revokedAt) return false;
      apiTokens.set(id, { ...t, revokedAt: at });
      return true;
    },
    async recordTokenCall(tokenId, day, minute) {
      const row = usageRow(tokenId, day);
      row.calls += 1;
      row.minuteCalls = row.minute === minute ? row.minuteCalls + 1 : 1;
      row.minute = minute;
      row.busiestMinute = Math.max(row.busiestMinute, row.minuteCalls);
    },
    async recordTokenRefusal(tokenId, day, code, at) {
      const row = usageRow(tokenId, day);
      if (code === 'RATE_LIMITED') row.rateLimited += 1; else row.budgetRefused += 1;
      if (!row.lastRefusedAt || at >= row.lastRefusedAt) { row.lastRefusedAt = at; row.lastRefusedCode = code; }
    },
    async chargeTokenRenders(tokenId, day, n, caps) {
      const monthFrom = `${day.slice(0, 7)}-01`;
      let dayUsed = 0, monthUsed = 0;
      for (const row of tokenUsage.values()) {
        if (row.tokenId !== tokenId || row.day < monthFrom || row.day > day) continue;
        monthUsed += row.renders;
        if (row.day === day) dayUsed += row.renders;
      }
      if (caps.day !== null && dayUsed + n > caps.day) return { ok: false, period: 'day', used: dayUsed, limit: caps.day };
      if (caps.month !== null && monthUsed + n > caps.month) return { ok: false, period: 'month', used: monthUsed, limit: caps.month };
      usageRow(tokenId, day).renders += n;
      return { ok: true, day: dayUsed + n, month: monthUsed + n };
    },
    async refundTokenRenders(tokenId, day, n) {
      const row = tokenUsage.get(`${tokenId} ${day}`);
      if (row) row.renders = Math.max(0, row.renders - n);
    },
    async listTokenUsage(fromDay, toDay, tokenIds) {
      const wanted = tokenIds ? new Set(tokenIds) : null;
      return [...tokenUsage.values()].filter((row) => row.day >= fromDay && row.day <= toDay && (!wanted || wanted.has(row.tokenId)))
        .sort((a, b) => a.tokenId.localeCompare(b.tokenId) || a.day.localeCompare(b.day)).map(publicUsage);
    },
    async latestTokenRefusals(tokenIds) {
      const wanted = tokenIds ? new Set(tokenIds) : null;
      const latest = new Map<string, { tokenId: string; at: string; code: string }>();
      for (const row of tokenUsage.values()) {
        if (!row.lastRefusedAt || (wanted && !wanted.has(row.tokenId))) continue;
        const seen = latest.get(row.tokenId);
        if (!seen || row.lastRefusedAt > seen.at) latest.set(row.tokenId, { tokenId: row.tokenId, at: row.lastRefusedAt, code: row.lastRefusedCode ?? '' });
      }
      return [...latest.values()].sort((a, b) => a.tokenId.localeCompare(b.tokenId));
    },

    async createInvitation(rec) {
      const email = rec.email.trim().toLowerCase();
      const existing = activeInvitation(email);
      if (existing) {
        const lapsed = !existing.acceptedAt && !!existing.expiresAt && Date.parse(existing.expiresAt) <= Date.parse(rec.createdAt);
        if (!lapsed) return { invitation: copyInvitation(existing), created: false };
        invitations.set(existing.id, { ...existing, revokedAt: rec.createdAt });
      }
      // A new row starts at link version 1, not opened, whatever the caller held.
      const { passwordSetup, openedAt: _opened, linkVersion: _version, ...rest } = rec as NewInvitationRecord & Partial<InvitationRecord>;
      const row: InvitationRecord = {
        ...rest, email, groups: [...new Set(rec.groups)], projects: (rec.projects ?? []).map((p) => ({ ...p })),
        linkVersion: 1, ...(passwordSetup ? { passwordSetup: true } : {}),
      };
      invitations.set(row.id, row);
      return { invitation: copyInvitation(row), created: true };
    },
    ...memoryJoinLinks({ invitations, activeInvitation, copyInvitation, joinLinks }),
    async listInvitations() {
      return [...invitations.values()]
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1))
        .map(copyInvitation);
    },
    async getInvitation(id) {
      const r = invitations.get(id);
      return r ? copyInvitation(r) : null;
    },
    async findActiveInvitation(email) {
      const r = activeInvitation(email);
      return r ? copyInvitation(r) : null;
    },
    async revokeInvitation(id, at, opts) {
      const r = invitations.get(id);
      if (!r || r.revokedAt || (opts?.pendingOnly && r.acceptedAt)) return null;
      const next = { ...r, revokedAt: at };
      invitations.set(id, next);
      return copyInvitation(next);
    },
    async listOpenInvitationsForProject(projectId, now) {
      const t = Date.parse(now);
      return [...invitations.values()]
        .filter((r) => !r.revokedAt && !r.acceptedAt && !(r.expiresAt && Date.parse(r.expiresAt) <= t)
          && (r.projects ?? []).some((p) => p.projectId === projectId))
        .sort(newestFirst)
        .map(copyInvitation);
    },
    async listProjectInvitations(projectId, q) {
      const now = Date.parse(q.now);
      const since = Date.parse(q.expiredSince);
      return [...invitations.values()]
        .filter((r) => {
          if (r.revokedAt || r.acceptedAt || !(r.projects ?? []).some((p) => p.projectId === projectId)) return false;
          if (!r.expiresAt) return true;
          const end = Date.parse(r.expiresAt);
          return end > now || end > since;
        })
        .sort(newestFirst)
        .map(copyInvitation);
    },
    async findInvitationAcceptedBy(userId) {
      const rows = [...invitations.values()]
        .filter((r) => !r.revokedAt && r.acceptedUserId === userId)
        .sort((a, b) => (a.acceptedAt! < b.acceptedAt! ? 1 : a.acceptedAt! > b.acceptedAt! ? -1 : newestFirst(a, b)));
      return rows[0] ? copyInvitation(rows[0]) : null;
    },
    async rotateInvitationLink(id) {
      const r = invitations.get(id);
      if (!r || r.revokedAt || r.acceptedAt) return null;
      const { openedAt: _cleared, ...rest } = r;
      const next: InvitationRecord = { ...rest, linkVersion: r.linkVersion + 1 };
      invitations.set(id, next);
      return copyInvitation(next);
    },
    async markInvitationOpened(id, at) {
      const r = invitations.get(id);
      if (!r || r.revokedAt || r.openedAt) return false;
      invitations.set(id, { ...r, openedAt: at });
      return true;
    },
    async setInvitationPasswordSetup(id, on) {
      const r = invitations.get(id);
      if (!r || r.revokedAt || r.acceptedAt) return null;
      const { passwordSetup: _old, ...rest } = r;
      const next: InvitationRecord = { ...rest, ...(on ? { passwordSetup: true } : {}) };
      invitations.set(id, next);
      return copyInvitation(next);
    },
    async acceptInvitation(id, userId, at) {
      const r = invitations.get(id);
      if (!r || r.revokedAt || r.acceptedAt) return null;
      if (r.expiresAt && Date.parse(r.expiresAt) <= Date.parse(at)) return null;
      const next = { ...r, acceptedAt: at, acceptedUserId: userId };
      invitations.set(id, next);
      return copyInvitation(next);
    },
    async setInvitationProjects(id, list) {
      const r = invitations.get(id);
      if (!r || r.revokedAt || r.acceptedAt) return null;
      const next = { ...r, projects: list.map((p) => ({ ...p })) };
      invitations.set(id, next);
      return copyInvitation(next);
    },
    async dropInvitationProject(id, projectId, at, opts) {
      const r = invitations.get(id);
      if (!r || r.revokedAt || r.acceptedAt || !(r.projects ?? []).some((p) => p.projectId === projectId)) return null;
      const projects = (r.projects ?? []).filter((p) => p.projectId !== projectId).map((p) => ({ ...p }));
      const revoke = !!opts?.revokeWhenEmpty && !projects.length && !r.groups.length;
      const next: InvitationRecord = { ...r, projects, ...(revoke ? { revokedAt: at } : {}) };
      invitations.set(id, next);
      return copyInvitation(next);
    },

    // Access requests (migration 0044).
    async createAccessRequest(rec, now) {
      const email = rec.email.trim().toLowerCase();
      const key = requestKey({ ...rec, email });
      for (const [k, r] of accessRequests) {
        if (requestKey(r) !== key || r.status !== 'open') continue;
        if (liveOpen(r, now)) return { request: copyRequest(r), created: false };
        accessRequests.set(k, { ...r, status: 'expired' });
      }
      // Empty optional fields are left off, as the Postgres driver reads them.
      const given = Object.fromEntries(Object.entries(rec).filter(([, v]) => v !== undefined && v !== null && v !== ''));
      const row: AccessRequestRecord = { ...(given as unknown as AccessRequestRecord), email, status: 'open' };
      accessRequests.set(row.id, row);
      return { request: copyRequest(row), created: true };
    },
    async getAccessRequest(id) {
      const r = accessRequests.get(id);
      return r ? copyRequest(r) : null;
    },
    async listAccessRequests(q) {
      const email = q.email?.trim().toLowerCase();
      const rows = [...accessRequests.values()].filter((r) =>
        (!q.kinds || q.kinds.includes(r.kind)) && (!q.projectIds || (!!r.projectId && q.projectIds.includes(r.projectId)))
        && (!q.userId || r.userId === q.userId) && (!email || r.email === email)
        && (!q.invitationId || r.invitationId === q.invitationId));
      const limit = q.limit ?? 200;
      if (q.status === 'open') {
        return rows.filter((r) => liveOpen(r, q.now))
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1))
          .slice(0, limit).map(copyRequest);
      }
      const closedAt = (r: AccessRequestRecord): string => r.answeredAt ?? r.expiresAt;
      return rows.filter((r) => !liveOpen(r, q.now))
        .filter((r) => !q.answeredSince || Date.parse(closedAt(r)) >= Date.parse(q.answeredSince))
        .sort((a, b) => (closedAt(a) < closedAt(b) ? 1 : closedAt(a) > closedAt(b) ? -1 : a.id < b.id ? 1 : -1))
        .slice(0, limit)
        .map((r) => (r.status === 'open' ? { ...r, status: 'expired' as const } : copyRequest(r)));
    },
    async answerAccessRequest(id, a, now) {
      const r = accessRequests.get(id);
      return r && liveOpen(r, now) ? answerRequest(r, a) : null;
    },
    async closeAccessRequests(q, a, now) {
      return [...accessRequests.values()]
        .filter((r) => liveOpen(r, now) && requestMatches(r, q))
        .map((r) => answerRequest(r, a));
    },
    async countAccessRequests(q) {
      const email = q.email?.trim().toLowerCase();
      let n = 0;
      for (const r of accessRequests.values()) {
        if (r.kind !== q.kind || (email && r.email !== email) || (q.invitationId && r.invitationId !== q.invitationId)) continue;
        if (q.since && Date.parse(r.createdAt) < Date.parse(q.since)) continue;
        if (q.openOnly && !liveOpen(r, q.now)) continue;
        n++;
      }
      return n;
    },

    async getUserByIdentity(identitySub) {
      const row = identities.get(identitySub);
      const user = row ? userById(row.userId) : undefined;
      return user ? mapped(user) : null;
    },
    async linkIdentity(rec) {
      if (!userById(rec.userId)) return null;
      const prev = identities.get(rec.identitySub);
      if (prev && prev.userId !== rec.userId) return null;
      const owner = users.get(rec.identitySub);
      if (owner && owner.id !== rec.userId) return null;
      const email = rec.email?.trim().toLowerCase();
      const next: UserIdentityRecord = {
        identitySub: rec.identitySub, userId: rec.userId, idp: rec.idp,
        ...(email ? { email } : {}), emailVerified: rec.emailVerified === true,
        groups: [...new Set((rec.groups ?? prev?.groups ?? []).filter(Boolean))],
        linkedAt: prev?.linkedAt ?? rec.linkedAt,
        ...(rec.lastLoginAt ? { lastLoginAt: rec.lastLoginAt } : prev?.lastLoginAt ? { lastLoginAt: prev.lastLoginAt } : {}),
      };
      identities.set(rec.identitySub, next);
      return { identity: { ...next, groups: [...(next.groups ?? [])] }, created: !prev };
    },
    async listIdentities(userId) {
      return [...identities.values()]
        .filter((r) => r.userId === userId)
        .sort((a, b) => (a.linkedAt < b.linkedAt ? -1 : a.linkedAt > b.linkedAt ? 1 : a.identitySub < b.identitySub ? -1 : 1))
        .map((r) => ({ ...r, groups: [...(r.groups ?? [])] }));
    },
    async unlinkIdentity(userId, identitySub) {
      const row = identities.get(identitySub);
      if (!row || row.userId !== userId) return false;
      return identities.delete(identitySub);
    },
    async findUsersByVerifiedEmail(email) {
      const e = email.trim().toLowerCase();
      if (!e) return [];
      const ids = new Set<string>();
      for (const r of identities.values()) if (r.emailVerified && r.email === e) ids.add(r.userId);
      return [...ids].map((id) => userById(id)).filter((u): u is UserRecord => !!u).map(mapped);
    },

    async getPasswordCredential(email) {
      const r = passwordCredentials.get(email.trim().toLowerCase());
      return r ? { ...r } : null;
    },
    async putPasswordCredential(rec) {
      const email = rec.email.trim().toLowerCase();
      const prev = passwordCredentials.get(email);
      const next: PasswordCredentialRecord = {
        id: prev?.id ?? rec.id, email, hash: rec.hash,
        createdAt: prev?.createdAt ?? rec.at, updatedAt: rec.at, failedCount: 0, ownerIssued: rec.ownerIssued,
      };
      passwordCredentials.set(email, next);
      return { ...next };
    },
    async rehashPasswordCredential(email, oldHash, newHash, at) {
      const r = passwordCredentials.get(email.trim().toLowerCase());
      if (!r || r.hash !== oldHash) return false;
      passwordCredentials.set(r.email, { ...r, hash: newHash, updatedAt: at });
      return true;
    },
    async reservePasswordAttempt(email, at, opts): Promise<PasswordAttempt> {
      const r = passwordCredentials.get(email.trim().toLowerCase());
      if (!r) return { status: 'none' };
      if (r.lockedUntil && Date.parse(r.lockedUntil) > Date.parse(at)) return { status: 'locked', credential: { ...r } };
      const { lockedUntil: _expired, ...rest } = r;
      const count = r.failedCount + 1;
      const locks = count >= opts.maxFailures;
      const next: PasswordCredentialRecord = locks
        ? { ...rest, failedCount: 0, lockedUntil: new Date(Date.parse(at) + opts.lockMs).toISOString() }
        : { ...rest, failedCount: count };
      passwordCredentials.set(r.email, next);
      return { status: 'reserved', credential: { ...next }, locks };
    },
    async clearPasswordFailures(email) {
      const r = passwordCredentials.get(email.trim().toLowerCase());
      if (!r || (!r.failedCount && !r.lockedUntil)) return;
      const { lockedUntil: _cleared, ...rest } = r;
      passwordCredentials.set(r.email, { ...rest, failedCount: 0 });
    },
    async deletePasswordCredential(id) {
      const r = [...passwordCredentials.values()].find((c) => c.id === id);
      if (!r) return null;
      passwordCredentials.delete(r.email);
      for (const [k, l] of passwordLinks) if (l.email === r.email && !l.usedAt) passwordLinks.delete(k);
      return { ...r };
    },
    async revokePasswordLinks(email) {
      const e = email.trim().toLowerCase();
      let n = 0;
      for (const [k, l] of passwordLinks) if (l.email === e && !l.usedAt) { passwordLinks.delete(k); n++; }
      return n;
    },
    async createPasswordLink(rec) {
      const email = rec.email.trim().toLowerCase();
      for (const [k, l] of passwordLinks) {
        if ((l.email === email && !l.usedAt) || l.expiresAt <= rec.createdAt) passwordLinks.delete(k);
      }
      passwordLinks.set(rec.tokenHash, { ...rec, email });
    },
    async findLivePasswordLink(tokenHash, at) {
      const l = passwordLinks.get(tokenHash);
      return l && !l.usedAt && Date.parse(l.expiresAt) > Date.parse(at) ? { ...l } : null;
    },
    async consumePasswordLink(tokenHash, at) {
      const l = passwordLinks.get(tokenHash);
      if (!l || l.usedAt || Date.parse(l.expiresAt) <= Date.parse(at)) return null;
      const next = { ...l, usedAt: at };
      passwordLinks.set(tokenHash, next);
      return { ...next };
    },

    async claimAutomationJob(owner, verbs, leaseMs) {
      const now = Date.now();
      const job = [...automationJobs.values()].filter(j => verbs.includes(j.verb) && (j.state === 'queued' || j.state === 'running' && (!j.leaseUntil || Date.parse(j.leaseUntil) < now)))
        .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt))[0];
      if (!job) return null;
      Object.assign(job, { state: 'running', leaseOwner: owner, leaseUntil: new Date(now + leaseMs).toISOString(), leaseToken: (job.leaseToken ?? 0) + 1, attempt: job.attempt + 1, updatedAt: new Date(now).toISOString() });
      return structuredClone(job);
    },
    async renewAutomationJob(job, leaseMs) {
      const live = automationJobs.get(job.id);
      if (!live || live.state !== 'running' || live.leaseOwner !== job.leaseOwner || live.leaseToken !== job.leaseToken || Date.parse(live.leaseUntil ?? '') <= Date.now()) return false;
      live.leaseUntil = new Date(Date.now() + leaseMs).toISOString(); return true;
    },
    async saveClaimedAutomationJob(job) {
      const live = automationJobs.get(job.id);
      if (!live || live.leaseOwner !== job.leaseOwner || live.leaseToken !== job.leaseToken) return false;
      if (!(live.state === 'running' && Date.parse(live.leaseUntil ?? '') > Date.now() || live.state === job.state && ['done', 'failed'].includes(live.state))) return false;
      storeAutomationJob(job, { leaseUntil: live.leaseUntil }); return true;
    },
    async putAutomationJob(job) {
      if (job.idempotencyKey && [...automationJobs.values()].some(existing => existing.id !== job.id && existing.principal === job.principal && existing.idempotencyKey === job.idempotencyKey)) throw new Error('IDEMPOTENCY_KEY_REUSED');
      storeAutomationJob(job);
    },
    async getAutomationJob(id, principal) {
      const job = automationJobs.get(id);
      return job?.principal === principal ? readAutomationJob(job) : null;
    },
    async listAutomationJobs(principal) {
      return [...automationJobs.values()].filter((job) => job.principal === principal).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(readAutomationJob);
    },
    async findAutomationJobByIdempotency(principal, key) {
      const job = [...automationJobs.values()].find((candidate) => candidate.principal === principal && candidate.idempotencyKey === key);
      return job ? readAutomationJob(job) : null;
    },
    async deleteAutomationJob(id, principal) {
      const job = automationJobs.get(id);
      if ([...deliveries.values()].some((delivery) => delivery.sourceJobId === id)) return false;
      if (!(job?.principal === principal && automationJobs.delete(id))) return false;
      automationCallbacks.delete(id); // Postgres cascades the outbox entry
      return true;
    },
    async claimAutomationCallback(owner, leaseMs) {
      const now = Date.now();
      const due = [...automationCallbacks.values()]
        .filter(c => c.state === 'pending' && Date.parse(c.nextAttemptAt) <= now && (!c.leaseUntil || Date.parse(c.leaseUntil) < now))
        .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt))[0];
      if (!due) return null;
      // A lease still set here expired with its attempt unrecorded: the sender
      // stopped after it may have sent the request.
      if (due.leaseUntil) { Object.assign(due, { lastOutcome: 'uncertain', lastError: UNRECORDED_CALLBACK_ATTEMPT }); delete due.lastStatus; }
      Object.assign(due, { leaseOwner: owner, leaseUntil: new Date(now + leaseMs).toISOString(), leaseToken: due.leaseToken + 1, attempt: due.attempt + 1, updatedAt: new Date(now).toISOString() });
      return structuredClone(due);
    },
    async settleAutomationCallback(callback, result) {
      const live = automationCallbacks.get(callback.jobId ?? callback.renderId ?? callback.renderBatchId!);
      if (!live || live.id !== callback.id || live.state !== 'pending' || live.leaseOwner !== callback.leaseOwner || live.leaseToken !== callback.leaseToken) return false;
      const at = new Date().toISOString();
      Object.assign(live, { state: result.state, lastOutcome: result.outcome, nextAttemptAt: result.retryAfterMs !== undefined ? new Date(Date.now() + result.retryAfterMs).toISOString() : live.nextAttemptAt, updatedAt: at });
      if (result.status !== undefined) live.lastStatus = result.status; else delete live.lastStatus;
      if (result.error !== undefined) live.lastError = result.error; else delete live.lastError;
      if (result.state !== 'pending') live.settledAt = at;
      delete live.leaseOwner; delete live.leaseUntil;
      return true;
    },
    async nextAutomationCallbackAt() {
      const times = [...automationCallbacks.values()].filter(c => c.state === 'pending')
        .map(c => c.leaseUntil && c.leaseUntil > c.nextAttemptAt ? c.leaseUntil : c.nextAttemptAt).sort();
      return times[0] ?? null;
    },

    async enqueueEdgePurges(entries) {
      const now = Date.now(), at = new Date(now).toISOString();
      return entries.map(entry => {
        const record: EdgePurgeRecord = { id: `edp_${randomId(16)}`, providerId: entry.providerId, kind: entry.kind, items: [...entry.items], reason: entry.reason,
          state: 'pending', attempt: 0, nextAttemptAt: new Date(now + Math.max(0, entry.notBeforeMs ?? 0)).toISOString(), leaseToken: 0, createdAt: at, updatedAt: at };
        edgePurges.set(record.id, record);
        return structuredClone(record);
      });
    },
    async claimEdgePurges(owner, leaseMs, providerId, kind, limit) {
      const now = Date.now();
      const due = [...edgePurges.values()]
        .filter(r => r.state === 'pending' && r.providerId === providerId && r.kind === kind && Date.parse(r.nextAttemptAt) <= now && (!r.leaseUntil || Date.parse(r.leaseUntil) < now))
        .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt) || a.createdAt.localeCompare(b.createdAt)).slice(0, Math.max(0, limit));
      return due.map(r => {
        Object.assign(r, { leaseOwner: owner, leaseUntil: new Date(now + leaseMs).toISOString(), leaseToken: r.leaseToken + 1, attempt: r.attempt + 1, updatedAt: new Date(now).toISOString() });
        return structuredClone(r);
      });
    },
    async settleEdgePurge(record, result) {
      const live = edgePurges.get(record.id);
      if (!live || live.state !== 'pending' || live.leaseOwner !== record.leaseOwner || live.leaseToken !== record.leaseToken) return false;
      const at = new Date().toISOString();
      Object.assign(live, { state: result.state, updatedAt: at,
        nextAttemptAt: result.retryAfterMs !== undefined ? new Date(Date.now() + result.retryAfterMs).toISOString() : live.nextAttemptAt });
      if (result.error !== undefined) live.lastError = result.error; else delete live.lastError;
      if (result.receipt !== undefined) live.receipt = structuredClone(result.receipt);
      if (result.state !== 'pending') live.settledAt = at;
      delete live.leaseOwner; delete live.leaseUntil;
      return true;
    },
    async nextEdgePurgeAt() {
      const times = [...edgePurges.values()].filter(r => r.state === 'pending')
        .map(r => r.leaseUntil && r.leaseUntil > r.nextAttemptAt ? r.leaseUntil : r.nextAttemptAt).sort();
      return times[0] ?? null;
    },
    async listEdgePurges(limit) {
      return [...edgePurges.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).slice(0, Math.max(0, limit)).map(r => structuredClone(r));
    },
    async putEdgeCredential(providerId, cred) {
      if (cred) edgeCredentials.set(providerId, { ciphertext: new Uint8Array(cred.ciphertext), fingerprint: cred.fingerprint, updatedAt: cred.updatedAt });
      else edgeCredentials.delete(providerId);
    },
    async getEdgeCredential(providerId) {
      const cred = edgeCredentials.get(providerId);
      return cred ? { ciphertext: new Uint8Array(cred.ciphertext), fingerprint: cred.fingerprint, updatedAt: cred.updatedAt } : null;
    },

    async putDelivery(delivery) {
      const existing = deliveries.get(delivery.id);
      if (!existing && delivery.idempotencyKey && [...deliveries.values()].some(d =>
        d.principal === delivery.principal && d.idempotencyKey === delivery.idempotencyKey)) {
        throw Object.assign(new Error('Duplicate delivery key'), { code: '23505' });
      }
      // Match Postgres: the identity/export/target tuple is immutable after
      // creation; only execution state and receipt fields advance.
      if (!existing) {
        deliveries.set(delivery.id, structuredClone(delivery));
        return;
      }
      const next: DeliveryRecord = {
        ...existing,
        state: delivery.state,
        attempt: delivery.attempt,
        ...(delivery.providerProgress ? { providerProgress: delivery.providerProgress } : {}),
        updatedAt: delivery.updatedAt,
        ...(delivery.remoteId ? { remoteId: delivery.remoteId } : {}),
        ...(delivery.url ? { url: delivery.url } : {}),
        ...(delivery.deliveredSha256 ? { deliveredSha256: delivery.deliveredSha256 } : {}),
        ...(delivery.transformation ? { transformation: delivery.transformation } : {}),
        ...(delivery.deliveredAt ? { deliveredAt: delivery.deliveredAt } : {}),
      };
      if (delivery.error) next.error = delivery.error;
      else delete next.error;
      deliveries.set(delivery.id, structuredClone(next));
    },
    async claimDelivery(deliveryOrId, now) {
      const atIso = now ?? new Date().toISOString();
      const atMs = Date.parse(atIso);
      const current = typeof deliveryOrId === 'string' ? deliveries.get(deliveryOrId) : deliveries.get(deliveryOrId.id);
      if (!current) return null;
      if (typeof deliveryOrId === 'string') {
        if (current.state !== 'queued') return null;
      } else if (
        current.principal !== deliveryOrId.principal || current.state !== deliveryOrId.state
        || current.attempt !== deliveryOrId.attempt || !['queued', 'failed', 'awaiting-approval'].includes(current.state)
      ) {
        return null;
      }
      if (current.sourceRemovedAt) return null;
      if (current.deliverNotBefore && Date.parse(current.deliverNotBefore) > atMs) return null;
      const claimed: DeliveryRecord = { ...current, state: 'delivering', attempt: current.attempt + 1, updatedAt: atIso };
      delete claimed.error;
      deliveries.set(claimed.id, structuredClone(claimed));
      return structuredClone(claimed);
    },
    async listDueDeliveries(now, limit, pendingBefore) {
      const nowMs = Date.parse(now);
      return [...deliveries.values()]
        .filter((d) => d.state === 'queued' && (!d.deliverNotBefore || Date.parse(d.deliverNotBefore) <= nowMs)
          && (!d.providerProgress?.pendingSince || Date.parse(d.updatedAt) <= Date.parse(pendingBefore)))
        .sort((a, b) => (a.deliverNotBefore ?? a.createdAt).localeCompare(b.deliverNotBefore ?? b.createdAt) || a.id.localeCompare(b.id))
        .slice(0, Math.max(0, limit))
        .map((d) => structuredClone(d));
    },
    async touchDelivery(id, attempt, now) {
      const current = deliveries.get(id);
      if (current?.state !== 'delivering' || current.attempt !== attempt) return false;
      deliveries.set(id, { ...current, updatedAt: now });
      return true;
    },
    async settleStalledDeliveries(before, now, error, limit) {
      return [...deliveries.values()]
        .filter((d) => d.state === 'delivering' && Date.parse(d.updatedAt) < Date.parse(before))
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).slice(0, Math.max(0, limit))
        .map((d) => {
          const next: DeliveryRecord = { ...d, state: 'unresolved', error, updatedAt: now };
          deliveries.set(d.id, next);
          return structuredClone(next);
        });
    },
    async markDeliverySourcesRemoved(before, now, limit) {
      return [...deliveries.values()]
        .filter((d) => ['delivered', 'failed', 'rejected', 'cancelled', 'unresolved'].includes(d.state) && !d.sourceRemovedAt
          && d.sourceRef === `delivery/${d.id}/source` && Date.parse(d.updatedAt) < Date.parse(before))
        .slice(0, Math.max(0, limit))
        .map((d) => { deliveries.set(d.id, { ...d, sourceRemovedAt: now }); return { id: d.id, sourceRef: d.sourceRef }; });
    },
    async unmarkDeliverySource(id) {
      const current = deliveries.get(id);
      if (!current) return;
      const next = { ...current }; delete next.sourceRemovedAt;
      deliveries.set(id, next);
    },
    async listCampaignDeliveries(campaignId, principal) {
      return [...deliveries.values()]
        .filter((d) => d.campaignId === campaignId && (principal === undefined || d.principal === principal))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map((d) => structuredClone(d));
    },
    async getDelivery(id, principal) {
      const delivery = deliveries.get(id);
      return delivery?.principal === principal ? structuredClone(delivery) : null;
    },
    async listDeliveries(principal) {
      return [...deliveries.values()]
        .filter((delivery) => delivery.principal === principal)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((delivery) => structuredClone(delivery));
    },
    async findDeliveryByIdempotency(principal, key) {
      const delivery = [...deliveries.values()].find((candidate) =>
        candidate.principal === principal && candidate.idempotencyKey === key);
      return delivery ? structuredClone(delivery) : null;
    },
    async findDeliveryBySourceJob(principal, jobId) {
      const delivery = [...deliveries.values()].find((candidate) =>
        candidate.principal === principal && candidate.sourceJobId === jobId);
      return delivery ? structuredClone(delivery) : null;
    },
    async findDelivery(id) {
      const delivery = deliveries.get(id);
      return delivery ? structuredClone(delivery) : null;
    },
    async listDueDeliveryResults(query) {
      return [...deliveries.values()]
        .filter((d) => d.state === 'delivered' && d.remoteId && d.deliveredAt && query.destinationIds.includes(d.destinationId)
          && Date.parse(d.deliveredAt) > Date.parse(query.deliveredAfter) && Date.parse(d.deliveredAt) <= Date.parse(query.deliveredBefore))
        .map((delivery) => ({ delivery, result: deliveryResults.get(delivery.id) ?? null }))
        .filter(({ result }) => !result || Date.parse(result.nextCheckAt) <= Date.parse(query.now))
        .sort((a, b) => Date.parse(a.result?.nextCheckAt ?? a.delivery.deliveredAt!) - Date.parse(b.result?.nextCheckAt ?? b.delivery.deliveredAt!)
          || a.delivery.id.localeCompare(b.delivery.id))
        .slice(0, Math.max(0, query.limit))
        .map((item) => structuredClone(item));
    },
    async putDeliveryResult(result) {
      const stored = deliveryResults.get(result.deliveryId)?.checkedAt;
      if (stored && (!result.checkedAt || Date.parse(result.checkedAt) < Date.parse(stored))) return;
      deliveryResults.set(result.deliveryId, structuredClone(result));
    },
    async listDeliveryResults(ids) {
      return ids.flatMap((id) => { const result = deliveryResults.get(id); return result ? [structuredClone(result)] : []; });
    },
    async putDeliveryCredential(destinationId, cred) { deliveryCredentials.set(destinationId, { ...cred, ciphertext: new Uint8Array(cred.ciphertext) }); },
    async getDeliveryCredential(destinationId) {
      const cred = deliveryCredentials.get(destinationId);
      return cred ? { ...cred, ciphertext: new Uint8Array(cred.ciphertext) } : null;
    },

    async listGrants() {
      return [...grants];
    },
    async putGrant(grant) {
      if (!grants.some((g) => sameGrant(g, grant))) grants.push({ ...grant });
    },
    async deleteGrant(grant) {
      for (let i = grants.length - 1; i >= 0; i--) {
        if (sameGrant(grants[i] as Grant, grant)) grants.splice(i, 1);
      }
    },
    async listOverlays() {
      return new Map(overlays);
    },
    async putOverlay(overlay) {
      overlays.set(overlay.toolId, overlay);
    },
    async deleteOverlay(toolId) {
      overlays.delete(toolId);
    },
    async listFlagGovernance() {
      return new Map(flagGovernance);
    },
    async putFlagGovernance(rec) {
      // A record with no opinion (no default, not hidden, no group rules) clears
      // the row - so "reset to inherit + show" leaves no residue and the version is stable.
      if (!hasFlagOpinion(rec)) flagGovernance.delete(rec.id);
      else flagGovernance.set(rec.id, rec);
    },
    async listInjectables() {
      return [...injectables.values()];
    },
    async getInjectable(id) {
      return injectables.get(id) ?? null;
    },
    async putInjectable(rec) {
      injectables.set(rec.id, rec);
    },
    async deleteInjectable(id) {
      injectables.delete(id);
    },
    async pendingMigrations() {
      return []; // no schema - the memory store is definitionally always current
    },

    async putLink(link) {
      links.set(link.id, link);
    },
    async putLinkAudited(link, body) {
      const evt = nextEvent(audit[audit.length - 1] ?? null, body, auditMacKey);
      links.set(link.id, link);
      audit.push(evt);
    },
    async getLink(id) {
      return links.get(id) ?? null;
    },
    async revokeLink(id, at) {
      const l = links.get(id);
      if (l) links.set(id, { ...l, revokedAt: at });
    },
    async listLinksBy(createdBy) {
      return [...links.values()].filter((l) => l.createdBy === createdBy);
    },
    async listAllLinks() {
      return [...links.values()];
    },

    setAuditMacKey(key: string) {
      auditMacKey = key;
    },
    async appendAudit(body: AuditEventBody) {
      const evt = nextEvent(audit[audit.length - 1] ?? null, body, auditMacKey);
      audit.push(evt);
      return evt;
    },
    async appendAuditIfTail(expectedTail, body) {
      const tail = audit[audit.length - 1] ?? null;
      if (tail?.seq !== expectedTail?.seq || tail?.hash !== expectedTail?.hash) return null;
      const evt = nextEvent(tail, body, auditMacKey);
      audit.push(evt);
      return evt;
    },
    async listAudit() {
      return [...audit];
    },
    async listAuditBefore(before, limit, filter) {
      const upto = audit.filter(event => (before <= 0 || event.seq < before) && matchesAudit(event, filter));
      return upto.slice(Math.max(0, upto.length - limit));
    },
    async countAudit(filter) {
      return filter ? audit.filter(event => matchesAudit(event, filter)).length : audit.length;
    },
    async ping() {
      return true;
    },
    async listAuditAfter(after, limit) {
      return audit.filter((e) => e.seq > after).slice(0, limit);
    },
    async getSiemCursor() {
      return siemCursor;
    },
    async setSiemCursor(seq) {
      siemCursor = seq;
    },
    async getAuditAnchor() {
      return auditAnchor ? { ...auditAnchor } : null;
    },
    async setAuditAnchor(anchor) {
      auditAnchor = { ...anchor };
    },
    async trimAudit(uptoSeq) {
      const before = audit.length;
      for (let i = audit.length - 1; i >= 0; i--) {
        if ((audit[i] as AuditEvent).seq <= uptoSeq) audit.splice(i, 1);
      }
      return before - audit.length;
    },
    async trimTelemetry(beforeIso) {
      const before = events.length;
      for (let i = events.length - 1; i >= 0; i--) {
        if ((events[i] as StoredEvent).at < beforeIso) events.splice(i, 1);
      }
      return before - events.length;
    },
    async purgeDeletedSessions(beforeIso, limit) {
      // The same rows Postgres removes by hand and by cascade.
      const ids = [...sessions.values()].filter((s) => s.deletedAt && s.deletedAt < beforeIso)
        .sort((a, b) => (a.deletedAt as string).localeCompare(b.deletedAt as string) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit).map((s) => s.id);
      for (const id of ids) {
        await versionMethods.deleteSessionVersions(id);
        for (const [k, t] of commentThreads) {
          if (t.sessionId !== id) continue;
          commentThreads.delete(k);
          for (const s of mentionSends.keys()) if ((JSON.parse(s) as string[])[0] === t.id) mentionSends.delete(s);
        }
        for (const [k, r] of commentReads) if (r.sessionId === id) commentReads.delete(k);
        for (const k of commentReadFloors.keys()) if (k.endsWith(` ${id}`)) commentReadFloors.delete(k);
        for (const [k, n] of commentNotices) if (n.sessionId === id) commentNotices.delete(k);
        for (const [k, a] of documentAgents) if (a.sessionId === id) documentAgents.delete(k);
        for (const k of collabReceipts.keys()) if ((JSON.parse(k) as string[])[0] === id) collabReceipts.delete(k);
        for (const folder of projectFolders.values()) folder.items = folder.items.filter((item) => item.kind !== 'session' || item.ref !== id);
        collabCheckpoints.delete(id); collabJournal.delete(id); collabSnapshots.delete(id); collabOwners.delete(id);
        sessionRevisions.delete(id);
        sessions.delete(id);
      }
      return ids.length;
    },
    async scrubTelemetryUser(userId) {
      let n = 0;
      for (let i = 0; i < events.length; i++) {
        const e = events[i] as StoredEvent;
        if (e.userId === userId) {
          const { userId: _drop, ...rest } = e;
          events[i] = rest;
          n++;
        }
      }
      return n;
    },
    async deleteUser(id) {
      for (const [sub, u] of users) {
        if (u.id === id) {
          for (const [installId, row] of installs) if (row.userIdLastSeen === id) { const { userIdLastSeen: _removed, ...rest } = row; installs.set(installId, rest); }
          users.delete(sub);
          passkeys.forgetUser(id);
          // migration 0040: a membership row goes with its user.
          for (const [k, m] of projectMembers) if (m.userId === id) projectMembers.delete(k);
          // migration 0039: so do its linked sign-ins.
          for (const [k, r] of identities) if (r.userId === id) identities.delete(k);
          // migration 0044: and its access requests.
          dropRequestsWhere((r) => r.userId === id);
          for (const [key, r] of documentAgents) if (r.userId === id || r.createdBy === id) documentAgents.delete(key);
          for (const [key, r] of projectAgents) if (r.createdBy === id) projectAgents.delete(key);
          for (const [key, r] of accountAgents) if (r.createdBy === id) accountAgents.delete(key);
          for (const key of agentCreations.keys()) if (!projectAgents.has(JSON.parse(key)[0])) agentCreations.delete(key);
          forgetCommentState(id, false);
          return true;
        }
      }
      return false;
    },

    async previewUserErasure(id) { return erasurePreview(id); },
    async eraseUserAccount(id) {
      const user = [...users.values()].find((u) => u.id === id);
      if (!user) return { status: 'not-found' };
      if (Object.values(erasurePreview(id).references).some((count) => count > 0)) return { status: 'referenced' };
      // Postgres refuses on its users FK for ANY project_files row, ready or not.
      if ([...projectFiles.values()].some((f) => f.createdBy === id)) return { status: 'referenced' };
      for (const row of await memberSessions.listMemberSessions(id)) await memberSessions.deleteMemberSession(row.key);
      let scrubbed = 0;
      for (let i = 0; i < events.length; i++) {
        const event = events[i]!;
        if (event.userId !== id) continue;
        const { userId: _removed, ...rest } = event;
        events[i] = rest;
        scrubbed++;
      }
      for (const [installId, row] of installs) if (row.userIdLastSeen === id) { const { userIdLastSeen: _removed, ...rest } = row; installs.set(installId, rest); }
      users.delete(user.sub);
      passkeys.forgetUser(id);
      forgetCommentState(id, true);
      for (const [key, r] of documentAgents) if (r.userId === id || r.createdBy === id) documentAgents.delete(key);
      for (const [key, r] of projectAgents) if (r.createdBy === id) projectAgents.delete(key);
      for (const [key, r] of accountAgents) if (r.createdBy === id) accountAgents.delete(key);
      for (const key of agentCreations.keys()) if (!projectAgents.has(JSON.parse(key)[0])) agentCreations.delete(key);
      // An invite link can carry what they typed into a tool: it is turned off and emptied.
      for (const [key, { name: _name, opens: _opens, ...r }] of joinLinks) if (r.createdBy === `user:${id}`) joinLinks.set(key, { ...r, revokedAt: r.revokedAt ?? new Date().toISOString() });
      // Invitations hold the email, and an accepted one keeps admitting it, so
      // the rows this account accepted go with it. Other rows for the address
      // go too unless another account still carries that email.
      const email = user.email.trim().toLowerCase();
      const emailStillUsed = [...users.values()].some((u) => u.email.trim().toLowerCase() === email);
      const goneInvitations = new Set<string>();
      for (const [invId, inv] of invitations) {
        if (inv.acceptedUserId === id || (!emailStillUsed && inv.email === email)) { invitations.delete(invId); goneInvitations.add(invId); }
      }
      // Access requests name the account or its address; a request on an
      // erased invitation goes with it (the foreign key cascades in Postgres).
      dropRequestsWhere((r) => r.userId === id || (!emailStillUsed && r.email === email)
        || (!!r.invitationId && goneInvitations.has(r.invitationId)));
      // A password for the address would sign the person straight back in,
      // and so would one the account's own password sign-ins name under
      // another address.
      const linkedEmails = new Set(!emailStillUsed ? [email] : []);
      for (const r of identities.values()) {
        if (r.userId !== id || !r.identitySub.startsWith('password:')) continue;
        const cred = [...passwordCredentials.values()].find((c) => `password:${c.id}` === r.identitySub);
        if (cred) linkedEmails.add(cred.email);
      }
      for (const e of linkedEmails) {
        passwordCredentials.delete(e);
        for (const [k, l] of passwordLinks) if (l.email === e) passwordLinks.delete(k);
      }
      for (const [k, m] of projectMembers) if (m.userId === id) projectMembers.delete(k);
      for (const [k, r] of identities) if (r.userId === id) identities.delete(k);
      return { status: 'erased', scrubbed };
    },

    async putDeviceCode(rec) {
      pruneDeviceCodes();
      deviceCodes.set(rec.deviceCode, { ...rec });
    },
    async getPendingDeviceCode(userCode) {
      pruneDeviceCodes();
      for (const r of deviceCodes.values()) {
        if (r.userCode === userCode && r.status === 'pending') return { ...r };
      }
      return null;
    },
    async settleDeviceCode(userCode, status, userPayload) {
      pruneDeviceCodes();
      for (const r of deviceCodes.values()) {
        if (r.userCode === userCode && r.status === 'pending') {
          deviceCodes.set(r.deviceCode, { ...r, status, ...(userPayload ? { userPayload } : {}) });
          return true;
        }
      }
      return false;
    },
    async claimDeviceCode(deviceCode) {
      pruneDeviceCodes();
      const r = deviceCodes.get(deviceCode);
      if (!r) return { status: 'expired' };
      if (r.status === 'pending') return { status: 'pending' };
      deviceCodes.delete(deviceCode); // settled rows are single-read
      if (r.status === 'approved' && r.userPayload) return { status: 'approved', userPayload: r.userPayload };
      return { status: 'denied' };
    },
    async listPendingDeviceCodes() {
      pruneDeviceCodes();
      return [...deviceCodes.values()]
        .filter((r) => r.status === 'pending')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((r) => ({ ...r }));
    },

    async putEvents(batch) {
      events.push(...batch);
    },
    async listEvents() {
      return [...events];
    },

    async listMessages() {
      return [...messages.values()];
    },
    async putMessage(msg) {
      messages.set(msg.id, msg);
    },
    async ackMessage(messageId, userId) {
      if (!messages.has(messageId) || !userById(userId)) return;
      const set = acks.get(userId) ?? new Set<string>();
      set.add(messageId);
      acks.set(userId, set);
    },
    async clearAck(messageId, userId) {
      const set = acks.get(userId);
      if (!set) return;
      set.delete(messageId);
      if (set.size === 0) acks.delete(userId);
    },
    async acksFor(userId) {
      return new Set(acks.get(userId) ?? []);
    },
    async ackCounts() {
      const out = new Map<string, number>();
      for (const set of acks.values()) {
        for (const id of set) out.set(id, (out.get(id) ?? 0) + 1);
      }
      return out;
    },

    async recordClient(info: ClientInfo) {
      const bucket = clientBucket(info);
      const row = fleet.get(bucket);
      const now = new Date().toISOString();
      fleet.set(bucket, row ? { ...row, count: row.count + 1, lastSeenAt: now } : { bucket, info, count: 1, lastSeenAt: now });
    },
    async fleetSummary() {
      return [...fleet.values()];
    },
    async upsertInstall(installId, info, userId) {
      const now = new Date().toISOString();
      const row = installs.get(installId);
      installs.set(installId, row
        ? { ...row, info, userIdLastSeen: userId, lastSeenAt: now }
        : { installId, info, userIdLastSeen: userId, firstSeenAt: now, lastSeenAt: now });
    },
    async listInstalls() {
      return [...installs.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    },
    async renameInstall(installId, name) {
      const row = installs.get(installId);
      if (!row) return null;
      const next = { ...row };
      if (name === null) delete next.name; else next.name = name;
      installs.set(installId, next);
      return next;
    },
    async forgetInstall(installId) {
      installs.delete(installId);
    },

    async putChain(chain) {
      chains.set(chain.id, chain);
    },
    async getChain(id) {
      return chains.get(id) ?? null;
    },
    async listChains() {
      return [...chains.values()];
    },
    async deleteChain(id) {
      chains.delete(id);
    },
    async putApproval(approval) {
      approvals.set(approval.id, approval);
    },
    async casApproval(next, expectedRevision) {
      if (next.revision !== expectedRevision + 1) throw new TypeError('approval-revision');
      const stored = approvals.get(next.id);
      if (!stored || approvalRevision(stored) !== expectedRevision) return false;
      approvals.set(next.id, next);
      return true;
    },
    async getApproval(id) {
      return approvals.get(id) ?? null;
    },
    async listApprovals(filter) {
      let out = [...approvals.values()];
      if (filter?.createdBy) out = out.filter((a) => a.createdBy === filter.createdBy);
      if (filter?.state) out = out.filter((a) => a.state === filter.state);
      if (filter?.eligibleGroups) {
        const groups = filter.eligibleGroups;
        out = out.filter((a) => eligibleForCurrentStep(a, groups));
      }
      return out;
    },
    async listExportReviewsForInputs(key) {
      const newest = (a: Approval, b: Approval) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0);
      return [...approvals.values()]
        .filter((a) => a.exportReview?.inputsDigest === key.inputsDigest && a.exportReview.toolId === key.toolId && a.exportReview.format === key.format)
        .sort((a, b) => Number(b.state === 'approved') - Number(a.state === 'approved') || newest(a, b))
        .slice(0, 20);
    },

    async putLifecycle(row) {
      lifecycle.set(row.assetId, row);
    },
    async getLifecycle(assetId) {
      return lifecycle.get(assetId) ?? null;
    },
    async listLifecycle() {
      return [...lifecycle.values()];
    },
    async deleteLifecycle(assetId) {
      lifecycle.delete(assetId);
    },

    async putCredential(row) {
      credentials.set(row.assetId, row);
    },
    async getCredential(assetId) {
      return credentials.get(assetId) ?? null;
    },
    async listCredentials() {
      return [...credentials.values()];
    },
    async deleteCredential(assetId) {
      credentials.delete(assetId);
    },

    async claimCatalogSubmission(key) {
      if (catalogSubmissions.has(key)) return null;
      catalogSubmissions.add(key);
      return async () => { catalogSubmissions.delete(key); };
    },
    async putInstanceAsset(rec) {
      instanceAssets.set(rec.id, rec);
    },
    async getInstanceAsset(id) {
      return instanceAssets.get(id) ?? null;
    },
    async listInstanceAssets() {
      return [...instanceAssets.values()];
    },
    async deleteInstanceAsset(id) {
      instanceAssets.delete(id);
    },
    async putAlias(fromId, toId) {
      aliases.set(fromId, toId);
    },
    async getAlias(fromId) {
      return aliases.get(fromId) ?? null;
    },
    async listAliases() {
      return [...aliases.entries()].map(([fromId, toId]) => ({ fromId, toId }));
    },

    async listCatalogFields() {
      return sortFields([...catalogFields.values()]);
    },
    async putCatalogField(def) {
      catalogFields.set(def.id, def);
    },
    async deleteCatalogField(id) {
      catalogFields.delete(id);
    },
    async listCatalogTagRules() {
      return [...tagRules.values()].sort((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0))
        .map((r) => ({ ...r, hidden: [...r.hidden] }));
    },
    async putCatalogTagRule(rule) {
      tagRules.set(rule.scope, { ...rule, hidden: [...rule.hidden] });
    },
    async deleteCatalogTagRule(scope) {
      tagRules.delete(scope);
    },
    async getFirstExperience() {
      return firstExperience ? structuredClone(firstExperience) : null;
    },
    async putFirstExperience(policy) {
      firstExperience = structuredClone(policy);
    },
    async deleteFirstExperience() {
      firstExperience = null;
    },
    async getAssetMeta(assetId) {
      return assetMeta.get(assetId) ?? null;
    },
    async putAssetMeta(rec) {
      assetMeta.set(rec.assetId, rec);
    },
    async listAssetMeta() {
      return [...assetMeta.values()];
    },
    async deleteAssetMeta(assetId) {
      assetMeta.delete(assetId);
    },

    async listCollections() {
      return sortCollections([...collections.values()]);
    },
    async getCollection(id) {
      return collections.get(id) ?? null;
    },
    async putCollection(rec) {
      collections.set(rec.id, rec);
    },
    async deleteCollection(id) {
      collections.delete(id);
    },

    async listPlacements() { return [...placements.values()].map((p) => structuredClone(p)); },
    async getPlacement(id) { const p = placements.get(id); return p ? structuredClone(p) : null; },
    async savePlacement(rec, expected) {
      if ((placements.get(rec.id)?.revision ?? null) !== expected) return false;
      placements.set(rec.id, structuredClone(rec));
      return true;
    },
    async addPlacementUse(rows) {
      for (const row of rows) {
        if (!placements.has(row.id)) continue;
        const hosts = placementUse.get(row.id) ?? new Map<string, PlacementUseRow>();
        placementUse.set(row.id, hosts);
        const host = hosts.has(row.host) || hosts.size < PLACEMENT_MAX_HOSTS ? row.host : '';
        const before = hosts.get(host);
        hosts.set(host, { id: row.id, host, loads: (before?.loads ?? 0) + row.loads, at: before && before.at > row.at ? before.at : row.at });
      }
    },
    async placementUse() { return summarisePlacementUse([...placementUse.values()].flatMap((hosts) => [...hosts.values()])); },

    async listProgrammes() {
      return sortProgrammes([...programmes.values()]);
    },
    async getProgramme(id) {
      return programmes.get(id) ?? null;
    },
    async putProgramme(rec) {
      programmes.set(rec.id, rec);
    },
    async deleteProgramme(id) {
      programmes.delete(id);
    },
    async listCompanies() {
      return [...companies.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },
    async putCompany(rec) {
      companies.set(rec.id, rec);
    },
    async deleteCompany(id) {
      companies.delete(id);
    },
    async listMemberships(person) {
      return [...memberships.values()].filter(m => !person || m.userId === person.id || m.email === person.email.toLowerCase()).sort((a, b) => a.programmeId.localeCompare(b.programmeId) || a.email.localeCompare(b.email));
    },
    async putMembership(rec) {
      memberships.set(`${rec.programmeId}\n${rec.email}`, rec);
    },
    async listPartnerDomains() {
      return [...partnerDomains.values()].sort((a, b) => a.domain.localeCompare(b.domain));
    },
    async putPartnerDomain(rec) {
      partnerDomains.set(rec.domain, rec);
    },
    async deletePartnerDomain(domain) {
      partnerDomains.delete(domain);
    },
    async listPartnerFolders() {
      return [...partnerFolders.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.path.localeCompare(b.path)
        || a.programmeId.localeCompare(b.programmeId) || (a.companyId ?? '').localeCompare(b.companyId ?? ''));
    },
    async putPartnerFolder(rec) {
      partnerFolders.set(folderKey(rec), rec);
    },
    async deletePartnerFolder(key) {
      partnerFolders.delete(folderKey(key));
    },
    async listAssetRightsMarks() {
      return [...rightsMarks.values()].map((r) => structuredClone(r)).sort((a, b) => a.scope.localeCompare(b.scope));
    },
    async putAssetRightsMark(rec) {
      rightsMarks.set(rec.scope, structuredClone(rec));
    },
    async withAssetLock(assetId, fn) {
      const prior = assetLocks.get(assetId) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => { release = r; });
      const queued = prior.then(() => mine);
      assetLocks.set(assetId, queued);
      await prior;
      try { return await fn(); } finally {
        release();
        if (assetLocks.get(assetId) === queued) assetLocks.delete(assetId);
      }
    },
    async takeAssetRightsMark(scope) {
      const prior = rightsMarks.get(scope);
      if (!prior) return null;
      rightsMarks.delete(scope);
      return structuredClone(prior);
    },
    async addAssetRightsMark(rec) {
      if (rightsMarks.has(rec.scope)) return false;
      rightsMarks.set(rec.scope, structuredClone(rec));
      return true;
    },
    async deleteAssetRightsMark(scope) {
      rightsMarks.delete(scope);
    },
    async listAssetLicences() {
      return [...assetLicences.values()].map((r) => structuredClone(r)).sort((a, b) => a.assetId.localeCompare(b.assetId));
    },
    async putAssetLicence(rec) {
      assetLicences.set(rec.assetId, structuredClone(rec));
    },
    async deleteAssetLicence(assetId) {
      assetLicences.delete(assetId);
    },
    async listRightsChoices() {
      return [...rightsChoices.values()].map((r) => structuredClone(r)).sort((a, b) => a.assetId.localeCompare(b.assetId) || a.group.localeCompare(b.group));
    },
    async putRightsChoice(rec) {
      rightsChoices.set(`${rec.assetId}\n${rec.group}`, structuredClone(rec));
    },
    async deleteRightsChoice(key) {
      rightsChoices.delete(`${key.assetId}\n${key.group}`);
    },
    // One process, one event loop: no await between the audience check and
    // the writes, so each call is whole on its own.
    async putRightsChoicesAudited(records, audience, events) {
      const programme = programmes.get(audience.programmeId);
      const company = audience.companyId ? companies.get(audience.companyId) : undefined;
      if (!programme || programme.createdAt !== audience.programmeCreatedAt
        || (audience.companyId && (!company || company.programmeId !== audience.programmeId || company.createdAt !== audience.companyCreatedAt))) return 'AUDIENCE_GONE';
      if (programme.endedAt || company?.endedAt) return 'AUDIENCE_ENDED';
      for (const rec of records) rightsChoices.set(`${rec.assetId}\n${rec.group}`, structuredClone(rec));
      for (const body of events) audit.push(nextEvent(audit[audit.length - 1] ?? null, body, auditMacKey));
      return null;
    },
    async withdrawRightsChoicesAudited(pick, event) {
      const gone = [...rightsChoices.values()].filter((c) => rightsChoicePicked(c, pick)).sort((a, b) => a.assetId.localeCompare(b.assetId) || a.group.localeCompare(b.group));
      for (const c of gone) {
        rightsChoices.delete(`${c.assetId}\n${c.group}`);
        audit.push(nextEvent(audit[audit.length - 1] ?? null, event(c), auditMacKey));
      }
      return gone.map((c) => structuredClone(c));
    },
    async deleteAudienceWithChoices(target, event) {
      const pick = 'companyId' in target ? { companyId: target.companyId } : { programmeId: target.programmeId };
      const gone = [...rightsChoices.values()].filter((c) => rightsChoicePicked(c, pick)).sort((a, b) => a.assetId.localeCompare(b.assetId) || a.group.localeCompare(b.group));
      for (const c of gone) {
        rightsChoices.delete(`${c.assetId}\n${c.group}`);
        audit.push(nextEvent(audit[audit.length - 1] ?? null, event(c), auditMacKey));
      }
      if ('companyId' in target) companies.delete(target.companyId);
      else programmes.delete(target.programmeId);
      return gone.map((c) => structuredClone(c));
    },
    async getInstanceDefault(key) {
      const rec = instanceDefaults.get(key);
      return rec ? { ...rec } : null;
    },
    async recordInstanceDefault(rec) {
      if (!instanceDefaults.has(rec.key)) instanceDefaults.set(rec.key, { ...rec });
      return { ...instanceDefaults.get(rec.key)! };
    },
    async hasAccounts() {
      return users.size > 0 || apiTokens.size > 0;
    },
    async activeHolds() { return structuredClone([...holds.values()]); },
    async containmentHistory() { return structuredClone([...commands.values()].map(c => c.receipt)); },
    async commitContainment(key, prepare) {
      const commit = commandQueue.then(async () => {
        const previous = commands.get(key);
        const command = await prepare(previous);
        if (previous) return previous.receipt;
        const r = command.receipt;
        const event = nextEvent(audit.at(-1) ?? null, containmentAudit(r), auditMacKey);
        for (const id of r.revokedTokens) {
          const token = apiTokens.get(id);
          if (token && !token.revokedAt) apiTokens.set(id, { ...token, revokedAt: r.at });
        }
        for (const id of r.revokedLinks) {
          const link = links.get(id);
          if (link && !link.revokedAt) links.set(id, { ...link, revokedAt: r.at });
        }
        const end = new Set(r.endSessions);
        for (const u of users.values()) if (end.has(u.id)) users.set(u.sub, { ...u, sessionEpoch: u.sessionEpoch + 1 });
        if (r.action === 'hold') holds.set(r.incident, r.scope);
        if (r.action === 'lift') holds.delete(r.incident);
        commands.set(key, structuredClone(command));
        audit.push(event);
        return r;
      });
      commandQueue = commit.then(() => {}, () => {});
      return structuredClone(await commit);
    },
    async listProgrammeExits(filter) {
      return [...programmeExits.values()]
        .filter((r) => (!filter?.programmeId || r.programmeId === filter.programmeId) && (!filter?.companyId || r.companyId === filter.companyId)
          && (!filter?.state || r.state === filter.state))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map((r) => structuredClone(r));
    },
    async getProgrammeExit(id) {
      const rec = programmeExits.get(id);
      return rec ? structuredClone(rec) : null;
    },
    async putProgrammeExit(rec) {
      programmeExits.set(rec.id, structuredClone(rec));
    },
    async replaceProgrammeExit(next, prev) {
      const stored = programmeExits.get(prev.id);
      if (!stored || next.id !== prev.id || canonicalJson(stored) !== canonicalJson(prev)) return false;
      programmeExits.set(next.id, structuredClone(next));
      return true;
    },
    async deleteProgrammeExits(pick) {
      let n = 0;
      for (const r of [...programmeExits.values()]) {
        if (pick.companyId ? r.companyId !== pick.companyId : !pick.programmeId || r.programmeId !== pick.programmeId) continue;
        programmeExits.delete(r.id);
        n++;
      }
      return n;
    },
    async getCompanyProfile(companyId) {
      const rec = companyProfiles.get(companyId);
      return rec ? structuredClone(rec) : null;
    },
    async listCompanyProfiles() {
      return [...companyProfiles.values()].map((r) => structuredClone(r)).sort((a, b) => a.companyId.localeCompare(b.companyId));
    },
    async saveCompanyProfile(rec, expectRevision) {
      const prior = companyProfiles.get(rec.companyId);
      if ((prior?.revision ?? 0) !== expectRevision) return false;
      companyProfiles.set(rec.companyId, structuredClone({ ...rec, settings: prior?.settings ?? {}, ...(prior?.kit ? { kit: prior.kit } : {}) }));
      const history = companyProfileHistory.get(rec.companyId) ?? [];
      history.push(structuredClone({ companyId: rec.companyId, revision: rec.revision, profile: rec.profile, updatedBy: rec.updatedBy, updatedAt: rec.updatedAt }));
      companyProfileHistory.set(rec.companyId, history);
      return true;
    },
    async putCompanyProfileSettings(companyId, settings) {
      const prior = companyProfiles.get(companyId) ?? { companyId, revision: 0, profile: {}, settings: {}, updatedBy: '', updatedAt: '' };
      companyProfiles.set(companyId, { ...prior, settings: structuredClone(settings) });
    },
    async putCompanyKit(companyId, kit, expectAssetId) {
      const prior = companyProfiles.get(companyId) ?? { companyId, revision: 0, profile: {}, settings: {}, updatedBy: '', updatedAt: '' };
      if ((prior.kit?.assetId ?? null) !== expectAssetId) return false;
      const { kit: _kit, ...rest } = prior;
      companyProfiles.set(companyId, { ...rest, ...(kit ? { kit: structuredClone(kit) } : {}) });
      return true;
    },
    async getCompanyProfileRevision(companyId, revision) {
      const row = (companyProfileHistory.get(companyId) ?? []).find((r) => r.revision === revision);
      return row ? structuredClone(row) : null;
    },
    async listCompanyProfileHistory(companyId) {
      return (companyProfileHistory.get(companyId) ?? []).map((r) => structuredClone(r)).sort((a, b) => a.revision - b.revision);
    },
    async deleteCompanyProfile(companyId) {
      companyProfiles.delete(companyId);
      companyProfileHistory.delete(companyId);
    },

    async listAssetVersions(assetId) {
      return [...assetVersions.values()].filter((v) => v.assetId === assetId).sort((a, b) => a.version - b.version);
    },
    async getAssetVersion(assetId, version) {
      return assetVersions.get(`${assetId} ${version}`) ?? null;
    },
    async putAssetVersion(rec) {
      assetVersions.set(`${rec.assetId} ${rec.version}`, rec);
    },
    async deleteAssetVersion(assetId, version) {
      assetVersions.delete(`${assetId} ${version}`);
    },

    async addSubmitQuota(scope, bytes, count) {
      const prev = submitQuota.get(scope);
      const row = {
        scope,
        bytes: (prev?.bytes ?? 0) + bytes,
        count: (prev?.count ?? 0) + count,
        updatedAt: new Date().toISOString(),
      };
      submitQuota.set(scope, row);
      return row;
    },
    async getSubmitQuota(scope) {
      return submitQuota.get(scope) ?? null;
    },
    async listSubmitQuota() {
      return [...submitQuota.values()];
    },

    async listProviders(options) {
      return [...providers.values()].map(rec => {
        if (options?.includeFragment !== false) return rec;
        const { fragment: _fragment, ...state } = rec.state;
        return { ...rec, state };
      });
    },
    async getProvider(id, options) {
      const rec = providers.get(id);
      if (!rec) return null;
      if (options?.includeFragment !== false) return rec;
      const { fragment: _fragment, ...state } = rec.state;
      return { ...rec, state };
    },
    async putProvider(rec) {
      const prev = providers.get(rec.id);
      // Config fields only: credential + state survive an update untouched.
      providers.set(rec.id, prev
        ? {
            ...rec,
            createdAt: prev.createdAt,
            ...(prev.createdBy ? { createdBy: prev.createdBy } : {}),
            ...(prev.credentialCiphertext ? { credentialCiphertext: prev.credentialCiphertext } : {}),
            ...(prev.credentialFingerprint ? { credentialFingerprint: prev.credentialFingerprint } : {}),
            ...(prev.credentialUpdatedAt ? { credentialUpdatedAt: prev.credentialUpdatedAt } : {}),
            state: prev.state,
          }
        : rec);
    },
    async deleteProvider(id) {
      providers.delete(id);
    },
    async putProviderCredential(id, cred) {
      const p = providers.get(id);
      if (!p) return;
      const { credentialCiphertext: _c, credentialFingerprint: _f, credentialUpdatedAt: _u, credentialExpiresAt: _e, ...rest } = p;
      providers.set(id, cred
        ? {
            ...rest,
            credentialCiphertext: cred.ciphertext, credentialFingerprint: cred.fingerprint, credentialUpdatedAt: cred.updatedAt,
            ...(cred.expiresAt ? { credentialExpiresAt: cred.expiresAt } : {}),
          }
        : rest);
    },
    async putProviderState(id, state) {
      const p = providers.get(id);
      if (p) providers.set(id, { ...p, state });
    },

    async putProject(project) {
      projects.set(project.id, project);
    },
    async getProject(id) {
      return projects.get(id) ?? null;
    },
    async listProjects() {
      return [...projects.values()];
    },
    async observeProjectTransferMetadata(projectId, limits) {
      const bounds = validateProjectTransferMetadataLimits(limits);
      const observed: ProjectTransferMetadata = { sessions: [], files: [], folders: [], members: [], folderLinksTruncated: false };
      // Stop each lane after its sentinel row; never spread or clone a record
      // that carries document metadata, asset configuration or file parts.
      for (const row of sessions.values()) {
        if (row.projectId !== projectId || row.deletedAt) continue;
        observed.sessions.push({ id: row.id, projectId: row.projectId, toolId: row.toolId, toolVersion: row.toolVersion, rev: row.rev, updatedAt: row.updatedAt });
        if (observed.sessions.length > bounds.sessions) break;
      }
      for (const row of projectFiles.values()) {
        if (row.projectId !== projectId || !row.ready) continue;
        observed.files.push({ id: row.id, projectId: row.projectId, size: row.size, checksum: row.checksum, contentType: row.contentType, partCount: row.parts.length });
        if (observed.files.length > bounds.files) break;
      }
      for (const row of projectFolders.values()) {
        if (row.projectId !== projectId) continue;
        observed.folders.push({ id: row.id, projectId: row.projectId, parentId: row.parentId, items: [] });
        if (observed.folders.length > bounds.folders) break;
      }
      for (const row of projectMembers.values()) {
        if (row.projectId !== projectId) continue;
        observed.members.push({ projectId: row.projectId, userId: row.userId, role: row.role, ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}) });
        if (observed.members.length > bounds.members) break;
      }
      const linkLimit = bounds.sessions + bounds.files;
      const links: Array<{ folderId: string; kind: 'session' | 'file'; ref: string }> = [];
      links: for (const folder of projectFolders.values()) {
        if (folder.projectId !== projectId) continue;
        for (const item of folder.items) {
          links.push({ folderId: folder.id, kind: item.kind, ref: item.ref });
          if (links.length > linkLimit) break links;
        }
      }
      const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
      observed.sessions.sort((a, b) => compare(a.id, b.id));
      observed.files.sort((a, b) => compare(a.id, b.id));
      observed.folders.sort((a, b) => compare(a.id, b.id));
      observed.members.sort((a, b) => compare(a.userId, b.userId));
      links.sort((a, b) => compare(a.folderId, b.folderId) || compare(a.kind, b.kind) || compare(a.ref, b.ref));
      const folders = new Map(observed.folders.map(row => [row.id, row]));
      for (const link of links.slice(0, linkLimit)) folders.get(link.folderId)?.items.push({ kind: link.kind, ref: link.ref });
      observed.folderLinksTruncated = links.length > linkLimit;
      return observed;
    },
    async putProjectFolder(folder) {
      const old = projectFolders.get(folder.id);
      if (!projects.has(folder.projectId) || old && (old.projectId !== folder.projectId || old.parentId !== folder.parentId)) throw new Error('Invalid folder project');
      if (folder.parentId && projectFolders.get(folder.parentId)?.projectId !== folder.projectId) throw new Error('Invalid folder parent');
      projectFolders.set(folder.id, structuredClone(old ? { ...old, name: folder.name } : { ...folder, items: [] }));
    },
    async listProjectFolders(projectId) {
      return structuredClone([...projectFolders.values()].filter(f => f.projectId === projectId));
    },
    async assignProjectFolderItem(projectId, folderId, kind, ref) {
      if (folderId && projectFolders.get(folderId)?.projectId !== projectId) throw new Error('Invalid folder');
      for (const folder of projectFolders.values()) if (folder.projectId === projectId) folder.items = folder.items.filter(item => item.kind !== kind || item.ref !== ref);
      if (folderId) projectFolders.get(folderId)!.items.push({ kind, ref });
    },
    async moveProjectFolder(projectId, folderId, parentId) {
      const folder = projectFolders.get(folderId);
      if (!folder || folder.projectId !== projectId) return 'missing';
      const seen = new Set([folderId]); let next = parentId;
      while (next) {
        const parent = projectFolders.get(next);
        if (seen.has(next) || !parent || parent.projectId !== projectId) return 'invalid';
        seen.add(next); next = parent.parentId;
      }
      folder.parentId = parentId; return 'moved';
    },
    async deleteProjectFolder(projectId, folderId) {
      const folder = projectFolders.get(folderId);
      if (!folder || folder.projectId !== projectId) return false;
      const parent = folder.parentId && projectFolders.get(folder.parentId);
      if (parent) parent.items.push(...folder.items);
      for (const child of projectFolders.values()) if (child.projectId === projectId && child.parentId === folderId) child.parentId = folder.parentId;
      projectFolders.delete(folderId);
      return true;
    },
    // No await between the checks and the insert, so this is atomic here.
    async reserveProjectFile(file, limits) {
      if (!projects.has(file.projectId) || projectFiles.has(file.id)) return 'refused';
      const live = liveProjectFiles();
      const used = (projectId?: string) => live.filter((f) => !projectId || f.projectId === projectId).reduce((sum, f) => sum + projectFileCharge(f), 0);
      const pending = live.filter((f) => !f.ready && f.createdBy === file.createdBy);
      if (pending.length >= limits.maxPending || pending.reduce((sum, f) => sum + f.size, file.size) > limits.maxPendingBytes) return 'pending';
      if (used(file.projectId) + projectFileCharge(file) > limits.projectBudgetBytes) return 'project-budget';
      if (used() + projectFileCharge(file) > limits.instanceBudgetBytes) return 'instance-budget';
      projectFiles.set(file.id, structuredClone(file));
      return 'reserved';
    },
    async getProjectFile(id) { return structuredClone(projectFiles.get(id) ?? null); },
    async listProjectFiles(projectId) {
      return [...projectFiles.values()].filter((f) => f.projectId === projectId && f.ready)
        .sort((a, b) => (a.createdAt > b.createdAt ? -1 : a.createdAt < b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((f) => structuredClone(f));
    },
    async listUnfinishedProjectFiles(filter, limit) {
      return [...projectFiles.values()]
        .filter((f) => !f.ready && (!filter.createdBy || f.createdBy === filter.createdBy) && (!filter.projectId || f.projectId === filter.projectId)
          && (!filter.expiredBy || Date.parse(f.expiresAt) <= Date.parse(filter.expiredBy)) && (!filter.activeAt || Date.parse(f.expiresAt) > Date.parse(filter.activeAt)))
        .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit).map((f) => structuredClone(f));
    },
    async projectFileUsage(projectId) {
      const live = liveProjectFiles();
      return {
        projectBytes: live.filter((f) => f.projectId === projectId).reduce((sum, f) => sum + projectFileCharge(f), 0),
        instanceBytes: live.reduce((sum, f) => sum + projectFileCharge(f), 0),
      };
    },
    async touchProjectFile(id, expiresAt) {
      const f = projectFiles.get(id);
      if (!f || !activeProjectFile(f)) return false;
      if (!f.ready && Date.parse(expiresAt) > Date.parse(f.expiresAt)) f.expiresAt = expiresAt;
      return true;
    },
    async completeProjectFile(id) {
      const f = projectFiles.get(id);
      if (!f || (!f.ready && Date.parse(f.expiresAt) <= Date.now())) return false;
      f.ready = true;
      return true;
    },
    async renameProjectFile(projectId, id, name) {
      const file = projectFiles.get(id);
      if (!file || file.projectId !== projectId || !file.ready) return false;
      file.name = name; return true;
    },
    async deleteProjectFile(id) { return projectFiles.delete(id); },
    async listSessionsUsingProjectFile(projectId, fileId) {
      const needle = projectFileAssetId(fileId);
      return [...sessions.values()]
        .filter((s) => s.projectId === projectId && !s.deletedAt && JSON.stringify(s.inputs).includes(needle))
        .sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(({ inputs: _inputs, ...summary }) => structuredClone(summary));
    },
    async listProjectMembers(projectId) {
      return [...projectMembers.values()]
        .filter((m) => m.projectId === projectId)
        .sort((a, b) => (a.addedAt < b.addedAt ? -1 : a.addedAt > b.addedAt ? 1 : a.userId < b.userId ? -1 : 1))
        .map((m) => ({ ...m }));
    },
    async getProjectMember(projectId, userId) {
      const m = projectMembers.get(memberKey(projectId, userId));
      return m ? { ...m } : null;
    },
    async createDocumentAgent(rec) {
      if (!userById(rec.createdBy) || userById(rec.createdBy)?.disabledAt || !projects.has(rec.projectId) || sessions.get(rec.sessionId)?.deletedAt || sessions.get(rec.sessionId)?.projectId !== rec.projectId
        || documentAgents.has(rec.id) || rec.userId !== rec.createdBy) return false;
      if ([...documentAgents.values(), ...projectAgents.values(), ...accountAgents.values()].filter(r => r.createdBy === rec.createdBy && !r.revokedAt && r.expiresAt > rec.createdAt).length >= 16) return false;
      if ([...documentAgents.values()].some(r => r.tokenHash === rec.tokenHash)) return false;
      documentAgents.set(rec.id, { ...rec }); return true;
    },
    async getDocumentAgent(id) { const r = documentAgents.get(id); return r ? { ...r } : null; },
    async findDocumentAgentByHash(hash) { const r = [...documentAgents.values()].find(r => r.tokenHash === hash); return r ? { ...r } : null; },
    async listDocumentAgents(sessionId) { return [...documentAgents.values()].filter(r => r.sessionId === sessionId).map(r => ({ ...r })); },
    async revokeDocumentAgent(id, at) {
      const rec = documentAgents.get(id); if (!rec || rec.revokedAt) return;
      rec.revokedAt = at;
    },
    async createProjectAgent(rec) {
      const creator = userById(rec.createdBy);
      if (!creator || creator.disabledAt || !projects.has(rec.projectId) || rec.userId !== rec.createdBy || projectAgents.has(rec.id)) return false;
      const active = [...documentAgents.values(), ...projectAgents.values(), ...accountAgents.values()].filter(r => r.createdBy === rec.createdBy && !r.revokedAt && r.expiresAt > rec.createdAt);
      if (active.length >= 16 || [...projectAgents.values()].some(r => r.tokenHash === rec.tokenHash)) return false;
      projectAgents.set(rec.id, { ...rec }); return true;
    },
    async getProjectAgent(id) { const rec = projectAgents.get(id); return rec ? { ...rec } : null; },
    async findProjectAgentByHash(hash) { const rec = [...projectAgents.values()].find(r => r.tokenHash === hash); return rec ? { ...rec } : null; },
    async listProjectAgents(projectId) { return [...projectAgents.values()].filter(r => r.projectId === projectId).map(r => ({ ...r })); },
    async revokeProjectAgent(id, at) { const rec = projectAgents.get(id); if (rec && !rec.revokedAt) rec.revokedAt = at; },
    async createAccountAgent(rec) {
      const creator = userById(rec.createdBy);
      if (!creator || creator.disabledAt || rec.userId !== rec.createdBy || accountAgents.has(rec.id)) return false;
      const active = [...documentAgents.values(), ...projectAgents.values(), ...accountAgents.values()].filter(r => r.createdBy === rec.createdBy && !r.revokedAt && r.expiresAt > rec.createdAt);
      if (active.length >= 16 || [...accountAgents.values()].some(r => r.tokenHash === rec.tokenHash)) return false;
      accountAgents.set(rec.id, { ...rec }); return true;
    },
    async getAccountAgent(id) { const rec = accountAgents.get(id); return rec ? { ...rec } : null; },
    async findAccountAgentByHash(hash) { const rec = [...accountAgents.values()].find(r => r.tokenHash === hash); return rec ? { ...rec } : null; },
    async listAccountAgents(userId) { return [...accountAgents.values()].filter(r => r.createdBy === userId).map(r => ({ ...r })); },
    async listAllAccountAgents() { return [...accountAgents.values()].map(r => ({ ...r })); },
    async revokeAccountAgent(id, at) { const rec = accountAgents.get(id); if (rec && !rec.revokedAt) rec.revokedAt = at; },
    async createAgentSession(session, agentId, requestId, digest) {
      const agent = projectAgents.get(agentId), creator = agent && userById(agent.createdBy);
      if (!agent || agent.revokedAt || agent.expiresAt <= new Date().toISOString() || agent.role !== 'editor' || !creator || creator.disabledAt
        || agent.projectId !== session.projectId || agent.createdBy !== session.createdBy) return 'refused';
      const key = JSON.stringify([agentId, requestId]), previous = agentCreations.get(key);
      if (previous) return previous.digest === digest && previous.sessionId === session.id ? 'replayed' : 'conflict';
      if (sessions.has(session.id)) return 'conflict';
      if ([...agentCreations.keys()].filter(key => JSON.parse(key)[0] === agentId).length >= 1000) return 'refused';
      sessions.set(session.id, structuredClone(session)); agentCreations.set(key, { digest, sessionId: session.id }); return 'created';
    },
    async listUserProjectMemberships(userId) {
      return [...projectMembers.values()].filter((m) => m.userId === userId).map((m) => ({ ...m }));
    },
    async putProjectMember(rec) {
      const k = memberKey(rec.projectId, rec.userId);
      const prev = projectMembers.get(k);
      const next: ProjectMemberRecord = prev ? { ...prev, role: rec.role } : { ...rec };
      if (rec.expiresAt) next.expiresAt = rec.expiresAt; else delete next.expiresAt;
      projectMembers.set(k, next);
    },
    async updateProjectMemberRole(projectId, userId, role) {
      const k = memberKey(projectId, userId);
      const prev = projectMembers.get(k);
      if (!prev) return null;
      const next = { ...prev, role };
      projectMembers.set(k, next);
      return { ...next };
    },
    async deleteProjectMember(projectId, userId) {
      return projectMembers.delete(memberKey(projectId, userId));
    },
    async getUsersByIds(ids) {
      const wanted = new Set(ids);
      return [...users.values()].filter((u) => wanted.has(u.id)).map(mapped);
    },
    async getCommentThread(id) { const thread = commentThreads.get(id); return thread ? structuredClone(thread) : null; },
    async listCommentThreads(sessionId) { return [...commentThreads.values()].filter(thread => thread.sessionId === sessionId).map(thread => structuredClone(thread)); },
    async createCommentThread(thread) {
      if (commentThreads.has(thread.id)) return 'exists';
      if (!sessions.has(thread.sessionId) || sessions.get(thread.sessionId)?.deletedAt) return 'limit';
      if ([...commentThreads.values()].filter(value => value.sessionId === thread.sessionId).length >= COMMENT_THREAD_LIMIT) return 'limit';
      commentThreads.set(thread.id, structuredClone(thread)); return 'created';
    },
    async casCommentThread(thread, expectedRevision) {
      const previous = commentThreads.get(thread.id);
      if (!previous || previous.sessionId !== thread.sessionId || previous.revision !== expectedRevision || sessions.get(thread.sessionId)?.deletedAt) return false;
      commentThreads.set(thread.id, structuredClone(thread)); return true;
    },
    async getCommentThreadsByIds(ids) {
      return [...new Set(ids)].flatMap((id) => { const thread = commentThreads.get(id); return thread ? [structuredClone(thread)] : []; });
    },
    async readCommentState(userId, sessionId) {
      const now = new Date().toISOString(), key = `${userId} ${sessionId}`;
      if (!commentReadFloors.has(key) && userById(userId) && sessions.has(sessionId)) commentReadFloors.set(key, now);
      const reads = [...commentReads.values()].filter((r) => r.userId === userId && r.sessionId === sessionId);
      return { reads: Object.fromEntries(reads.map((r) => [r.threadId, r.readAt])), floorAt: commentReadFloors.get(key) ?? now };
    },
    async markCommentsRead(userId, sessionId, entries) {
      if (!userById(userId)) return;
      const now = Date.now();
      for (const { threadId, at } of entries) {
        const thread = commentThreads.get(threadId), ms = Math.min(Date.parse(at), now);
        if (!thread || thread.sessionId !== sessionId || !Number.isFinite(ms)) continue;
        const key = `${userId} ${threadId}`, prev = commentReads.get(key);
        if (prev && Date.parse(prev.readAt) >= ms) continue;
        commentReads.set(key, { userId, threadId, sessionId, readAt: new Date(ms).toISOString() });
      }
    },
    async upsertCommentNotice(n) {
      const at = new Date(n.at).toISOString();
      if (!userById(n.userId) || !commentThreads.has(n.threadId) || !sessions.has(n.sessionId) || !projects.has(n.projectId))
        throw new Error('comment-notice-reference');
      const id = commentNoticeId(n.userId, n.threadId), prev = commentNotices.get(id);
      const kind = n.mentioned || prev?.kind === 'mention' ? 'mention' : n.kind;
      if (!prev) {
        commentNotices.set(id, { id, userId: n.userId, threadId: n.threadId, sessionId: n.sessionId, projectId: n.projectId,
          kind, actorId: n.actorId, messageId: n.messageId, count: 1, createdAt: at });
        return 'created';
      }
      commentNotices.set(id, prev.messageId === n.messageId ? { ...prev, kind } : {
        ...prev, kind, actorId: n.actorId, messageId: n.messageId, count: Math.min(prev.count + 1, COMMENT_NOTICE_COUNT_MAX),
        createdAt: Date.parse(at) > Date.parse(prev.createdAt) ? at : prev.createdAt,
      });
      return 'updated';
    },
    async listCommentNotices(userId, limit) {
      return [...commentNotices.values()].filter((n) => n.userId === userId).sort(noticeOrder)
        .slice(0, noticeListLimit(limit)).map((n) => ({ ...n }));
    },
    async deleteCommentNotices(userId, by) {
      const ids = new Set(by.ids ?? []), threads = new Set(by.threadIds ?? []), sessionIds = new Set(by.sessionIds ?? []);
      let n = 0;
      for (const [k, row] of commentNotices) {
        if (row.userId !== userId || !(ids.has(row.id) || threads.has(row.threadId) || sessionIds.has(row.sessionId))) continue;
        commentNotices.delete(k); n++;
      }
      return n;
    },
    async countNoticesByActorSince(actorId, sinceIso) {
      const since = Date.parse(new Date(sinceIso).toISOString());
      return [...commentNotices.values()].filter((n) => n.actorId === actorId && Date.parse(n.createdAt) >= since).length;
    },
    async pruneCommentNotices(userId, keep, olderThanIso) {
      const cutoff = Date.parse(new Date(olderThanIso).toISOString()), kept = noticeKeepCount(keep);
      const rows = [...commentNotices.values()].filter((n) => n.userId === userId).sort(noticeOrder);
      let n = 0;
      rows.forEach((row, i) => {
        if (i < kept && Date.parse(row.createdAt) >= cutoff) return;
        commentNotices.delete(row.id); n++;
      });
      return n;
    },
    async recordMentionSends(threadId, messageId, userIds, at) {
      const stamp = new Date(at).toISOString();
      if (!commentThreads.has(threadId)) return [];
      return [...new Set(userIds)].filter((userId) => {
        const key = JSON.stringify([threadId, messageId, userId]);
        if (!userById(userId) || mentionSends.has(key)) return false;
        mentionSends.set(key, stamp); return true;
      });
    },
    async forgetMentionSends(threadId, messageId, userIds) {
      let n = 0;
      for (const userId of new Set(userIds)) if (mentionSends.delete(JSON.stringify([threadId, messageId, userId]))) n++;
      return n;
    },
    async putSession(session) {
      if ((collabOwners.get(session.id)?.until ?? 0) > Date.now()) throw new Error('collab-active');
      sessions.set(session.id, session);
    },
    async casSession(next, expectedRev) {
      const cur = sessions.get(next.id);
      if (!cur || cur.rev !== expectedRev || cur.deletedAt || (collabOwners.get(next.id)?.until ?? 0) > Date.now()) return false;
      // `deletedAt` is carried from the STORED row, never from the candidate: a CAS
      // must not be a way to resurrect a tombstone, whatever the caller's copy says.
      sessions.set(next.id, { ...next, ...(cur.deletedAt ? { deletedAt: cur.deletedAt } : {}) });
      return true;
    },
    async putDesignFieldReply(reply) {
      if (fieldReplies.has(reply.id)) return 'exists';
      const pending = [...fieldReplies.values()].filter(r => r.sessionId === reply.sessionId && r.state === 'pending');
      if (pending.length >= MAX_PENDING_DESIGN_REPLIES) return 'full';
      fieldReplies.set(reply.id, structuredClone(reply));
      return 'saved';
    },
    async getDesignFieldReply(id) { return structuredClone(fieldReplies.get(id) ?? null); },
    async listDesignFieldReplies(sessionId) {
      return [...fieldReplies.values()].filter(r => r.sessionId === sessionId && r.state === 'pending').map(r => structuredClone(r));
    },
    async declineDesignFieldReply(sessionId, id, at) {
      const reply = fieldReplies.get(id);
      if (reply?.sessionId !== sessionId || reply.state !== 'pending') return false;
      fieldReplies.set(id, { ...reply, state: 'declined', decidedAt: at, payload: { ...reply.payload, changes: {} } });
      return true;
    },
    async commitSessionRevision(commit) {
      const write = sessionRevisionCommitVersion(commit);
      const { next, expectedRev } = commit;
      const current = (): boolean => {
        const cur = sessions.get(next.id);
        return !!cur && cur.rev === expectedRev && !cur.deletedAt && (collabOwners.get(next.id)?.until ?? 0) <= Date.now();
      };
      // Under the version lock, as Postgres takes it, so the version is planned
      // against rows no other write can change before it is stored.
      return serialVersions(async (): Promise<SessionRevisionCommitResult> => {
        if (!current()) return { committed: false };
        const staged = write ? await stageVersion(write) : undefined;
        // Every check and every step that can throw runs before the first change,
        // and nothing below awaits, so no other writer can move the row in between.
        if (!current()) return { committed: false };
        const completeReply = commit.fieldReply && prepareReply(next, commit.fieldReply, next.updatedAt);
        if (commit.fieldReply && !completeReply) return { committed: false };
        const event = commit.audit ? nextEvent(audit[audit.length - 1] ?? null, commit.audit, auditMacKey) : undefined;
        const { deletedAt: _deletedAt, ...head } = next;
        const revision: SessionRevision = { sessionId: next.id, rev: next.rev, inputs: next.inputs, meta: next.meta, actor: commit.actor, at: next.updatedAt };
        const kept = [...(sessionRevisions.get(next.id) ?? []).filter((r) => r.rev !== next.rev), revision].sort((a, b) => a.rev - b.rev);
        sessions.set(next.id, head);
        sessionRevisions.set(next.id, kept.slice(-SESSION_REVISION_LIMIT));
        const version = staged ? ('answer' in staged ? staged.answer : staged.apply()) : undefined;
        if (event) audit.push(event);
        completeReply?.();
        return { committed: true, session: { ...head }, ...(version !== undefined ? { version } : {}) };
      });
    },
    async getSession(id) {
      return sessions.get(id) ?? null;
    },
    async listSessions(projectId) {
      return [...sessions.values()].filter((s) => s.projectId === projectId && !s.deletedAt);
    },
    async listSessionSummaries(projectId) {
      return [...sessions.values()]
        .filter((s) => s.projectId === projectId && !s.deletedAt)
        .map(({ inputs: _inputs, ...summary }) => structuredClone(summary));
    },
    async projectSessionStats(projectId) {
      const stats = new Map<string, { projectId: string; count: number; updatedAt: string; updatedBy: string }>();
      for (const s of sessions.values()) {
        if (s.deletedAt || (projectId !== undefined && s.projectId !== projectId)) continue;
        const prev = stats.get(s.projectId);
        if (!prev) stats.set(s.projectId, { projectId: s.projectId, count: 1, updatedAt: s.updatedAt, updatedBy: s.updatedBy });
        else {
          prev.count += 1;
          if (s.updatedAt > prev.updatedAt) { prev.updatedAt = s.updatedAt; prev.updatedBy = s.updatedBy; }
        }
      }
      return [...stats.values()];
    },
    async listSessionsFiltered(filter) {
      return [...sessions.values()].filter((s) =>
        !s.deletedAt &&
        (filter.projectId === undefined || s.projectId === filter.projectId) &&
        (filter.toolId === undefined || s.toolId === filter.toolId));
    },
    async appendSessionRevision(rev) {
      const list = sessionRevisions.get(rev.sessionId) ?? [];
      // Idempotent replay (plans/08 §8): the same op twice yields one revision.
      const next = [...list.filter((r) => r.rev !== rev.rev), rev].sort((a, b) => a.rev - b.rev);
      sessionRevisions.set(rev.sessionId, next.slice(-SESSION_REVISION_LIMIT));
    },
    async listSessionRevisions(sessionId) {
      return [...(sessionRevisions.get(sessionId) ?? [])].sort((a, b) => b.rev - a.rev);
    },

    // Durable room ownership, convergence checkpoints, journal and receipts.
    async claimCollab(sessionId, owner, ttlMs) {
      const session = sessions.get(sessionId), held = collabOwners.get(sessionId);
      if (!session || session.deletedAt || held && held.owner !== owner && held.until > Date.now()) return false;
      collabOwners.set(sessionId, { owner, until: Date.now() + ttlMs }); return true;
    },
    async releaseCollab(sessionId, owner) {
      if (collabOwners.get(sessionId)?.owner === owner) collabOwners.delete(sessionId);
    },
    async collabLeaseActive(sessionId) {
      return sessions.has(sessionId) && (collabOwners.get(sessionId)?.until ?? 0) > Date.now();
    },
    async getCollabCheckpoint(sessionId) { return structuredClone(collabCheckpoints.get(sessionId) ?? null); },
    async getCollabJournal(sessionId, afterRevision) {
      return structuredClone((collabJournal.get(sessionId) ?? []).filter(row => row.revision > afterRevision));
    },
    async getCollabReceipts(sessionId, principal, ids) {
      return ids.flatMap(id => { const r = collabReceipts.get(receiptKey(sessionId, principal, id)); return r ? [structuredClone(r)] : []; });
    },
    async commitCollab(batch) {
      const session = sessions.get(batch.sessionId), held = collabOwners.get(batch.sessionId);
      if (!session || session.deletedAt || session.rev !== batch.expectedRev || held?.owner !== batch.owner || held.until <= Date.now())
        throw new Error('collab-owner-conflict');
      for (const r of batch.receipts) if (collabReceipts.has(receiptKey(batch.sessionId, batch.principal, r.id))) throw new Error('collab-receipt-conflict');
      const rev = session.rev + 1, at = new Date().toISOString();
      const saved = collabCheckpoints.get(session.id);
      if (!batch.checkpoint && saved?.headRevision !== batch.expectedRev) throw new Error('collab-checkpoint-required');
      const inputs = structuredClone(batch.inputs), checkpoint = structuredClone(batch.checkpoint), ops = structuredClone(batch.ops);
      const completeReply = batch.fieldReply && prepareReply(session, batch.fieldReply, at);
      if (batch.fieldReply && !completeReply) throw new Error('field-reply-conflict');
      sessions.set(session.id, { ...session, inputs, rev, updatedAt: at, updatedBy: batch.updatedBy });
      completeReply?.();
      if (checkpoint) {
        collabCheckpoints.set(session.id, { revision: rev, headRevision: rev, checkpoint });
        collabJournal.delete(session.id);
      } else {
        collabCheckpoints.set(session.id, { ...saved!, headRevision: rev });
        collabJournal.set(session.id, [...(collabJournal.get(session.id) ?? []), { revision: rev, ops }]);
      }
      for (const r of batch.receipts) collabReceipts.set(receiptKey(session.id, batch.principal, r.id), { ...r, revision: rev });
      return rev;
    },
    async commitCollabReceipts(batch) {
      if (batch.receipts.some(r => r.accepted)) throw new Error('collab-accepted-receipt-needs-commit');
      const session = sessions.get(batch.sessionId), held = collabOwners.get(batch.sessionId);
      if (!session || session.deletedAt || session.rev !== batch.expectedRev || held?.owner !== batch.owner || held.until <= Date.now())
        throw new Error('collab-owner-conflict');
      for (const r of batch.receipts) if (collabReceipts.has(receiptKey(batch.sessionId, batch.principal, r.id))) throw new Error('collab-receipt-conflict');
      for (const r of batch.receipts) collabReceipts.set(receiptKey(session.id, batch.principal, r.id), { ...r, revision: batch.expectedRev });
    },

    async putCollabSnapshot(snap) {
      collabSnapshots.set(snap.sessionId, { ...snap, inputs: structuredClone(snap.inputs) });
    },
    async getCollabSnapshot(sessionId) {
      const row = collabSnapshots.get(sessionId);
      return row ? { ...row, inputs: structuredClone(row.inputs) } : null;
    },
    async deleteCollabSnapshot(sessionId) {
      collabSnapshots.delete(sessionId);
    },

    // The sharing ladder (migration 0060; lolly plan 299 M1).
    async setProjectMemberExpiry(projectId, userId, expiresAt) {
      const k = memberKey(projectId, userId);
      const prev = projectMembers.get(k);
      if (!prev) return null;
      const next: ProjectMemberRecord = { ...prev };
      if (expiresAt) next.expiresAt = expiresAt; else delete next.expiresAt;
      projectMembers.set(k, next);
      return { ...next };
    },
    async listShareGroups() {
      return [...shareGroups.values()].map(liveShareGroup).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
    },
    async getShareGroup(id) {
      const g = shareGroups.get(id);
      return g ? liveShareGroup(g) : null;
    },
    async putShareGroup(group) {
      shareGroups.set(group.id, structuredClone(group));
    },
    async deleteShareGroup(id) {
      shareGroups.delete(id);
      for (const u of users.values()) {
        if (u.shareGroups?.includes(id)) users.set(u.sub, { ...u, shareGroups: u.shareGroups.filter((g) => g !== id) });
      }
    },
    async listShareGroupMembers(id) {
      return [...users.values()].filter((u) => u.shareGroups?.includes(id)).map(mapped);
    },
    async setUserShareGroups(userId, ids) {
      const u = userById(userId);
      if (!u) return null;
      const next: UserRecord = { ...u, shareGroups: [...new Set(ids.filter(Boolean))] };
      users.set(u.sub, next);
      return mapped(next);
    },
    async addUserShareGroup(userId, groupId) {
      const u = userById(userId);
      if (!u || !shareGroups.has(groupId)) return null;
      if (u.shareGroups?.includes(groupId)) return mapped(u);
      const next: UserRecord = { ...u, shareGroups: [...(u.shareGroups ?? []), groupId] };
      users.set(u.sub, next);
      return mapped(next);
    },
    async removeUserShareGroup(userId, groupId) {
      const u = userById(userId);
      if (!u) return null;
      const next: UserRecord = { ...u, shareGroups: (u.shareGroups ?? []).filter((g) => g !== groupId) };
      users.set(u.sub, next);
      return mapped(next);
    },
    async listProjectUserState(userId) {
      // Rows go with the person and with the project, as the foreign keys do in Postgres.
      return [...projectUserState.values()]
        .filter((r) => r.userId === userId && userById(userId) && projects.has(r.projectId))
        .map((r) => ({ ...r }));
    },
    async putProjectUserState(userId, projectId, change) {
      const key = `${userId} ${projectId}`;
      const next: ProjectUserStateRecord = { ...(projectUserState.get(key) ?? { userId, projectId }) };
      if (change.listed !== undefined) { if (change.listed) next.listed = change.listed; else delete next.listed; }
      if (change.lastOpenedAt) next.lastOpenedAt = change.lastOpenedAt;
      projectUserState.set(key, next);
      return { ...next };
    },
    ...versionMethods,
  };
}

type VersionMethods = 'configureVersionLimits' | 'putSessionVersion' | 'listSessionVersions' | 'listVersionHistory' | 'getSessionVersion'
  | 'annotateSessionVersion' | 'deleteSessionVersion' | 'deleteSessionVersions';
/** A planned version write: the answer when nothing is to be stored, or the
 *  synchronous step that stores it. */
type StagedVersion = { answer: SessionVersionPut } | { apply(): SessionVersionPut };

/**
 * Session versions (plan 76 M4 R2): the memory twin of migration 0053's two
 * tables and 0072's annotation columns. Writes run one at a time, as the Postgres
 * driver's lock makes them, and the rules are the shared `planSessionVersionPut`
 * and `planSessionVersionAnnotate`. A session commit plans its version in the
 * same queue (`serial` and `stage`), as the Postgres commit takes the same lock.
 */
function createMemoryVersions(sessions: ReadonlyMap<string, SessionRecord>): Pick<Store, VersionMethods> & {
  /** Run `work` with no other version write or delete in progress. */
  serial<T>(work: () => Promise<T>): Promise<T>;
  /** Plan one normalized write against the stored rows; call inside `serial`. */
  stage(w: SessionVersionWrite & { at: string }): Promise<StagedVersion>;
} {
  type Stored = Omit<SessionVersion, 'inputs' | 'bytes'> & { digest: string; requestId?: string; keptBy?: string };
  const versions = new Map<string, Stored>(); // by id
  const contents = new Map<string, { sessionId: string; digest: string; inputs: Record<string, unknown>; bytes: number }>(); // `${sessionId} ${digest}`
  const contentKey = (sessionId: string, digest: string): string => `${sessionId} ${digest}`;
  let limits: SessionVersionLimits = resolveVersionLimits({});
  let writes: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = writes.then(work);
    writes = run.catch(() => undefined);
    return run;
  };
  const rowOf = (v: Stored): SessionVersionRow => ({ id: v.id, sessionId: v.sessionId, kind: v.kind, digest: v.digest, at: v.at,
    ...(v.createdBy !== undefined ? { createdBy: v.createdBy } : {}), ...(v.requestId !== undefined ? { requestId: v.requestId } : {}),
    ...(v.beforeId !== undefined ? { beforeId: v.beforeId } : {}), ...(v.label !== undefined ? { label: v.label } : {}),
    ...(v.pinned ? { pinned: true } : {}), ...(v.keptBy !== undefined ? { keptBy: v.keptBy } : {}) });
  const summary = (v: Stored): SessionVersionSummary => ({
    id: v.id, sessionId: v.sessionId, rev: v.rev, kind: v.kind, ...(v.label !== undefined ? { label: v.label } : {}),
    contributors: structuredClone(v.contributors), ...(v.createdBy !== undefined ? { createdBy: v.createdBy } : {}),
    ...(v.restoredFrom !== undefined ? { restoredFrom: v.restoredFrom } : {}), ...(v.beforeId !== undefined ? { beforeId: v.beforeId } : {}),
    bytes: contents.get(contentKey(v.sessionId, v.digest))?.bytes ?? 0, at: v.at, pinned: v.pinned, annotationRev: v.annotationRev,
  });
  const own = (sessionId: string): Stored[] => [...versions.values()].filter((v) => v.sessionId === sessionId);
  /** Delete versions as Postgres would: references to them become unset, then
   *  the contents no version uses any more go. */
  const drop = (ids: Iterable<string>): number => {
    const gone = new Set(ids), touched = new Set<string>();
    let count = 0;
    for (const id of gone) {
      const v = versions.get(id);
      if (!v) continue;
      touched.add(v.sessionId); versions.delete(id); count++;
    }
    for (const v of versions.values()) {
      if (v.restoredFrom !== undefined && gone.has(v.restoredFrom)) delete v.restoredFrom;
      if (v.beforeId !== undefined && gone.has(v.beforeId)) delete v.beforeId;
    }
    const used = new Set([...versions.values()].map((v) => contentKey(v.sessionId, v.digest)));
    for (const [key, c] of contents) if (touched.has(c.sessionId) && !used.has(key)) contents.delete(key);
    return count;
  };

  const stage = async (w: SessionVersionWrite & { at: string }): Promise<StagedVersion> => {
    const session = sessions.get(w.sessionId);
    if (!session || session.deletedAt) throw new Error('session-gone');
    for (const ref of [w.restoredFrom, w.beforeId]) if (ref !== undefined && versions.get(ref)?.sessionId !== w.sessionId) throw new Error('version-reference');
    const content = sessionVersionContent(w.inputs);
    const id = sessionVersionId();
    const mine = own(w.sessionId);
    const plan = await planSessionVersionPut(w, id, content, {
      rows: mine.map(rowOf),
      contents: new Map([...contents.values()].filter((c) => c.sessionId === w.sessionId).map((c) => [c.digest, c.bytes])),
      instanceBytes: async () => [...contents.values()].reduce((sum, c) => sum + c.bytes, 0),
      instanceRows: async () => ({ rows: [...versions.values()].map(rowOf), contents: new Map([...contents].map(([key, c]) => [key, c.bytes])) }),
    }, limits);
    if (plan.action === 'refuse') return { answer: plan.reason };
    if (plan.action === 'return') return { answer: { version: summary(versions.get(plan.id)!), created: false } };
    if (plan.action === 'skip') {
      const latest = mine.sort(newestVersionFirst)[0];
      return { answer: latest ? { version: summary(latest), created: false } : 'version-space' };
    }
    // Cloned now, so the step that stores them cannot fail half way.
    const { inputs: _inputs, keep: _keep, ...fields } = w;
    const stored: Stored = { ...structuredClone(fields), id, digest: content.digest, pinned: false, annotationRev: 0 };
    const newContent = plan.contentIsNew ? { sessionId: w.sessionId, digest: content.digest, inputs: structuredClone(w.inputs), bytes: content.bytes } : undefined;
    return {
      apply: () => {
        if (newContent) contents.set(contentKey(w.sessionId, content.digest), newContent);
        versions.set(id, stored);
        drop(plan.drops);
        return { version: summary(stored), created: true };
      },
    };
  };

  return {
    serial,
    stage,
    configureVersionLimits(next) { limits = resolveVersionLimits(next); },
    putSessionVersion(input) {
      return serial(async (): Promise<SessionVersionPut> => {
        const staged = await stage(normalizeSessionVersionWrite(input));
        return 'answer' in staged ? staged.answer : staged.apply();
      });
    },
    async listSessionVersions(sessionId, opts) {
      const rows = own(sessionId).sort(newestVersionFirst);
      let start = 0;
      if (opts.before !== undefined) {
        start = rows.findIndex((v) => v.id === opts.before) + 1;
        if (start === 0) return [];
      }
      return rows.slice(start, start + versionListLimit(opts.limit)).map(summary);
    },
    async listVersionHistory(q) {
      const projects = new Set(q.projectIds), except = new Set(q.exceptSessionIds ?? []), kinds = q.kinds ? new Set(q.kinds) : null;
      const found: Array<{ v: Stored; s: SessionRecord }> = [];
      for (const v of versions.values()) {
        const s = sessions.get(v.sessionId);
        if (!s || s.deletedAt || !projects.has(s.projectId) || except.has(s.id)) continue;
        if ((q.toolId !== undefined && s.toolId !== q.toolId) || (kinds && !kinds.has(v.kind)) || (q.kept && !versionKept(v))) continue;
        if ((q.from !== undefined && v.at < q.from) || (q.to !== undefined && v.at > q.to)) continue;
        // Older than the cursor: later in newest-first order.
        if (q.after && newestVersionFirst(v, q.after) <= 0) continue;
        found.push({ v, s });
      }
      return found.sort((a, b) => newestVersionFirst(a.v, b.v)).slice(0, versionListLimit(q.limit))
        .map(({ v, s }) => versionHistoryEntry(summary(v), s));
    },
    async getSessionVersion(sessionId, id) {
      const v = versions.get(id);
      if (!v || v.sessionId !== sessionId) return null;
      const inputs = contents.get(contentKey(sessionId, v.digest))?.inputs ?? {};
      return { ...summary(v), inputs: structuredClone(inputs), meta: structuredClone(v.meta) };
    },
    annotateSessionVersion(sessionId, id, input) {
      return serial(async (): Promise<SessionVersionAnnotate> => {
        const change = normalizeSessionVersionAnnotation(input);
        const session = sessions.get(sessionId);
        if (!session || session.deletedAt) throw new Error('session-gone');
        const v = versions.get(id);
        if (!v || v.sessionId !== sessionId) return 'not-found';
        const plan = planSessionVersionAnnotate(own(sessionId).map(rowOf), rowOf(v), v.annotationRev, change);
        if (plan.action === 'refuse') return plan.reason;
        if (plan.action === 'same') return { version: summary(v), changed: false };
        if (plan.label !== undefined) v.label = plan.label; else delete v.label;
        if (plan.keptBy !== undefined) v.keptBy = plan.keptBy; else delete v.keptBy;
        v.pinned = plan.pinned;
        v.annotationRev += 1;
        return { version: summary(v), changed: true };
      });
    },
    deleteSessionVersion(sessionId, id) {
      return serial(async () => {
        const v = versions.get(id);
        if (!v || v.sessionId !== sessionId) return false;
        const ids = new Set([id]);
        if (v.beforeId !== undefined) ids.add(v.beforeId);
        for (const r of versions.values()) if (r.sessionId === sessionId && r.beforeId === id) ids.add(r.id);
        drop(ids);
        return true;
      });
    },
    deleteSessionVersions(sessionId) {
      return serial(async () => {
        const count = drop(own(sessionId).map((v) => v.id));
        for (const [key, c] of contents) if (c.sessionId === sessionId) contents.delete(key);
        return count;
      });
    },
  };
}
