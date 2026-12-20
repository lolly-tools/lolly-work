// SPDX-License-Identifier: MPL-2.0
/**
 * Server-projected support reason tree (Plan 87: "Help one person finish their task").
 *
 * Evaluates live effective permissions, invitations, access requests, approvals,
 * partner programme memberships, render receipts and delivery records without
 * impersonation or leaking hidden content, secrets or unrelated tenants.
 */
import type { InstanceConfig } from '../config/instance.ts';
import { currentStep, isEligible, type Approval } from '../approvals/engine.ts';
import { approversFor, invitationLive } from '../access/requests.ts';
import type { RequestDeps } from '../access/types.ts';
import type { DeliveryRecord } from '../delivery/types.ts';
import { resolveInvitePolicy } from '../policy/invites.ts';
import { toolVisibleWithGrants } from '../policy/overlay.ts';
import { membershipEnded, type CompanyRecord, type MembershipRecord } from '../programmes/people.ts';
import {
  COMPANY_GROUP_PREFIX,
  isCompanyGroup,
  isEnded,
  isPartnerGroup,
  isProgrammeScoped,
  PROGRAMME_GROUP_PREFIX,
  programmeGroupsOf,
  type ProgrammeRecord,
} from '../programmes/types.ts';
import {
  denialCode,
  evaluate,
  grantDecision,
  partnerActionClosed,
  roleAllows,
  type Grant,
  type PrincipalCtx,
  type Role,
} from '../rbac/evaluate.ts';
import {
  accessAtLeast,
  canSeeProject,
  effectiveProjectAccess,
  grantLive,
  projectRelation,
  type ProjectAccess,
} from '../rbac/project-access.ts';
import type { RenderRecord } from '../renders/types.ts';
import type {
  AccessRequestRecord,
  InvitationRecord,
  ProjectMemberRecord,
  ProjectRecord,
  Store,
  UserRecord,
} from '../store/types.ts';
import { maskedIdentity, redactText, sanitizeSafeReply } from './redact.ts';
import { mintCaseReference, type SupportCaseCoords, type SupportQuestion } from './reference.ts';
import { buildSafeReplyPreview, type SupportReasonCode, type SupportReplyLanguage } from './replies.ts';
import { principalOf, resolveSupportCapabilities, type SupportCapabilities, type SupportTier } from './roles.ts';

export class SupportHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (detail) this.detail = detail;
  }
}

export interface SupportExplainInput {
  question: SupportQuestion;
  reference?: string;
  email?: string;
  userId?: string;
  signedInEmail?: string;
  projectId?: string;
  campaignId?: string;
  invitationId?: string;
  accessRequestId?: string;
  renderId?: string;
  deliveryId?: string;
  approvalId?: string;
  action?: string;
  toolId?: string;
  programmeId?: string;
  language?: string;
  localDeviceHint?: boolean;
}

export interface SupportReasonNode {
  code: SupportReasonCode;
  category: 'identity' | 'policy' | 'project' | 'approval' | 'export' | 'scope' | 'resolved';
  severity: 'blocker' | 'context' | 'info' | 'resolved';
  title: string;
  detail: string;
  permittedToShow: true;
}

export type SupportRepairAction =
  | 'reissue_invitation'
  | 'approve_access_request'
  | 're_enable_account';

export interface SupportPermittedFix {
  action: SupportRepairAction;
  label: string;
  description: string;
  targetId: string;
  requiresConfirmation: true;
  requiresReason: true;
  requiresAudienceReview: boolean;
  audienceSummary: string[];
  role?: 'viewer' | 'commenter' | 'editor' | 'manager';
}

export interface SupportExplanation {
  version: 1;
  question: SupportQuestion;
  evaluatedAt: string;
  caller: {
    tier: SupportTier;
    canGrantAccess: boolean;
    canReissueInvite: boolean;
    canApproveRequests: boolean;
    canManageUsers: boolean;
    canInspectProgrammes: boolean;
    canViewHiddenProjects: boolean;
  };
  identityCheck: {
    status: 'matched' | 'mismatch' | 'disabled' | 'not-found' | 'restricted' | 'not-specified';
    maskedTarget: string | null;
    maskedTargetSpoken: string | null;
    maskedSignedIn: string | null;
    maskedSignedInSpoken: string | null;
    accountStatus: 'active' | 'disabled' | 'invited-pending' | 'invited-expired' | 'invited-revoked' | 'unknown' | 'restricted';
    programmes: Array<{
      id: string;
      name: string;
      companyId?: string;
      companyName?: string;
      status: 'active' | 'ended';
    }>;
  };
  sampleContext: {
    mode: 'read-only-sample';
    impersonation: false;
    requestedAction: string;
    projectLabel: string | null;
    effectiveProjectRole: string | null;
    sampleNote: string;
  };
  outcome: 'resolved' | 'action-needed' | 'handoff-required' | 'restricted' | 'unknown-local';
  primaryCause: SupportReasonNode;
  reasonTree: SupportReasonNode[];
  knowledgeLimits: string[];
  applicantView: {
    summary: string;
    nextSteps: string[];
  };
  agentView: {
    summary: string;
    facts: Array<{ label: string; value: string }>;
    whoCanHelp: string;
  };
  permittedFix: SupportPermittedFix | null;
  safeReply: {
    language: SupportReplyLanguage;
    direction: 'ltr' | 'rtl';
    text: string;
    autoSendSupported: false;
  };
  diagnosticReference: {
    code: string;
    grantsAuthority: false;
    rechecksPermissions: true;
    summary: string;
  };
}

export interface SupportExplainDeps {
  store: Store;
  config: InstanceConfig;
  accessDeps: RequestDeps;
  referenceSecret: string;
  inviteGroupsRefusal?: (actor: UserRecord, groups: readonly string[]) => Promise<{ status: number; code: string; message: string } | null>;
  now?: () => number;
}

function invitationState(inv: InvitationRecord, nowMs: number): 'pending' | 'accepted' | 'revoked' | 'expired' {
  if (inv.revokedAt) return 'revoked';
  if (inv.acceptedAt) return 'accepted';
  if (inv.expiresAt && Date.parse(inv.expiresAt) <= nowMs) return 'expired';
  return 'pending';
}

function inferRequestedAction(input: SupportExplainInput): string {
  const raw = input.action?.trim();
  if (raw) return raw;
  if (input.toolId) return 'tool.use';
  if (input.question === 'export') return 'export.download';
  if (input.projectId || input.campaignId) return 'project.open';
  return 'workspace.access';
}

function defaultActionToRbac(action: string, toolId?: string): { rbacAction: string; selectors: string[] } {
  switch (action) {
    case 'open':
    case 'project.open':
    case 'campaign.open':
      return { rbacAction: 'session.view', selectors: ['*'] };
    case 'edit':
    case 'project.edit':
      return { rbacAction: 'session.edit', selectors: ['*'] };
    case 'tool.use':
      return { rbacAction: 'tool.use', selectors: toolId ? [`tool:${toolId}`, '*'] : ['*'] };
    case 'export.download':
      return { rbacAction: 'export.download', selectors: toolId ? [`tool:${toolId}`, '*'] : ['*'] };
    case 'delivery.create':
      return { rbacAction: 'delivery.create', selectors: ['*'] };
    case 'approval.act':
      return { rbacAction: 'approval.act', selectors: ['*'] };
    default:
      return { rbacAction: action, selectors: toolId ? [`tool:${toolId}`, '*'] : ['*'] };
  }
}

function programmeIdsFromGroups(groups: readonly string[]): string[] {
  return programmeGroupsOf(groups).map((g) => g.slice(PROGRAMME_GROUP_PREFIX.length));
}

function companyIdsFromGroups(groups: readonly string[]): string[] {
  return groups.filter(isCompanyGroup).map((g) => g.slice(COMPANY_GROUP_PREFIX.length));
}

function approvalIndicatesMissingProof(approval: Approval): boolean {
  const comments = approval.actions
    .filter((a) => a.action === 'reject' && typeof a.comment === 'string')
    .map((a) => a.comment!.toLowerCase());
  return comments.some((c) => /\b(proof|missing|attachment|file|evidence)\b/.test(c));
}

/**
 * Evaluate a support question against live store records and return a strictly
 * redacted, permission-filtered explanation with sample context.
 */
export async function explainSupportCase(
  deps: SupportExplainDeps,
  caller: UserRecord,
  input: SupportExplainInput,
): Promise<SupportExplanation> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const workspace = deps.config.instance.name;

  const [grants, programmes, companies, memberships] = await Promise.all([
    deps.store.listGrants(),
    deps.store.listProgrammes(),
    deps.store.listCompanies(),
    deps.store.listMemberships(),
  ]);

  const caps = resolveSupportCapabilities(caller, grants, deps.config, programmes);
  if (!caps.canUseSupportDesk) {
    throw new SupportHttpError(403, 'FORBIDDEN', 'Your current role does not have access to support diagnostics.');
  }

  const permittedProgrammeSet = new Set(caps.permittedProgrammeIds);
  const programmeById = new Map<string, ProgrammeRecord>(programmes.map((p) => [p.id, p]));
  const companyById = new Map<string, CompanyRecord>(companies.map((c) => [c.id, c]));

  // Track hidden values that must never appear in agent output or copied replies.
  const forbiddenValues: string[] = [];

  // 1. Resolve referenced objects and independently check tenant isolation
  // for EVERY supplied identity / record so mixing two identities can never
  // bypass partner programme boundaries.
  const inputEmail = input.email?.trim().toLowerCase() || undefined;
  const inputUserId = input.userId?.trim() || undefined;
  const signedInEmail = input.signedInEmail?.trim().toLowerCase() || undefined;

  let accessRequest: AccessRequestRecord | null = input.accessRequestId
    ? await deps.store.getAccessRequest(input.accessRequestId)
    : null;
  let invitation: InvitationRecord | null = input.invitationId
    ? await deps.store.getInvitation(input.invitationId)
    : null;
  let approval: Approval | null = input.approvalId
    ? await deps.store.getApproval(input.approvalId)
    : null;

  if (!invitation && accessRequest?.invitationId) {
    invitation = await deps.store.getInvitation(accessRequest.invitationId);
  }

  const userById: UserRecord | null = inputUserId ? await deps.store.getUser(inputUserId) : null;
  const usersByEmail: UserRecord[] = inputEmail ? await deps.store.findUsersByEmail(inputEmail) : [];

  const partnerScopeForUser = (u: UserRecord): { isPartner: boolean; progIds: string[] } => {
    const ms = memberships.filter((m) => m.userId === u.id || m.email.toLowerCase() === u.email.toLowerCase());
    const progIds = [...new Set([...programmeIdsFromGroups(u.groups), ...ms.map((m) => m.programmeId)])];
    const isPartner = isProgrammeScoped(u.groups, u.role) || ms.length > 0;
    return { isPartner, progIds };
  };
  const partnerScopeForEmail = (em: string): { isPartner: boolean; progIds: string[] } => {
    const low = em.toLowerCase();
    const ms = memberships.filter((m) => m.email.toLowerCase() === low);
    const matches = usersByEmail.length && low === inputEmail ? usersByEmail : [];
    const progIds = [...new Set([
      ...ms.map((m) => m.programmeId),
      ...matches.flatMap((u) => programmeIdsFromGroups(u.groups)),
    ])];
    const isPartner = ms.length > 0 || matches.some((u) => isProgrammeScoped(u.groups, u.role));
    return { isPartner, progIds };
  };
  const isScopeBlocked = (scope: { isPartner: boolean; progIds: string[] }): boolean =>
    scope.isPartner
    && caps.tier !== 'operator'
    && (scope.progIds.length === 0 || !scope.progIds.some((id) => permittedProgrammeSet.has(id)));

  // Check every independently supplied identity BEFORE merging or revealing anything.
  const independentBlocks: boolean[] = [];
  if (input.programmeId && caps.tier !== 'operator' && !permittedProgrammeSet.has(input.programmeId)) {
    independentBlocks.push(true);
  }
  if (userById) independentBlocks.push(isScopeBlocked(partnerScopeForUser(userById)));
  if (inputEmail) {
    independentBlocks.push(isScopeBlocked(partnerScopeForEmail(inputEmail)));
    for (const u of usersByEmail) independentBlocks.push(isScopeBlocked(partnerScopeForUser(u)));
  }
  if (accessRequest) {
    independentBlocks.push(isScopeBlocked(partnerScopeForEmail(accessRequest.email)));
    if (accessRequest.userId) {
      const reqUser = await deps.store.getUser(accessRequest.userId);
      if (reqUser) independentBlocks.push(isScopeBlocked(partnerScopeForUser(reqUser)));
    }
  }
  if (invitation) {
    const invProgIds = [...new Set([
      ...programmeIdsFromGroups(invitation.groups),
      ...memberships.filter((m) => m.email.toLowerCase() === invitation!.email.toLowerCase()).map((m) => m.programmeId),
    ])];
    const invPartner = invitation.groups.some(isPartnerGroup) || invProgIds.length > 0;
    independentBlocks.push(isScopeBlocked({ isPartner: invPartner, progIds: invProgIds }));
    if (invitation.acceptedUserId) {
      const accUser = await deps.store.getUser(invitation.acceptedUserId);
      if (accUser) independentBlocks.push(isScopeBlocked(partnerScopeForUser(accUser)));
    }
  }
  if (approval?.createdBy) {
    const apprUser = await deps.store.getUser(approval.createdBy);
    if (apprUser) independentBlocks.push(isScopeBlocked(partnerScopeForUser(apprUser)));
  }

  // Verify explicitly supplied userId/email and explicit invitationId consistency
  // (after checking independent tenant scope so there is no cross-tenant oracle).
  if (!independentBlocks.some(Boolean) && inputUserId && inputEmail) {
    if (!userById) {
      throw new SupportHttpError(400, 'IDENTITY_CONFLICT', 'The supplied userId and email do not belong to the same account.');
    }
    const linked = await deps.store.listIdentities(userById.id);
    const holdsEmail = userById.email.toLowerCase() === inputEmail
      || linked.some((id) => id.email?.toLowerCase() === inputEmail);
    if (!holdsEmail) {
      throw new SupportHttpError(400, 'IDENTITY_CONFLICT', 'The supplied userId and email do not belong to the same account.');
    }
  }
  if (!independentBlocks.some(Boolean) && input.invitationId && invitation && (inputUserId || inputEmail)) {
    const invEmail = invitation.email.toLowerCase();
    const matchesUser = userById
      ? (userById.email.toLowerCase() === invEmail || invitation.acceptedUserId === userById.id)
      : false;
    const matchesEmail = inputEmail ? inputEmail === invEmail : false;
    if ((inputUserId && !matchesUser) || (inputEmail && !matchesEmail)) {
      throw new SupportHttpError(400, 'IDENTITY_CONFLICT', 'The supplied invitation does not belong to the supplied account.');
    }
  }

  // Resolve target identity from verified consistent sources.
  let targetEmail = inputEmail;
  let targetUserId = inputUserId;
  if (!targetUserId && accessRequest?.userId) targetUserId = accessRequest.userId;
  if (!targetEmail && accessRequest?.email) targetEmail = accessRequest.email.toLowerCase();
  if (!targetUserId && invitation?.acceptedUserId) targetUserId = invitation.acceptedUserId;
  if (!targetEmail && invitation?.email) targetEmail = invitation.email.toLowerCase();
  if (!targetUserId && approval?.createdBy) targetUserId = approval.createdBy;

  let targetUser: UserRecord | null = targetUserId
    ? (targetUserId === inputUserId ? userById : await deps.store.getUser(targetUserId))
    : null;
  let emailMatches: UserRecord[] = [];
  if (targetEmail) {
    emailMatches = targetEmail === inputEmail ? usersByEmail : await deps.store.findUsersByEmail(targetEmail);
    if (!targetUser && emailMatches.length > 0) {
      targetUser = emailMatches.find((u) => !u.disabledAt) ?? emailMatches[0]!;
    }
  }
  if (targetUser && !targetEmail) {
    targetEmail = targetUser.email.toLowerCase();
    emailMatches = await deps.store.findUsersByEmail(targetEmail);
  }

  // Also look up active or recent invitation for targetEmail if none given.
  if (!invitation && targetEmail) {
    invitation = await deps.store.findActiveInvitation(targetEmail);
    if (!invitation) {
      const allInvites = await deps.store.listInvitations();
      invitation = allInvites.find((inv) => inv.email.toLowerCase() === targetEmail) ?? null;
    }
  }

  // Resolve projectId / campaignId from input or linked request/invitation.
  const projectId = input.projectId?.trim()
    || accessRequest?.projectId
    || invitation?.projects?.[0]?.projectId
    || undefined;
  const campaignId = input.campaignId?.trim() || undefined;
  const requestedAction = inferRequestedAction(input);

  // 2. Finalise target partner-programme memberships for the resolved principal only.
  // Keep target user's own programme scope strictly separate from any invitation's
  // programme groups so an invitation can never widen authorisation for a user's records.
  const targetMemberships: MembershipRecord[] = memberships.filter((m) =>
    targetUser
      ? (m.userId === targetUser.id || m.email.toLowerCase() === targetUser.email.toLowerCase())
      : Boolean(targetEmail && m.email.toLowerCase() === targetEmail),
  );
  const targetUserProgIds = targetUser
    ? [...new Set([...programmeIdsFromGroups(targetUser.groups), ...targetMemberships.map((m) => m.programmeId)])]
    : [];
  const targetUserIsPartner = Boolean(
    targetUser && (isProgrammeScoped(targetUser.groups, targetUser.role) || targetMemberships.length > 0),
  );
  const targetGroupProgIds = targetUser
    ? targetUserProgIds
    : [...new Set([
        ...(invitation ? programmeIdsFromGroups(invitation.groups) : []),
        ...targetMemberships.map((m) => m.programmeId),
      ])];
  const uniqueTargetProgIds = [...new Set(targetGroupProgIds)];
  const targetIsPartnerScoped = targetUser
    ? targetUserIsPartner
    : Boolean((invitation && invitation.groups.some(isPartnerGroup)) || targetMemberships.length > 0);

  const explicitProgBlocked = independentBlocks.some(Boolean);
  const targetTenantBlocked = Boolean(
    targetIsPartnerScoped
    && caps.tier !== 'operator'
    && (uniqueTargetProgIds.length === 0 || !uniqueTargetProgIds.some((id) => permittedProgrammeSet.has(id))),
  );

  // Scrub any unrelated programme/company names from ever leaking.
  for (const p of programmes) {
    if (caps.tier !== 'operator' && !permittedProgrammeSet.has(p.id)) {
      forbiddenValues.push(p.name, p.id);
    }
  }
  for (const c of companies) {
    if (caps.tier !== 'operator' && !permittedProgrammeSet.has(c.programmeId)) {
      forbiddenValues.push(c.name, c.id);
    }
  }

  const coords: Omit<SupportCaseCoords, 'v'> = {
    question: input.question,
    createdAt: nowIso,
    ...(targetEmail ? { email: targetEmail } : {}),
    ...(targetUser?.id ? { userId: targetUser.id } : targetUserId ? { userId: targetUserId } : {}),
    ...(signedInEmail ? { signedInEmail } : {}),
    ...(projectId ? { projectId } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(invitation?.id ? { invitationId: invitation.id } : input.invitationId ? { invitationId: input.invitationId } : {}),
    ...(accessRequest?.id ? { accessRequestId: accessRequest.id } : input.accessRequestId ? { accessRequestId: input.accessRequestId } : {}),
    ...(input.renderId ? { renderId: input.renderId } : {}),
    ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
    ...(approval?.id ? { approvalId: approval.id } : input.approvalId ? { approvalId: input.approvalId } : {}),
    ...(input.action ? { action: input.action } : {}),
    ...(input.toolId ? { toolId: input.toolId } : {}),
    ...(input.programmeId ? { programmeId: input.programmeId } : {}),
    ...(input.localDeviceHint ? { localDeviceHint: true } : {}),
  };
  const diagnosticCode = mintCaseReference(coords, deps.referenceSecret);

  const callerSummary = {
    tier: caps.tier,
    canGrantAccess: caps.canGrantAccess,
    canReissueInvite: caps.canReissueInvite,
    canApproveRequests: caps.canApproveRequests,
    canManageUsers: caps.canManageUsers,
    canInspectProgrammes: caps.canInspectProgrammes,
    canViewHiddenProjects: caps.canViewHiddenProjects,
  };

  if (explicitProgBlocked || targetTenantBlocked) {
    const primary: SupportReasonNode = {
      code: 'scope_restricted',
      category: 'scope',
      severity: 'blocker',
      title: 'Outside your permitted scope',
      detail: 'This record belongs to a partner programme or scope outside your permissions. Support cannot inspect or confirm unrelated partner organisations.',
      permittedToShow: true,
    };
    const whoCanHelp = 'Programme administrator or workspace administrator';
    const safeReply = buildSafeReplyPreview(input.language, 'scope_restricted', {
      workspace,
      whoCanHelp,
      forbiddenValues,
    });
    return {
      version: 1,
      question: input.question,
      evaluatedAt: nowIso,
      caller: callerSummary,
      identityCheck: {
        status: 'restricted',
        maskedTarget: null,
        maskedTargetSpoken: null,
        maskedSignedIn: maskedIdentity(signedInEmail).masked,
        maskedSignedInSpoken: maskedIdentity(signedInEmail).spoken,
        accountStatus: 'restricted',
        programmes: [],
      },
      sampleContext: {
        mode: 'read-only-sample',
        impersonation: false,
        requestedAction,
        projectLabel: null,
        effectiveProjectRole: null,
        sampleNote: 'Read-only scope boundary. No hidden tenant or project details were loaded.',
      },
      outcome: 'restricted',
      primaryCause: primary,
      reasonTree: [primary],
      knowledgeLimits: [
        'Support diagnostics are bounded to your permitted programmes and projects and do not reveal unrelated partner organisations.',
      ],
      applicantView: {
        summary: 'Support cannot view this partner programme scope directly.',
        nextSteps: [`Contact a ${whoCanHelp.toLowerCase()} to check membership and permissions.`],
      },
      agentView: {
        summary: primary.detail,
        facts: [
          { label: 'Scope', value: 'Restricted from current role' },
          { label: 'Requested action', value: requestedAction },
        ],
        whoCanHelp,
      },
      permittedFix: null,
      safeReply,
      diagnosticReference: {
        code: diagnosticCode,
        grantsAuthority: false,
        rechecksPermissions: true,
        summary: `Diagnostic reference for ${input.question} (rechecks caller permissions when opened).`,
      },
    };
  }

  // Build visible programme memberships list (disambiguates multi-programme partners
  // without disclosing any programme outside caller's permitted scope).
  const visibleProgrammes: SupportExplanation['identityCheck']['programmes'] = [];
  const seenProgPairs = new Set<string>();
  const addProgEntry = (progId: string, companyId?: string, endedFlag?: boolean): void => {
    if (caps.tier !== 'operator' && !permittedProgrammeSet.has(progId)) return;
    const prog = programmeById.get(progId);
    if (!prog) return;
    const company = companyId ? companyById.get(companyId) : undefined;
    const key = `${progId}:${company?.id ?? ''}`;
    if (seenProgPairs.has(key)) return;
    seenProgPairs.add(key);
    const ended = Boolean(endedFlag || isEnded(prog) || (company && isEnded(company)));
    visibleProgrammes.push({
      id: prog.id,
      name: prog.name,
      ...(company ? { companyId: company.id, companyName: company.name } : {}),
      status: ended ? 'ended' : 'active',
    });
  };
  for (const m of targetMemberships) {
    addProgEntry(m.programmeId, m.companyId, Boolean(m.endedAt || membershipEnded(m, nowMs)));
  }
  for (const progId of uniqueTargetProgIds) {
    if (!visibleProgrammes.some((vp) => vp.id === progId)) {
      const companyId = targetUser
        ? companyIdsFromGroups(targetUser.groups).find((cid) => companyById.get(cid)?.programmeId === progId)
        : undefined;
      addProgEntry(progId, companyId);
    }
  }

  // 3. Collect live records for access requests, projects, campaigns, approvals, renders, deliveries.
  if (!accessRequest && (targetEmail || targetUser)) {
    const openRequests = await deps.store.listAccessRequests({
      status: 'open',
      now: nowIso,
      ...(targetEmail ? { email: targetEmail } : {}),
      ...(targetUser && !targetEmail ? { userId: targetUser.id } : {}),
    });
    accessRequest = (projectId ? openRequests.find((r) => r.projectId === projectId) : undefined)
      ?? (invitation ? openRequests.find((r) => r.invitationId === invitation!.id) : undefined)
      ?? openRequests[0]
      ?? null;
    if (!accessRequest && signedInEmail) {
      const signedInOpen = await deps.store.listAccessRequests({
        status: 'open',
        now: nowIso,
        email: signedInEmail,
      });
      accessRequest = (invitation ? signedInOpen.find((r) => r.invitationId === invitation!.id) : undefined)
        ?? signedInOpen[0]
        ?? null;
    }
  }

  let declinedRequest: AccessRequestRecord | null = null;
  if (!accessRequest && (targetEmail || signedInEmail)) {
    const answered = await deps.store.listAccessRequests({
      status: 'answered',
      now: nowIso,
      email: targetEmail ?? signedInEmail,
      limit: 20,
    });
    declinedRequest = answered.find((r) => r.status === 'declined' && (!projectId || r.projectId === projectId)) ?? null;
  }

  // Project inspection with strict hidden-project boundary.
  const project: ProjectRecord | null = projectId ? await deps.store.getProject(projectId) : null;
  const callerProjectMem: ProjectMemberRecord | null = project
    ? await deps.store.getProjectMember(project.id, caller.id)
    : null;
  const callerCanSeeProject = Boolean(
    project && (caps.canViewHiddenProjects || canSeeProject(caller, project, callerProjectMem)),
  );
  if (project && !callerCanSeeProject) {
    forbiddenValues.push(project.name);
    const owner = await deps.store.getUser(project.ownerId);
    if (owner) {
      forbiddenValues.push(owner.email);
      const ownerName = [owner.firstname, owner.lastname].filter(Boolean).join(' ').trim();
      if (ownerName) forbiddenValues.push(ownerName);
    }
  }

  const targetProjectMem: ProjectMemberRecord | null = project && targetUser && callerCanSeeProject
    ? await deps.store.getProjectMember(project.id, targetUser.id)
    : null;
  const targetProjectRole: ProjectAccess | null = project && targetUser && callerCanSeeProject
    ? effectiveProjectAccess(targetUser, project, targetProjectMem, grants)
    : null;

  // Campaign inspection with strict boundary.
  const campaign = campaignId ? await deps.store.getCampaign(campaignId) : null;
  const callerCanSeeCampaign = Boolean(
    campaign && (caps.canViewHiddenProjects || campaign.principal === `user:${caller.id}`),
  );
  if (campaign && !callerCanSeeCampaign) {
    forbiddenValues.push(campaign.name);
    if (campaign.slug) forbiddenValues.push(campaign.slug);
  }

  // Renders, deliveries and approvals: ONLY inspect when the caller has explicit
  // authority over that user/record/programme/project (operator, self, managing
  // the partner's programme, eligible reviewer, or visible project source).
  // Support-only users must never read another user's private export/approval metadata.
  const targetPrincipal = targetUser ? `user:${targetUser.id}` : null;
  const callerOwnsTarget = Boolean(targetUser && targetUser.id === caller.id);
  const callerManagesTargetProgramme = Boolean(
    caps.canInspectProgrammes
    && targetUserIsPartner
    && targetUserProgIds.some((id) => permittedProgrammeSet.has(id)),
  );
  const canInspectTargetExports = caps.tier === 'operator' || callerOwnsTarget || callerManagesTargetProgramme;

  const isRenderPermitted = (candidate: RenderRecord | null): boolean => {
    if (!candidate) return false;
    if (caps.tier === 'operator' || callerOwnsTarget) return true;
    const partnerProg = candidate.output?.partner?.programme;
    return !partnerProg || permittedProgrammeSet.has(partnerProg);
  };

  let render: RenderRecord | null = null;
  let delivery: DeliveryRecord | null = null;
  let callbackSummary: Awaited<ReturnType<Store['renderCallbackSummary']>> = null;
  let exportRecordRestricted = false;

  if (targetPrincipal) {
    if (canInspectTargetExports) {
      if (input.renderId) {
        const candidate = await deps.store.getRender(input.renderId, targetPrincipal);
        if (candidate) {
          if (isRenderPermitted(candidate)) render = candidate;
          else exportRecordRestricted = true;
        }
      } else if (input.question === 'export' && !input.deliveryId) {
        const recent = await deps.store.listRenders(targetPrincipal, 10, 0);
        render = recent.find((r) => isRenderPermitted(r)) ?? null;
      }
      if (input.deliveryId) {
        delivery = await deps.store.getDelivery(input.deliveryId, targetPrincipal);
      } else if (input.question === 'export') {
        const recentDel = await deps.store.listDeliveries(targetPrincipal);
        delivery = (render ? recentDel.find((d) => d.sourceRenderId === render!.id) : undefined)
          ?? (input.renderId ? undefined : (campaignId ? recentDel.find((d) => d.campaignId === campaignId) : recentDel[0]))
          ?? null;
      }
      if (!render && delivery?.sourceRenderId) {
        const linkedRender = await deps.store.getRender(delivery.sourceRenderId, targetPrincipal);
        if (linkedRender) {
          if (isRenderPermitted(linkedRender)) {
            render = linkedRender;
          } else {
            // Delivery points to a render tagged for a partner programme outside
            // the caller's permitted scope; restrict both the delivery and render.
            delivery = null;
            exportRecordRestricted = true;
          }
        }
      }
      if (render) {
        callbackSummary = await deps.store.renderCallbackSummary(render.id);
      }
    } else if (input.deliveryId) {
      // Allow a caller who can see the delivery's projectSource project to inspect it.
      const candidate = await deps.store.getDelivery(input.deliveryId, targetPrincipal);
      if (candidate?.projectSource?.projectId) {
        const srcProj = await deps.store.getProject(candidate.projectSource.projectId);
        const srcMem = srcProj ? await deps.store.getProjectMember(srcProj.id, caller.id) : null;
        if (srcProj && canSeeProject(caller, srcProj, srcMem)) {
          delivery = candidate;
        } else {
          exportRecordRestricted = true;
        }
      } else {
        exportRecordRestricted = true;
      }
    } else if (input.renderId) {
      exportRecordRestricted = true;
    }
  }

  // Approval lookup and strict authority check: never leak internal approval
  // records or step names to callers who are neither operators, submitters,
  // programme managers for that partner, nor eligible reviewers.
  const canInspectApproval = (appr: Approval | null): boolean => {
    if (!appr) return false;
    if (caps.tier === 'operator') return true;
    if (appr.createdBy === caller.id) return true;
    const step = currentStep(appr);
    if (step && isEligible(step, caller.groups)) return true;
    if (callerManagesTargetProgramme && targetUser && appr.createdBy === targetUser.id) return true;
    return false;
  };

  let approvalRestricted = false;
  if (approval && !canInspectApproval(approval)) {
    approvalRestricted = true;
    approval = null;
  }
  if (!approval && delivery?.approvalId) {
    const linkedApproval = await deps.store.getApproval(delivery.approvalId);
    if (canInspectApproval(linkedApproval)) approval = linkedApproval;
  }
  if (
    !approval
    && !approvalRestricted
    && targetUser
    && canInspectTargetExports
    && !projectId
    && !invitation
    && !accessRequest
    && (input.question === 'denied' || (input.question === 'export' && !render && !delivery))
  ) {
    const mine = await deps.store.listApprovals({ createdBy: targetUser.id });
    const candidate = mine.find((a) => a.state === 'in_review' || a.state === 'submitted')
      ?? mine.find((a) => a.state === 'rejected')
      ?? null;
    if (canInspectApproval(candidate)) approval = candidate;
  }

  // 4. Build the server-projected reason tree!
  const reasons: SupportReasonNode[] = [];
  const knowledgeLimits: string[] = [];
  const facts: Array<{ label: string; value: string }> = [];
  let permittedFix: SupportPermittedFix | null = null;
  let whoCanHelp = 'Workspace administrator';
  let outcome: SupportExplanation['outcome'] = 'action-needed';
  let scheduledAtForReply: string | null = null;

  const anyDisabledAccount = Boolean(
    targetUser?.disabledAt || emailMatches.some((u) => Boolean(u.disabledAt)),
  );
  const disabledUser = targetUser?.disabledAt ? targetUser : (emailMatches.find((u) => Boolean(u.disabledAt)) ?? null);
  const invStatus = invitation ? invitationState(invitation, nowMs) : null;

  // Identity mask check.
  const expectedEmail = invitation?.email ?? targetUser?.email ?? targetEmail ?? null;
  const targetMask = maskedIdentity(expectedEmail);
  const signedInMask = maskedIdentity(signedInEmail);
  const isWrongAccount = Boolean(
    (invitation && signedInEmail && invitation.email.toLowerCase() !== signedInEmail)
    || (accessRequest?.kind === 'switch')
    || (targetUser && signedInEmail && targetUser.email.toLowerCase() !== signedInEmail && !emailMatches.some((u) => u.email.toLowerCase() === signedInEmail)),
  );

  // --- Branch 1: Export / Delivery question ---
  if (input.question === 'export') {
    if (anyDisabledAccount) {
      reasons.push({
        code: 'account_disabled',
        category: 'identity',
        severity: 'blocker',
        title: 'Account is disabled',
        detail: 'This account is disabled, so server exports and downloads cannot be opened until an administrator re-enables it.',
        permittedToShow: true,
      });
    }

    if (delivery) {
      facts.push({ label: 'Delivery record', value: `${delivery.id} (${delivery.state})` });
      facts.push({ label: 'Destination', value: delivery.destinationId });
      if (delivery.state === 'awaiting-approval') {
        const step = approval ? currentStep(approval) : null;
        whoCanHelp = 'Assigned reviewer';
        reasons.push({
          code: 'delivery_awaiting_approval',
          category: 'approval',
          severity: 'blocker',
          title: 'Delivery waiting for approval',
          detail: step && canInspectApproval(approval)
            ? `This export is staged and waiting for approval at the "${step.name}" step before Lolly Work delivers it to ${delivery.destinationId}.`
            : `This export is staged and waiting for approval before Lolly Work delivers it to ${delivery.destinationId}.`,
          permittedToShow: true,
        });
      } else if (delivery.state === 'queued' || delivery.state === 'delivering') {
        scheduledAtForReply = delivery.deliverNotBefore ?? null;
        whoCanHelp = 'Workspace administrator';
        reasons.push({
          code: 'delivery_pending',
          category: 'export',
          severity: 'context',
          title: delivery.deliverNotBefore ? 'Scheduled delivery pending' : 'Remote delivery in progress',
          detail: delivery.deliverNotBefore
            ? `Delivery to ${delivery.destinationId} is scheduled for ${delivery.deliverNotBefore} and has not been lost.`
            : `Delivery to ${delivery.destinationId} is currently ${delivery.state} (attempt ${delivery.attempt}).`,
          permittedToShow: true,
        });
      } else if (delivery.state === 'failed') {
        whoCanHelp = 'Workspace administrator';
        const safeErr = redactText(delivery.error || 'The destination rejected or did not complete the transfer.');
        reasons.push({
          code: 'remote_delivery_failed',
          category: 'export',
          severity: 'blocker',
          title: 'Remote delivery failed',
          detail: `Delivery to ${delivery.destinationId} failed: ${safeErr}`,
          permittedToShow: true,
        });
      } else if (delivery.state === 'rejected') {
        whoCanHelp = 'Assigned reviewer';
        reasons.push({
          code: 'delivery_rejected',
          category: 'approval',
          severity: 'blocker',
          title: 'Delivery declined in review',
          detail: 'The delivery was rejected during approval review and was not sent to the destination.',
          permittedToShow: true,
        });
      } else if (delivery.state === 'cancelled') {
        whoCanHelp = 'The creator (can re-export and submit a new delivery)';
        reasons.push({
          code: 'delivery_cancelled',
          category: 'export',
          severity: 'context',
          title: 'Remote delivery cancelled',
          detail: `Delivery to ${delivery.destinationId} was cancelled before completion and was not sent to the destination.`,
          permittedToShow: true,
        });
      } else if (delivery.state === 'delivered') {
        outcome = 'resolved';
        reasons.push({
          code: 'delivery_completed',
          category: 'resolved',
          severity: 'resolved',
          title: 'Remote delivery completed',
          detail: `Lolly Work recorded delivery to ${delivery.destinationId}${delivery.deliveredAt ? ` at ${delivery.deliveredAt}` : ''}.`,
          permittedToShow: true,
        });
      }
    }

    if (render) {
      facts.push({ label: 'Render receipt', value: `${render.id} (${render.request.toolId}, ${render.request.format}, ${render.state})` });
      if (render.state === 'succeeded' && (render.output?.expiredAt || render.output?.purgedAt)) {
        whoCanHelp = 'The creator (can re-export from the project)';
        reasons.push({
          code: 'download_expired',
          category: 'export',
          severity: 'blocker',
          title: 'Server download expired',
          detail: `Output retention removed the downloadable bytes for render ${render.id}${render.output.expiredAt ? ` on ${render.output.expiredAt}` : ''}. The receipt record remains, so the piece must be exported again.`,
          permittedToShow: true,
        });
      } else if (render.state === 'queued' || render.state === 'running') {
        reasons.push({
          code: 'delivery_pending',
          category: 'export',
          severity: 'context',
          title: 'Server render still running',
          detail: `Server render ${render.id} is currently ${render.state}. Check back once it settles.`,
          permittedToShow: true,
        });
      } else if (render.state === 'failed') {
        const safeErr = redactText(render.error?.message || render.error?.code || 'Server render failed.');
        reasons.push({
          code: 'remote_delivery_failed',
          category: 'export',
          severity: 'blocker',
          title: 'Server render failed',
          detail: `Server render ${render.id} failed (${render.error?.code ?? 'ERROR'}): ${safeErr}`,
          permittedToShow: true,
        });
      } else if (render.state === 'cancelled') {
        reasons.push({
          code: 'local_only_or_interrupted',
          category: 'export',
          severity: 'context',
          title: 'Render was cancelled before completion',
          detail: `Render ${render.id} was cancelled before producing a final output.`,
          permittedToShow: true,
        });
      } else if (render.state === 'succeeded' && !delivery) {
        if (callbackSummary?.state === 'pending') {
          reasons.push({
            code: 'delivery_pending',
            category: 'export',
            severity: 'context',
            title: 'Callback notification pending',
            detail: `Render ${render.id} succeeded, and its delivery callback is still pending (attempt ${callbackSummary.attempts}).`,
            permittedToShow: true,
          });
        } else {
          outcome = 'resolved';
          reasons.push({
            code: 'delivery_completed',
            category: 'resolved',
            severity: 'resolved',
            title: 'Server render output available',
            detail: `Render ${render.id} completed successfully and its output is still retained in Lolly Work.`,
            permittedToShow: true,
          });
        }
      }
    }

    if (!render && !delivery) {
      if (exportRecordRestricted) {
        outcome = 'restricted';
        whoCanHelp = 'Workspace administrator or the export owner';
        knowledgeLimits.push(
          'Your current role does not have permission to inspect another person\'s private server render or delivery receipts.',
        );
        reasons.push({
          code: 'scope_restricted',
          category: 'scope',
          severity: 'blocker',
          title: 'Export receipt outside your permitted scope',
          detail: 'Support-only roles cannot inspect another user\'s private server render or delivery records.',
          permittedToShow: true,
        });
      } else {
        outcome = 'unknown-local';
        whoCanHelp = 'The person on their device (or workspace administrator if a remote delivery was expected)';
        knowledgeLimits.push(
          'Lolly Work only tracks durable server renders and organisation deliveries. Exports rendered locally in a browser tab or mobile app never upload their bytes to Lolly Work.',
          'Lolly Work cannot inspect a user\'s local Downloads folder or confirm whether a browser tab was closed mid-export.',
          ...(!canInspectTargetExports && targetUser
            ? ['Your current role cannot inspect another user\'s private server render or delivery receipts; a workspace administrator can verify server records if a remote export was requested.']
            : []),
        );
        reasons.push({
          code: 'local_only_or_interrupted',
          category: 'export',
          severity: 'context',
          title: 'No server export record (likely local-only or interrupted)',
          detail: 'No durable render or delivery receipt is visible in Lolly Work for this request. The export may have saved directly to the person\'s device, or the local tab/app may have closed before finishing.',
          permittedToShow: true,
        });
      }
    } else if (input.localDeviceHint) {
      knowledgeLimits.push(
        'Local browser downloads are stored only on the user\'s device; Lolly Work can confirm server receipts only.',
      );
    }
  } else {
    // --- Branch 2 & 3: Access ("I cannot open the campaign") and Denied ("Why was I denied?") ---

    // 2a. Disabled account
    if (anyDisabledAccount) {
      whoCanHelp = 'Workspace administrator or owner';
      reasons.push({
        code: 'account_disabled',
        category: 'identity',
        severity: 'blocker',
        title: 'Account is disabled',
        detail: 'This account is disabled and locked out of sign-in and workspace content.',
        permittedToShow: true,
      });
      if (
        disabledUser
        && caps.canManageUsers
        && (disabledUser.role !== 'owner' || caller.role === 'owner')
      ) {
        permittedFix = {
          action: 're_enable_account',
          label: 'Re-enable account',
          description: 'Clears the account disable flag so the person can sign in again. Requires explicit confirmation and audit reason.',
          targetId: disabledUser.id,
          requiresConfirmation: true,
          requiresReason: true,
          requiresAudienceReview: false,
          audienceSummary: [
            `Account: ${maskedIdentity(disabledUser.email).masked ?? disabledUser.id}`,
            `Role: ${disabledUser.role}`,
          ],
        };
      }
    }

    // 2b. Wrong account / identity mismatch
    if (isWrongAccount) {
      whoCanHelp = 'Project manager or workspace administrator';
      reasons.push({
        code: 'wrong_account',
        category: 'identity',
        severity: 'blocker',
        title: 'Signed in with a different account',
        detail: 'The invitation was for a different account. Ask the recipient to switch accounts.',
        permittedToShow: true,
      });
    }

    // 2c. Invitation state
    if (invitation && invStatus === 'expired') {
      whoCanHelp = 'Workspace administrator or someone allowed to invite people';
      reasons.push({
        code: 'invite_expired',
        category: 'identity',
        severity: 'blocker',
        title: 'Invitation expired',
        detail: `The invitation expired${invitation.expiresAt ? ` on ${invitation.expiresAt}` : ''} before it was accepted.`,
        permittedToShow: true,
      });
    } else if (invitation && invStatus === 'revoked') {
      whoCanHelp = 'Workspace administrator or someone allowed to invite people';
      reasons.push({
        code: 'invite_revoked',
        category: 'identity',
        severity: 'blocker',
        title: 'Invitation revoked',
        detail: 'The invitation was revoked before it was accepted.',
        permittedToShow: true,
      });
    } else if (invitation && invStatus === 'pending' && !targetUser) {
      whoCanHelp = 'The recipient (can accept their pending invitation)';
      reasons.push({
        code: 'invite_pending',
        category: 'identity',
        severity: 'blocker',
        title: 'Invitation not yet accepted',
        detail: 'An active invitation exists, but the recipient has not completed sign-in through it yet.',
        permittedToShow: true,
      });
    }

    // Permitted fix for expired/revoked invitation (ONLY for authorised inviters with
    // no existing live invitation for that address, and with full audience details!).
    const invitePolicy = resolveInvitePolicy(deps.config.policy.invites);
    if (
      !permittedFix
      && invitation
      && (invStatus === 'expired' || invStatus === 'revoked')
      && !anyDisabledAccount
      && caps.canReissueInvite
      && deps.config.idp.admission?.invitations !== false
    ) {
      const existingActive = await deps.store.findActiveInvitation(invitation.email);
      const hasLiveOther = Boolean(existingActive && (existingActive.acceptedAt || invitationLive(existingActive, nowMs)));
      const refusal = !hasLiveOther && deps.inviteGroupsRefusal
        ? await deps.inviteGroupsRefusal(caller, invitation.groups)
        : null;
      if (!hasLiveOther && !refusal) {
        const projectDetails: string[] = [];
        for (const entry of invitation.projects ?? []) {
          const p = await deps.store.getProject(entry.projectId);
          const pMem = p ? await deps.store.getProjectMember(p.id, caller.id) : null;
          const visible = Boolean(p && (caps.canViewHiddenProjects || canSeeProject(caller, p, pMem)));
          projectDetails.push(visible && p ? `${p.name} (${entry.role})` : `Restricted project (${entry.role})`);
        }
        const audienceSummary = [
          `Invitee: ${maskedIdentity(invitation.email).masked ?? 'masked'}`,
          `Groups: ${invitation.groups.length ? invitation.groups.join(', ') : 'none'}`,
          `Projects: ${projectDetails.length ? projectDetails.join(', ') : 'none'}`,
          `Expiry: ${invitation.expiresAt ? `${invitePolicy.maxTtlHours} hours from reissue` : 'no expiry'}`,
        ];
        permittedFix = {
          action: 'reissue_invitation',
          label: 'Reissue invitation',
          description: 'Creates a fresh invitation with the current groups and project entries after you review the audience.',
          targetId: invitation.id,
          requiresConfirmation: true,
          requiresReason: true,
          requiresAudienceReview: true,
          audienceSummary,
        };
      }
    }

    // 2d. Pending or declined access request
    if (accessRequest && accessRequest.status === 'open' && Date.parse(accessRequest.expiresAt) > nowMs) {
      whoCanHelp = accessRequest.kind === 'project' ? 'Project manager or workspace administrator' : 'Workspace administrator';
      reasons.push({
        code: 'access_request_pending',
        category: 'approval',
        severity: 'blocker',
        title: 'Access request waiting for review',
        detail: `An open ${accessRequest.kind} access request (${accessRequest.id}) is waiting for approval.`,
        permittedToShow: true,
      });

      if (!permittedFix && caps.canApproveRequests && accessRequest.userId !== caller.id) {
        const approvers = await approversFor(deps.accessDeps, accessRequest);
        const roleAllowed = accessRequest.kind !== 'project'
          || invitePolicy.projectRoles.includes(accessRequest.role ?? 'viewer');
        const switchInviteOk = accessRequest.kind !== 'switch'
          || Boolean(invitation && invitationLive(invitation, nowMs));
        if (roleAllowed && switchInviteOk && approvers.some((u) => u.id === caller.id)) {
          const reqProject = accessRequest.projectId ? await deps.store.getProject(accessRequest.projectId) : null;
          const reqProjMem = reqProject ? await deps.store.getProjectMember(reqProject.id, caller.id) : null;
          const reqProjVisible = Boolean(reqProject && (caps.canViewHiddenProjects || canSeeProject(caller, reqProject, reqProjMem)));
          permittedFix = {
            action: 'approve_access_request',
            label: 'Approve access request',
            description: 'Approves the open request through the existing access-request workflow after you confirm the current audience.',
            targetId: accessRequest.id,
            requiresConfirmation: true,
            requiresReason: true,
            requiresAudienceReview: true,
            audienceSummary: [
              `Requester: ${maskedIdentity(accessRequest.email).masked ?? accessRequest.id}`,
              `Request kind: ${accessRequest.kind}`,
              ...(accessRequest.projectId ? [`Project: ${reqProjVisible && reqProject ? reqProject.name : 'Restricted project'}`] : []),
              ...(accessRequest.role ? [`Requested role: ${accessRequest.role}`] : []),
              ...(accessRequest.kind === 'switch' && invitation ? [`Original invite groups: ${invitation.groups.length ? invitation.groups.join(', ') : 'none'}`] : []),
            ],
            ...(accessRequest.role ? { role: accessRequest.role } : {}),
          };
        }
      }
    } else if (declinedRequest) {
      // Never disclose who declined the request (matches access/messages.ts invariant).
      whoCanHelp = 'Project manager or workspace administrator';
      reasons.push({
        code: 'access_request_declined',
        category: 'approval',
        severity: 'blocker',
        title: 'Previous access request was not approved',
        detail: 'A recent access request was declined. The identity of the reviewer is kept private.',
        permittedToShow: true,
      });
    }

    // 2e. Multi-programme partner context
    if (visibleProgrammes.length >= 2) {
      const activeNames = visibleProgrammes.filter((p) => p.status === 'active').map((p) => p.name);
      const endedNames = visibleProgrammes.filter((p) => p.status === 'ended').map((p) => p.name);
      facts.push({
        label: 'Partner programmes',
        value: visibleProgrammes.map((p) => `${p.name}${p.companyName ? ` / ${p.companyName}` : ''} (${p.status})`).join('; '),
      });
      reasons.push({
        code: 'multi_programme_scope',
        category: 'scope',
        severity: endedNames.length > 0 && activeNames.length === 0 ? 'blocker' : 'context',
        title: 'Multi-programme partner membership',
        detail: endedNames.length > 0
          ? `This person belongs to multiple programmes: active in ${activeNames.join(', ') || 'none'}, ended in ${endedNames.join(', ')}. Access stays scoped per programme.`
          : `This person belongs to ${visibleProgrammes.length} partner programmes (${activeNames.join(', ')}). Tools, assets and projects are granted per programme.`,
        permittedToShow: true,
      });
    } else if (visibleProgrammes.length === 1) {
      const p = visibleProgrammes[0]!;
      facts.push({
        label: 'Partner programme',
        value: `${p.name}${p.companyName ? ` / ${p.companyName}` : ''} (${p.status})`,
      });
      if (p.status === 'ended') {
        whoCanHelp = 'Programme administrator';
        reasons.push({
          code: 'partner_scope_restriction',
          category: 'scope',
          severity: 'blocker',
          title: 'Partner programme membership ended',
          detail: `Membership in partner programme "${p.name}" has ended, so its tools and resources are no longer active.`,
          permittedToShow: true,
        });
      }
    }

    // 2f. Project & Campaign checks
    if (projectId) {
      if (!project) {
        whoCanHelp = 'Project owner or workspace administrator';
        reasons.push({
          code: 'project_unavailable',
          category: 'project',
          severity: 'blocker',
          title: 'Project unavailable',
          detail: 'This project does not exist or is no longer available on this workspace.',
          permittedToShow: true,
        });
      } else if (!callerCanSeeProject) {
        whoCanHelp = 'Project manager or workspace administrator';
        knowledgeLimits.push(
          'This project is hidden from support visibility. Support cannot read its title, documents, files or membership list.',
        );
        reasons.push({
          code: 'project_restricted_from_support',
          category: 'scope',
          severity: 'blocker',
          title: 'Project hidden from support view',
          detail: 'Support does not have permission to inspect this private project or its membership.',
          permittedToShow: true,
        });
      } else {
        if (project.archivedAt) {
          whoCanHelp = 'Project manager or workspace administrator';
          reasons.push({
            code: 'project_archived',
            category: 'project',
            severity: 'blocker',
            title: 'Project is archived',
            detail: `The project "${project.name}" was archived on ${project.archivedAt}.`,
            permittedToShow: true,
          });
        } else if (targetUser) {
          const relation = projectRelation(targetUser, project, targetProjectMem, nowMs);
          facts.push({ label: 'Effective project role', value: `${targetProjectRole ?? 'none'} (via ${relation})` });
          if (targetProjectRole === 'none') {
            whoCanHelp = 'Project manager or workspace administrator';
            if (targetProjectMem?.expiresAt && !grantLive(targetProjectMem.expiresAt, nowMs)) {
              reasons.push({
                code: 'project_membership_expired',
                category: 'project',
                severity: 'blocker',
                title: 'Project membership expired',
                detail: `Explicit membership on "${project.name}" expired on ${targetProjectMem.expiresAt}.`,
                permittedToShow: true,
              });
            } else if (
              project.sharing?.general?.audience === 'instance'
              && isProgrammeScoped(targetUser.groups, targetUser.role)
            ) {
              reasons.push({
                code: 'partner_excluded_from_instance_audience',
                category: 'project',
                severity: 'blocker',
                title: 'Workspace-wide sharing excludes partner accounts',
                detail: `"${project.name}" is shared with internal workspace members only. Partner programme accounts must be added by name or by programme group.`,
                permittedToShow: true,
              });
            } else {
              reasons.push({
                code: 'not_a_project_member',
                category: 'project',
                severity: 'blocker',
                title: 'No project membership',
                detail: `This account has no direct or group membership on "${project.name}".`,
                permittedToShow: true,
              });
            }
          } else if (
            (requestedAction === 'edit' || requestedAction === 'project.edit' || requestedAction === 'session.edit')
            && targetProjectRole
            && !accessAtLeast(targetProjectRole, 'editor')
          ) {
            whoCanHelp = 'Project manager';
            reasons.push({
              code: 'insufficient_project_role',
              category: 'project',
              severity: 'blocker',
              title: 'Project role does not allow editing',
              detail: `The account has "${targetProjectRole}" access on "${project.name}", which does not allow editing.`,
              permittedToShow: true,
            });
          }
        }
      }
    }

    if (campaignId) {
      if (!campaign) {
        whoCanHelp = 'Campaign owner or workspace administrator';
        reasons.push({
          code: 'campaign_unavailable',
          category: 'project',
          severity: 'blocker',
          title: 'Campaign unavailable',
          detail: 'This campaign could not be found or is no longer available on this workspace.',
          permittedToShow: true,
        });
      } else if (!callerCanSeeCampaign) {
        whoCanHelp = 'Campaign owner or workspace administrator';
        knowledgeLimits.push(
          'This campaign is private to its owner and administrators. Support cannot view its schedule or content.',
        );
        reasons.push({
          code: 'campaign_restricted_from_support',
          category: 'scope',
          severity: 'blocker',
          title: 'Campaign hidden from support view',
          detail: 'Support cannot inspect this private campaign directly.',
          permittedToShow: true,
        });
      } else if (targetUser && campaign.principal !== `user:${targetUser.id}` && targetUser.role !== 'admin' && targetUser.role !== 'owner') {
        whoCanHelp = 'Campaign owner or workspace administrator';
        reasons.push({
          code: 'not_a_project_member',
          category: 'project',
          severity: 'blocker',
          title: 'Account does not own this campaign',
          detail: `Campaign "${campaign.name}" belongs to another principal and is not open to this account.`,
          permittedToShow: true,
        });
      }
    }

    // 2g. RBAC policy & conflicting deny rules + tool overlay checks
    // Only evaluate an RBAC action when a concrete action, tool or project was requested.
    const shouldCheckRbac = Boolean(input.action || input.toolId || projectId);
    if (targetUser && !anyDisabledAccount && shouldCheckRbac) {
      const targetCtx: PrincipalCtx = principalOf(targetUser);
      const { rbacAction, selectors } = defaultActionToRbac(requestedAction, input.toolId);
      const explicitDecision = grantDecision(targetCtx, rbacAction, selectors, grants);
      const allowed = evaluate(targetCtx, rbacAction, selectors, grants);

      if (!allowed) {
        if (partnerActionClosed(targetCtx, rbacAction)) {
          whoCanHelp = 'Programme administrator or workspace administrator';
          reasons.push({
            code: 'partner_scope_restriction',
            category: 'policy',
            severity: 'blocker',
            title: 'Action closed to partner programme accounts',
            detail: `Partner programme accounts cannot run "${rbacAction}", even if a role or grant names it.`,
            permittedToShow: true,
          });
        } else if (explicitDecision === 'deny') {
          const wouldRoleAllow = roleAllows(targetCtx.role, rbacAction);
          const hasMatchingAllow = grants.some((g) =>
            g.effect === 'allow'
            && g.action === rbacAction
            && (g.resource === '*' || selectors.includes(g.resource))
            && (g.principal === '*' || g.principal === `user:${targetUser!.id}` || (g.principal.startsWith('group:') && targetUser!.groups.includes(g.principal.slice(6)))),
          );
          if (denialCode(rbacAction) === 'EXPORT_REQUIRES_APPROVAL') {
            whoCanHelp = 'Assigned reviewer or workspace administrator';
            reasons.push({
              code: 'export_requires_approval',
              category: 'approval',
              severity: 'blocker',
              title: 'Export requires approval',
              detail: 'Direct downloads are restricted by policy and require approval before export.',
              permittedToShow: true,
            });
          } else {
            whoCanHelp = 'Workspace administrator';
            reasons.push({
              code: 'conflicting_policy',
              category: 'policy',
              severity: 'blocker',
              title: wouldRoleAllow || hasMatchingAllow ? 'Conflicting policy rule (explicit deny wins)' : 'Denied by policy rule',
              detail: wouldRoleAllow || hasMatchingAllow
                ? `An explicit deny grant overrides the person's ${targetUser.role} role or allow grant for "${rbacAction}".`
                : `An explicit deny grant blocks "${rbacAction}" for this account.`,
              permittedToShow: true,
            });
          }
        } else {
          whoCanHelp = 'Workspace administrator';
          reasons.push({
            code: 'conflicting_policy',
            category: 'policy',
            severity: 'blocker',
            title: 'Role does not include this action',
            detail: `The account's current role ("${targetUser.role}") does not allow "${rbacAction}".`,
            permittedToShow: true,
          });
        }
      }

      if (input.toolId) {
        const overlays = await deps.store.listOverlays();
        const overlay = overlays.get(input.toolId);
        if (!toolVisibleWithGrants(overlay, input.toolId, targetCtx, grants)) {
          whoCanHelp = isProgrammeScoped(targetUser.groups, targetUser.role)
            ? 'Programme administrator or workspace administrator'
            : 'Workspace administrator';
          reasons.push({
            code: 'tool_hidden_by_policy',
            category: 'policy',
            severity: 'blocker',
            title: 'Tool hidden by workspace policy',
            detail: `Tool "${input.toolId}" is not visible to this account's current groups or programme.`,
            permittedToShow: true,
          });
        }
      }
    }

    // 2h. Approval state (pending approval, missing proof, rejected, separation of duties)
    if (approvalRestricted) {
      whoCanHelp = 'Assigned reviewer or workspace administrator';
      knowledgeLimits.push(
        'Your current role does not have permission to inspect another user\'s private approval details or internal review steps.',
      );
      reasons.push({
        code: 'scope_restricted',
        category: 'scope',
        severity: 'blocker',
        title: 'Approval record outside your permitted scope',
        detail: 'Support-only roles cannot inspect another user\'s approval workflow or reviewer details.',
        permittedToShow: true,
      });
    } else if (approval) {
      facts.push({ label: 'Approval', value: `${approval.id} (${approval.state})` });
      if (approval.state === 'in_review' || approval.state === 'submitted') {
        const step = currentStep(approval);
        if (requestedAction === 'approval.act' && targetUser && approval.createdBy === targetUser.id) {
          whoCanHelp = 'Another eligible reviewer';
          reasons.push({
            code: 'separation_of_duties',
            category: 'approval',
            severity: 'blocker',
            title: 'Submitter cannot approve their own request',
            detail: 'Separation of duties prevents the submitter from approving their own work. Another eligible reviewer must decide.',
            permittedToShow: true,
          });
        } else if (requestedAction === 'approval.act' && targetUser && step && !isEligible(step, targetUser.groups)) {
          whoCanHelp = 'Assigned reviewer or workspace administrator';
          reasons.push({
            code: 'conflicting_policy',
            category: 'approval',
            severity: 'blocker',
            title: 'Account is not in the current reviewer group',
            detail: `This account is not eligible for the "${step.name}" approval step.`,
            permittedToShow: true,
          });
        } else {
          whoCanHelp = 'Assigned reviewer';
          reasons.push({
            code: 'pending_approval',
            category: 'approval',
            severity: 'blocker',
            title: 'Waiting for approval',
            detail: step
              ? `Approval ${approval.id} is waiting at the "${step.name}" step.`
              : `Approval ${approval.id} is waiting for review.`,
            permittedToShow: true,
          });
        }
      } else if (approval.state === 'rejected') {
        const missingProof = approvalIndicatesMissingProof(approval);
        whoCanHelp = 'The submitter (must upload proof and open a new review)';
        reasons.push({
          code: missingProof ? 'missing_proof' : 'approval_rejected',
          category: 'approval',
          severity: 'blocker',
          title: missingProof ? 'Returned for missing proof' : 'Approval returned to submitter',
          detail: missingProof
            ? `Approval ${approval.id} was returned because a required proof or file was missing. A new submission is required.`
            : `Approval ${approval.id} was rejected and returned to the submitter. Submit a revised request rather than resuming the closed one.`,
          permittedToShow: true,
        });
      }
    }

    // 2i. If nothing blocked the person, report resolved / currently allowed!
    if (!reasons.some((r) => r.severity === 'blocker')) {
      outcome = 'resolved';
      whoCanHelp = 'No escalation needed';
      reasons.unshift({
        code: 'access_allowed',
        category: 'resolved',
        severity: 'resolved',
        title: 'Current permissions allow this action',
        detail: targetUser
          ? `No active block was found for this account (${targetUser.role}${targetProjectRole ? `, project role: ${targetProjectRole}` : ''}).`
          : 'No active workspace block was found for the provided reference.',
        permittedToShow: true,
      });
    }
  }

  // Defensive guard so `primary` can never be undefined for any future state.
  if (reasons.length === 0) {
    reasons.push({
      code: 'local_only_or_interrupted',
      category: 'export',
      severity: 'context',
      title: 'No matching workspace block recorded',
      detail: 'Lolly Work found no active server blocker for the provided details.',
      permittedToShow: true,
    });
  }

  // Determine overall outcome when blockers exist.
  const primary = reasons.find((r) => r.severity === 'blocker') ?? reasons[0]!;
  if (primary.severity === 'blocker') {
    if (
      primary.code === 'project_restricted_from_support'
      || primary.code === 'campaign_restricted_from_support'
      || primary.code === 'scope_restricted'
    ) {
      outcome = 'restricted';
    } else if (permittedFix) {
      outcome = 'action-needed';
    } else {
      outcome = 'handoff-required';
    }
  } else if (outcome !== 'resolved' && outcome !== 'unknown-local') {
    outcome = 'handoff-required';
  }

  // Always remind support about read-only sample limits.
  if (!knowledgeLimits.length) {
    knowledgeLimits.push(
      'Support diagnostics evaluate live permissions using sample context only and never impersonate the user or open private artwork.',
    );
  }

  const identityStatus: SupportExplanation['identityCheck']['status'] = anyDisabledAccount
    ? 'disabled'
    : isWrongAccount
      ? 'mismatch'
      : targetUser || invitation
        ? 'matched'
        : targetEmail || targetUserId
          ? 'not-found'
          : 'not-specified';

  const accountStatus: SupportExplanation['identityCheck']['accountStatus'] = anyDisabledAccount
    ? 'disabled'
    : targetUser
      ? 'active'
      : invStatus === 'pending'
        ? 'invited-pending'
        : invStatus === 'expired'
          ? 'invited-expired'
          : invStatus === 'revoked'
            ? 'invited-revoked'
            : 'unknown';

  const safeReply = buildSafeReplyPreview(input.language, primary.code, {
    workspace,
    maskedExpected: targetMask.masked,
    maskedSignedIn: signedInMask.masked,
    scheduledAt: scheduledAtForReply,
    whoCanHelp,
    forbiddenValues,
  });

  const safeFacts = [
    { label: 'Question', value: input.question },
    { label: 'Identity check', value: targetMask.masked ? `${targetMask.masked} (${accountStatus})` : accountStatus },
    ...(signedInMask.masked ? [{ label: 'Signed in as', value: signedInMask.masked }] : []),
    ...facts,
  ].map((f) => ({
    label: f.label,
    value: sanitizeSafeReply(f.value, { forbiddenValues, maskFullEmails: true }),
  }));

  const safeProjectLabel = project
    ? (callerCanSeeProject ? project.name : 'Restricted project')
    : campaign
      ? (callerCanSeeCampaign ? campaign.name : 'Restricted campaign')
      : null;

  const applicantNextSteps: string[] = [];
  if (primary.code === 'wrong_account') {
    applicantNextSteps.push('Sign out of your current account and sign back in using the invited email address.');
    applicantNextSteps.push('If you need the invitation moved to a different address, ask for a switch request review.');
  } else if (primary.code === 'local_only_or_interrupted') {
    applicantNextSteps.push('Check your device Downloads folder for a locally saved file.');
    applicantNextSteps.push('If the tab closed before finishing, reopen the piece and export again.');
  } else if (primary.code === 'download_expired') {
    applicantNextSteps.push('Reopen the piece and run a new export to create a fresh download.');
  } else if (primary.code === 'access_allowed' || primary.code === 'delivery_completed') {
    applicantNextSteps.push('Refresh your workspace and try opening the item again.');
  } else {
    applicantNextSteps.push(`Contact ${whoCanHelp} with your case context if you still cannot proceed.`);
  }

  return {
    version: 1,
    question: input.question,
    evaluatedAt: nowIso,
    caller: callerSummary,
    identityCheck: {
      status: identityStatus,
      maskedTarget: targetMask.masked,
      maskedTargetSpoken: targetMask.spoken,
      maskedSignedIn: signedInMask.masked,
      maskedSignedInSpoken: signedInMask.spoken,
      accountStatus,
      programmes: visibleProgrammes,
    },
    sampleContext: {
      mode: 'read-only-sample',
      impersonation: false,
      requestedAction,
      projectLabel: safeProjectLabel,
      effectiveProjectRole: callerCanSeeProject ? targetProjectRole : null,
      sampleNote: 'Read-only permission explanation using sample context. No session content or user files are shown and no impersonation occurs.',
    },
    outcome,
    primaryCause: {
      ...primary,
      detail: sanitizeSafeReply(primary.detail, { forbiddenValues, maskFullEmails: true }),
    },
    reasonTree: reasons.map((node) => ({
      ...node,
      detail: sanitizeSafeReply(node.detail, { forbiddenValues, maskFullEmails: true }),
    })),
    knowledgeLimits,
    applicantView: {
      summary: safeReply.text,
      nextSteps: applicantNextSteps,
    },
    agentView: {
      summary: sanitizeSafeReply(primary.detail, { forbiddenValues, maskFullEmails: true }),
      facts: safeFacts,
      whoCanHelp,
    },
    permittedFix,
    safeReply,
    diagnosticReference: {
      code: diagnosticCode,
      grantsAuthority: false,
      rechecksPermissions: true,
      summary: `Private diagnostic reference for ${input.question}. Grants no authority; rechecks current permissions on reopen.`,
    },
  };
}
