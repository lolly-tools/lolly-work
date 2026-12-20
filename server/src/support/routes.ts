// SPDX-License-Identifier: MPL-2.0
/**
 * HTTP routes for Plan 87 ("Help one person finish their task").
 *
 *   GET  /api/v1/support/capabilities  current caller's support tier and limits
 *   GET  /api/v1/support/lookup        restricted, permission-scoped lookup
 *   POST /api/v1/support/explain       server-projected reason tree + safe reply
 *   GET  /api/v1/support/cases/:ref    reopen/recheck a sealed reference under current permissions
 *   POST /api/v1/support/repair        authorised repair with explicit confirmation + recheck
 *   POST /api/v1/support/handoff       record resolution or handoff (never auto-sends messages)
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { JSON_BODY_CONTROL_BYTES, JSON_BODY_SMALL_BYTES } from '../api/body-limits.ts';
import { readJson, sendError, sendJson, type createRouter } from '../api/router.ts';
import { approversFor, invitationLive, retireRequestNotice } from '../access/requests.ts';
import type { IssueInvitationInput, IssueInvitationResult, ShareActor } from '../access/routes.ts';
import { displayName } from '../iam/member.ts';
import { mayInviteNewPeople, resolveInvitePolicy } from '../policy/invites.ts';
import { evaluate, type Grant, type Role } from '../rbac/evaluate.ts';
import { accessAtLeast, canSeeProject, type ProjectAccess } from '../rbac/project-access.ts';
import {
  PROJECT_MEMBER_ROLES,
  type InvitationRecord,
  type ProjectMemberRole,
  type ProjectRecord,
  type UserRecord,
} from '../store/types.ts';
import {
  explainSupportCase,
  SupportHttpError,
  type SupportExplainDeps,
  type SupportExplainInput,
  type SupportRepairAction,
} from './explain.ts';
import { maskedIdentity, redactText } from './redact.ts';
import { isCaseReference, isSupportQuestion, readCaseReference } from './reference.ts';
import { SUPPORT_REPLY_LANGUAGES } from './replies.ts';
import { principalOf, resolveSupportCapabilities } from './roles.ts';

export interface SupportRoutesDeps extends SupportExplainDeps {
  memberOf(req: IncomingMessage): Promise<UserRecord | null>;
  verifyReferenceSecrets: string | readonly string[];
  audit(actor: string, action: string, subject: string, payload?: Record<string, unknown>): Promise<unknown>;
  projectAccessOf(user: UserRecord, project: ProjectRecord, grants?: Grant[]): Promise<ProjectAccess>;
  shareProjectWith(
    project: ProjectRecord,
    target: UserRecord,
    role: ProjectMemberRole,
    actor: ShareActor,
    via: 'request',
    opts?: { message?: boolean },
  ): Promise<'added' | 'already'>;
  issueInvitation(actor: UserRecord, input: IssueInvitationInput & { reinviteOf?: string }): Promise<IssueInvitationResult>;
}

const MAX_REASON_CHARS = 280;
const MAX_LOOKUP_RESULTS = 10;

function trimStr(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, maxLen).join('');
}

function isProjectRole(value: unknown): value is ProjectMemberRole {
  return typeof value === 'string' && (PROJECT_MEMBER_ROLES as readonly string[]).includes(value);
}

function actorOf(user: UserRecord): ShareActor {
  return { principal: `user:${user.id}`, name: displayName(user), userId: user.id };
}

function parseExplainBody(raw: unknown, verifySecrets: string | readonly string[]): SupportExplainInput | { error: string; code?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'body must be a JSON object' };
  }
  const body = raw as Record<string, unknown>;
  const refCode = trimStr(body.reference, 2048);
  let fromRef: Partial<SupportExplainInput> = {};

  if (refCode && isCaseReference(refCode)) {
    const coords = readCaseReference(refCode, verifySecrets);
    if (!coords) {
      return { error: 'Diagnostic reference is invalid or cannot be verified on this instance.', code: 'INVALID_REFERENCE' };
    }
    fromRef = {
      question: coords.question,
      ...(coords.email ? { email: coords.email } : {}),
      ...(coords.userId ? { userId: coords.userId } : {}),
      ...(coords.signedInEmail ? { signedInEmail: coords.signedInEmail } : {}),
      ...(coords.projectId ? { projectId: coords.projectId } : {}),
      ...(coords.campaignId ? { campaignId: coords.campaignId } : {}),
      ...(coords.invitationId ? { invitationId: coords.invitationId } : {}),
      ...(coords.accessRequestId ? { accessRequestId: coords.accessRequestId } : {}),
      ...(coords.renderId ? { renderId: coords.renderId } : {}),
      ...(coords.deliveryId ? { deliveryId: coords.deliveryId } : {}),
      ...(coords.approvalId ? { approvalId: coords.approvalId } : {}),
      ...(coords.action ? { action: coords.action } : {}),
      ...(coords.toolId ? { toolId: coords.toolId } : {}),
      ...(coords.programmeId ? { programmeId: coords.programmeId } : {}),
      ...(coords.localDeviceHint ? { localDeviceHint: true } : {}),
    };
  } else if (refCode) {
    // Convenience routing when an agent pastes a known object prefix directly as reference.
    if (refCode.startsWith('req_')) fromRef.accessRequestId = refCode;
    else if (refCode.startsWith('inv_')) fromRef.invitationId = refCode;
    else if (refCode.startsWith('rnd_')) fromRef.renderId = refCode;
    else if (refCode.startsWith('dlv_')) fromRef.deliveryId = refCode;
    else if (refCode.startsWith('apr_') || refCode.startsWith('appr_')) fromRef.approvalId = refCode;
    else if (refCode.includes('@')) fromRef.email = refCode.toLowerCase();
  }

  const question = isSupportQuestion(body.question)
    ? body.question
    : (fromRef.question ?? 'access');

  return {
    ...fromRef,
    question,
    ...(trimStr(body.email, 254) ? { email: trimStr(body.email, 254)!.toLowerCase() } : {}),
    ...(trimStr(body.userId, 120) ? { userId: trimStr(body.userId, 120) } : {}),
    ...(trimStr(body.signedInEmail, 254) ? { signedInEmail: trimStr(body.signedInEmail, 254)!.toLowerCase() } : {}),
    ...(trimStr(body.projectId, 120) ? { projectId: trimStr(body.projectId, 120) } : {}),
    ...(trimStr(body.campaignId, 120) ? { campaignId: trimStr(body.campaignId, 120) } : {}),
    ...(trimStr(body.invitationId, 120) ? { invitationId: trimStr(body.invitationId, 120) } : {}),
    ...(trimStr(body.accessRequestId, 120) ? { accessRequestId: trimStr(body.accessRequestId, 120) } : {}),
    ...(trimStr(body.renderId, 120) ? { renderId: trimStr(body.renderId, 120) } : {}),
    ...(trimStr(body.deliveryId, 120) ? { deliveryId: trimStr(body.deliveryId, 120) } : {}),
    ...(trimStr(body.approvalId, 120) ? { approvalId: trimStr(body.approvalId, 120) } : {}),
    ...(trimStr(body.action, 80) ? { action: trimStr(body.action, 80) } : {}),
    ...(trimStr(body.toolId, 120) ? { toolId: trimStr(body.toolId, 120) } : {}),
    ...(trimStr(body.programmeId, 120) ? { programmeId: trimStr(body.programmeId, 120) } : {}),
    ...(trimStr(body.language, 24) ? { language: trimStr(body.language, 24) } : {}),
    ...(typeof body.localDeviceHint === 'boolean' ? { localDeviceHint: body.localDeviceHint } : {}),
  };
}

export function registerSupportRoutes(
  router: Pick<ReturnType<typeof createRouter>, 'add'>,
  deps: SupportRoutesDeps,
): void {
  const { store } = deps;
  const nowMs = () => (deps.now ? deps.now() : Date.now());
  const noStore = { 'cache-control': 'no-store' };

  const authenticateSupport = async (req: IncomingMessage, res: ServerResponse) => {
    const caller = await deps.memberOf(req);
    if (!caller) {
      sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
      return null;
    }
    const [grants, programmes] = await Promise.all([store.listGrants(), store.listProgrammes()]);
    const caps = resolveSupportCapabilities(caller, grants, deps.config, programmes);
    if (!caps.canUseSupportDesk) {
      sendError(res, 403, 'FORBIDDEN', 'Your current role does not have access to the support desk.');
      return null;
    }
    return { caller, grants, programmes, caps };
  };

  router.add('GET', '/api/v1/support/capabilities', async (req, res) => {
    const auth = await authenticateSupport(req, res);
    if (!auth) return;
    sendJson(res, 200, {
      tier: auth.caps.tier,
      capabilities: {
        canBrowseDirectory: auth.caps.canBrowseDirectory,
        canGrantAccess: auth.caps.canGrantAccess,
        canReissueInvite: auth.caps.canReissueInvite,
        canApproveRequests: auth.caps.canApproveRequests,
        canManageUsers: auth.caps.canManageUsers,
        canInspectProgrammes: auth.caps.canInspectProgrammes,
        canViewHiddenProjects: auth.caps.canViewHiddenProjects,
      },
      languages: [...SUPPORT_REPLY_LANGUAGES],
    }, noStore);
  }, { delivery: 'person-private' });

  /**
   * Restricted lookup: never exposes directory records, hidden projects, or
   * unrelated partner programmes outside the caller's current scope.
   */
  router.add('GET', '/api/v1/support/lookup', async (req, res, ctx) => {
    const auth = await authenticateSupport(req, res);
    if (!auth) return;
    const { caller, caps, programmes } = auth;
    const rawQuery = (ctx.url.searchParams.get('q') ?? '').trim();
    const q = rawQuery.toLowerCase();

    interface LookupItem {
      kind: 'user' | 'request' | 'project' | 'programme' | 'reference';
      id: string;
      label: string;
      maskedIdentity?: string;
      detail: string;
      params: Record<string, string>;
    }
    const items: LookupItem[] = [];

    // Support-only users cannot browse directories or discover unrelated tenants.
    if (caps.tier === 'support-only') {
      if (isCaseReference(rawQuery)) {
        const coords = readCaseReference(rawQuery, deps.verifyReferenceSecrets);
        if (coords) {
          items.push({
            kind: 'reference',
            id: rawQuery,
            label: `Diagnostic reference (${coords.question})`,
            detail: 'Reopen under your current permissions (grants no authority).',
            params: { reference: rawQuery, question: coords.question },
          });
        }
      }
      // Projects the caller ALREADY belongs to are in their own scope.
      if (q.length >= 2) {
        const [allProjects, callerMemberships] = await Promise.all([
          store.listProjects(),
          store.listUserProjectMemberships(caller.id),
        ]);
        const memByProject = new Map(callerMemberships.map((m) => [m.projectId, m]));
        for (const p of allProjects) {
          if (items.length >= MAX_LOOKUP_RESULTS) break;
          if (!canSeeProject(caller, p, memByProject.get(p.id) ?? null)) continue;
          if (p.name.toLowerCase().includes(q) || p.id.toLowerCase() === q) {
            items.push({
              kind: 'project',
              id: p.id,
              label: p.name,
              detail: p.archivedAt ? 'Archived project (visible to you)' : 'Project visible to you',
              params: { projectId: p.id },
            });
          }
        }
      }
      sendJson(res, 200, {
        restricted: true,
        scopeNote: 'Support-only view cannot browse the user directory, hidden projects or unrelated partner programmes. Paste a case reference or exact details.',
        items,
      }, noStore);
      return;
    }

    // Operators and delegated helpers: still strictly bounded to permitted scope.
    if (caps.canBrowseDirectory && q.length >= 2) {
      const { rows } = await store.listUsersPage({ q: rawQuery, limit: 5, offset: 0 });
      for (const u of rows) {
        const mask = maskedIdentity(u.email);
        items.push({
          kind: 'user',
          id: u.id,
          label: [u.firstname, u.lastname].filter(Boolean).join(' ') || mask.masked || u.id,
          maskedIdentity: mask.masked ?? undefined,
          detail: u.disabledAt ? 'Disabled account' : `Role: ${u.role}`,
          params: { userId: u.id },
        });
      }
    }

    if (caps.canApproveRequests) {
      const openReqs = await store.listAccessRequests({ status: 'open', now: new Date(nowMs()).toISOString(), limit: 20 });
      for (const r of openReqs) {
        if (items.length >= MAX_LOOKUP_RESULTS) break;
        const approvers = await approversFor(deps.accessDeps, r);
        if (!approvers.some((u) => u.id === caller.id)) continue;
        if (q && !r.id.toLowerCase().includes(q) && !r.email.toLowerCase().includes(q) && !(r.name ?? '').toLowerCase().includes(q)) {
          continue;
        }
        const mask = maskedIdentity(r.email);
        items.push({
          kind: 'request',
          id: r.id,
          label: r.name || mask.masked || r.id,
          maskedIdentity: mask.masked ?? undefined,
          detail: `Open ${r.kind} request`,
          params: { accessRequestId: r.id, ...(r.projectId ? { projectId: r.projectId } : {}) },
        });
      }
    }

    if (caps.canInspectProgrammes) {
      const permittedSet = new Set(caps.permittedProgrammeIds);
      for (const p of programmes) {
        if (items.length >= MAX_LOOKUP_RESULTS) break;
        if (caps.tier !== 'operator' && !permittedSet.has(p.id)) continue;
        if (q && !p.name.toLowerCase().includes(q) && !p.id.toLowerCase().includes(q)) continue;
        items.push({
          kind: 'programme',
          id: p.id,
          label: p.name,
          detail: p.endedAt ? 'Ended partner programme' : 'Partner programme',
          params: { programmeId: p.id },
        });
      }
    }

    if (q.length >= 2) {
      const [allProjects, callerMemberships] = await Promise.all([
        store.listProjects(),
        store.listUserProjectMemberships(caller.id),
      ]);
      const memByProject = new Map(callerMemberships.map((m) => [m.projectId, m]));
      for (const p of allProjects) {
        if (items.length >= MAX_LOOKUP_RESULTS) break;
        if (!caps.canViewHiddenProjects && !canSeeProject(caller, p, memByProject.get(p.id) ?? null)) continue;
        if (p.name.toLowerCase().includes(q) || p.id.toLowerCase() === q) {
          items.push({
            kind: 'project',
            id: p.id,
            label: p.name,
            detail: p.archivedAt ? 'Archived project' : 'Project',
            params: { projectId: p.id },
          });
        }
      }
    }

    sendJson(res, 200, {
      restricted: caps.tier !== 'operator',
      items: items.slice(0, MAX_LOOKUP_RESULTS),
    }, noStore);
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/support/explain', async (req, res) => {
    const auth = await authenticateSupport(req, res);
    if (!auth) return;
    const raw = await readJson(req, JSON_BODY_SMALL_BYTES);
    const parsed = parseExplainBody(raw, deps.verifyReferenceSecrets);
    if ('error' in parsed) {
      return sendError(res, 400, parsed.code ?? 'INVALID_INPUT', parsed.error);
    }
    try {
      const explanation = await explainSupportCase(deps, auth.caller, parsed);
      await deps.audit(`user:${auth.caller.id}`, 'support.explain', `support:${explanation.question}`, {
        tier: explanation.caller.tier,
        question: explanation.question,
        outcome: explanation.outcome,
        primaryCause: explanation.primaryCause.code,
        maskedTarget: explanation.identityCheck.maskedTarget ?? undefined,
      });
      sendJson(res, 200, explanation, noStore);
    } catch (err) {
      if (err instanceof SupportHttpError) {
        return sendError(res, err.status, err.code, err.message, err.detail);
      }
      throw err;
    }
  }, { delivery: 'person-private' });

  router.add('GET', '/api/v1/support/cases/:ref', async (req, res, ctx) => {
    const auth = await authenticateSupport(req, res);
    if (!auth) return;
    const refCode = ctx.params.ref ?? '';
    const coords = readCaseReference(refCode, deps.verifyReferenceSecrets);
    if (!coords) {
      return sendError(res, 400, 'INVALID_REFERENCE', 'Diagnostic reference is invalid or cannot be verified on this instance.');
    }
    const lang = ctx.url.searchParams.get('language') ?? undefined;
    const overrideQ = ctx.url.searchParams.get('question');
    const question = isSupportQuestion(overrideQ) ? overrideQ : coords.question;
    try {
      const explanation = await explainSupportCase(deps, auth.caller, {
        ...coords,
        question,
        ...(lang ? { language: lang } : {}),
      });
      await deps.audit(`user:${auth.caller.id}`, 'support.case.recheck', `support:${question}`, {
        tier: explanation.caller.tier,
        outcome: explanation.outcome,
        primaryCause: explanation.primaryCause.code,
        maskedTarget: explanation.identityCheck.maskedTarget ?? undefined,
      });
      sendJson(res, 200, explanation, noStore);
    } catch (err) {
      if (err instanceof SupportHttpError) {
        return sendError(res, err.status, err.code, err.message, err.detail);
      }
      throw err;
    }
  }, { delivery: 'person-private' });

  /**
   * Permitted repairs routed ONLY through existing authorised actions,
   * requiring explicit confirmation, audit reason, audience review (when
   * applicable) and immediate live recheck.
   */
  router.add('POST', '/api/v1/support/repair', async (req, res) => {
    const auth = await authenticateSupport(req, res);
    if (!auth) return;
    const { caller, grants } = auth;
    const raw = (await readJson(req, JSON_BODY_CONTROL_BYTES)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return sendError(res, 400, 'INVALID_INPUT', 'body must be a JSON object');
    }
    const action = trimStr(raw.action, 64) as SupportRepairAction | undefined;
    const targetId = trimStr(raw.targetId, 120);
    const reason = trimStr(raw.reason, MAX_REASON_CHARS);
    const confirm = raw.confirm === true;
    const reviewedAudience = raw.reviewedAudience === true;

    if (!action || !['reissue_invitation', 'approve_access_request', 're_enable_account'].includes(action)) {
      return sendError(res, 400, 'INVALID_INPUT', 'action must be reissue_invitation, approve_access_request or re_enable_account');
    }
    if (!targetId) {
      return sendError(res, 400, 'INVALID_INPUT', 'targetId is required');
    }
    if (!confirm) {
      return sendError(res, 400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirm: true) is required before applying a repair.');
    }
    if (!reason) {
      return sendError(res, 400, 'REASON_REQUIRED', 'A short audit reason is required before applying a repair.');
    }

    const safeReason = redactText(reason);
    const callerCtx = principalOf(caller);
    const nowIso = new Date(nowMs()).toISOString();
    let repairResult: Record<string, unknown>;

    if (action === 'reissue_invitation') {
      if (!reviewedAudience) {
        return sendError(res, 400, 'AUDIENCE_REVIEW_REQUIRED', 'Current audience review (reviewedAudience: true) is required before reissuing an invitation.');
      }
      const policy = resolveInvitePolicy(deps.config.policy.invites);
      if (!mayInviteNewPeople(caller, grants, policy)) {
        return sendError(res, 403, 'FORBIDDEN', 'user.invite required to reissue an invitation');
      }
      const old: InvitationRecord | null = await store.getInvitation(targetId);
      if (!old) return sendError(res, 404, 'NOT_FOUND', 'no such invitation');
      if (old.acceptedAt) return sendError(res, 409, 'NOT_ENDED', 'this invitation was already accepted');
      if (invitationLive(old, nowMs())) {
        return sendError(res, 409, 'NOT_ENDED', 'only an expired or revoked invitation can be reissued');
      }
      const refusal = deps.inviteGroupsRefusal ? await deps.inviteGroupsRefusal(caller, old.groups) : null;
      if (refusal) return sendError(res, refusal.status, refusal.code, refusal.message);

      const expiresAt = old.expiresAt
        ? new Date(nowMs() + policy.maxTtlHours * 3_600_000).toISOString()
        : undefined;
      const projects = (old.projects ?? []).map((p) => ({ ...p, invitedBy: p.invitedBy ?? old.invitedBy }));
      const issued = await deps.issueInvitation(caller, {
        email: old.email,
        groups: old.groups,
        projects,
        ...(expiresAt ? { expiresAt } : {}),
        createdVia: old.createdVia ?? 'console',
        passwordSetup: old.passwordSetup === true,
        reinviteOf: old.id,
      });
      if (issued.status === 'refused') {
        return sendError(res, 409, 'REISSUE_REFUSED', `Invitation could not be reissued (${issued.reason}).`);
      }
      if (issued.status === 'already-member') {
        return sendError(res, 409, 'ALREADY_MEMBER', 'An account already holds this address and needs no invitation.');
      }
      repairResult = {
        action,
        status: issued.status,
        invitationId: issued.invitation.id,
        maskedInvitee: maskedIdentity(issued.invitation.email).masked,
        groups: issued.invitation.groups,
        projectCount: (issued.invitation.projects ?? []).length,
        auditedAt: nowIso,
      };
      await deps.audit(`user:${caller.id}`, 'support.repair', `invitation:${issued.invitation.id}`, {
        repairAction: action,
        previousInvitationId: old.id,
        reason: safeReason,
        result: issued.status,
      });
    } else if (action === 'approve_access_request') {
      if (!reviewedAudience) {
        return sendError(res, 400, 'AUDIENCE_REVIEW_REQUIRED', 'Current audience review (reviewedAudience: true) is required before approving a request.');
      }
      const request = await store.getAccessRequest(targetId);
      if (!request) return sendError(res, 404, 'NOT_FOUND', 'no such access request');
      if (request.userId === caller.id) {
        return sendError(res, 403, 'FORBIDDEN', 'you cannot approve your own access request');
      }
      const approvers = await approversFor(deps.accessDeps, request);
      if (!approvers.some((u) => u.id === caller.id)) {
        return sendError(res, 403, 'FORBIDDEN', 'you are not authorised to approve this access request');
      }
      if (request.status !== 'open' || Date.parse(request.expiresAt) <= nowMs()) {
        return sendError(res, 409, 'ALREADY_ANSWERED', 'this access request is no longer open');
      }

      let outcomeLabel = 'approved';
      if (request.kind === 'project') {
        if (!request.projectId || !request.userId) {
          return sendError(res, 409, 'INVALID_REQUEST', 'project access request is incomplete');
        }
        const project = await store.getProject(request.projectId);
        const target = await store.getUser(request.userId);
        if (!project || project.archivedAt) return sendError(res, 409, 'PROJECT_UNAVAILABLE', 'project is archived or unavailable');
        if (!target || target.disabledAt) return sendError(res, 409, 'ACCOUNT_DISABLED', 'requester account is disabled');
        const callerAccess = await deps.projectAccessOf(caller, project, grants);
        if (!accessAtLeast(callerAccess, 'manager')) {
          return sendError(res, 403, 'FORBIDDEN', 'project manager permission required');
        }
        const role: ProjectMemberRole = isProjectRole(raw.role) ? raw.role : (request.role ?? 'viewer');
        const claimed = await store.answerAccessRequest(
          request.id,
          { status: 'approved', at: nowIso, by: `user:${caller.id}`, role },
          nowIso,
        );
        if (!claimed) return sendError(res, 409, 'ALREADY_ANSWERED', 'this request was already answered');
        await retireRequestNotice(deps.accessDeps, claimed);
        outcomeLabel = await deps.shareProjectWith(project, target, role, actorOf(caller), 'request', { message: false });
      } else {
        const policy = resolveInvitePolicy(deps.config.policy.invites);
        if (!mayInviteNewPeople(caller, grants, policy)) {
          return sendError(res, 403, 'FORBIDDEN', 'user.invite required to approve this request');
        }
        const claimed = await store.answerAccessRequest(
          request.id,
          { status: 'approved', at: nowIso, by: `user:${caller.id}` },
          nowIso,
        );
        if (!claimed) return sendError(res, 409, 'ALREADY_ANSWERED', 'this request was already answered');
        await retireRequestNotice(deps.accessDeps, claimed);
        const inv = request.invitationId ? await store.getInvitation(request.invitationId) : null;
        const issued = await deps.issueInvitation(caller, {
          email: request.email,
          groups: inv ? inv.groups : [],
          projects: inv?.projects ?? (request.projectId ? [{ projectId: request.projectId, role: request.role ?? 'viewer' }] : []),
          createdVia: 'request',
        });
        outcomeLabel = issued.status;
      }

      repairResult = {
        action,
        status: outcomeLabel,
        requestId: request.id,
        maskedRequester: maskedIdentity(request.email).masked,
        auditedAt: nowIso,
      };
      await deps.audit(`user:${caller.id}`, 'support.repair', `request:${request.id}`, {
        repairAction: action,
        reason: safeReason,
        result: outcomeLabel,
      });
    } else {
      // re_enable_account: requires admin/owner AND grant.edit, and owner guard.
      if ((caller.role !== 'admin' && caller.role !== 'owner') || !evaluate(callerCtx, 'grant.edit', ['*'], grants)) {
        return sendError(res, 403, 'FORBIDDEN', 'admin role and grant.edit required to re-enable an account');
      }
      const target = await store.getUser(targetId);
      if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
      if (target.role === 'owner' && caller.role !== 'owner') {
        return sendError(res, 403, 'OWNER_ONLY', 'only an owner can change an owner account');
      }
      if (!target.disabledAt) {
        return sendError(res, 409, 'ALREADY_ACTIVE', 'this account is already enabled');
      }
      const updated = await store.setUserDisabled(target.id, null);
      if (!updated) return sendError(res, 404, 'NOT_FOUND', 'no such user');
      await deps.audit(`user:${caller.id}`, 'user.enable', `user:${updated.id}`, { via: 'support-repair' });
      await deps.audit(`user:${caller.id}`, 'support.repair', `user:${updated.id}`, {
        repairAction: action,
        reason: safeReason,
        result: 'enabled',
      });
      repairResult = {
        action,
        status: 'enabled',
        userId: updated.id,
        maskedAccount: maskedIdentity(updated.email).masked,
        auditedAt: nowIso,
      };
    }

    // Recheck the original question immediately so the agent sees the live post-repair state.
    let recheck = null;
    if (raw.recheck && typeof raw.recheck === 'object') {
      const parsedRecheck = parseExplainBody(raw.recheck, deps.verifyReferenceSecrets);
      if (!('error' in parsedRecheck)) {
        recheck = await explainSupportCase(deps, caller, parsedRecheck);
      }
    } else if (typeof raw.reference === 'string' && isCaseReference(raw.reference)) {
      const coords = readCaseReference(raw.reference, deps.verifyReferenceSecrets);
      if (coords) {
        recheck = await explainSupportCase(deps, caller, coords);
      }
    }

    sendJson(res, 200, { ok: true, repair: repairResult, recheck }, noStore);
  }, { delivery: 'person-private' });

  /**
   * Record resolution or handoff in the audit log (never sends a message automatically).
   */
  router.add('POST', '/api/v1/support/handoff', async (req, res) => {
    const auth = await authenticateSupport(req, res);
    if (!auth) return;
    const raw = (await readJson(req, JSON_BODY_CONTROL_BYTES)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return sendError(res, 400, 'INVALID_INPUT', 'body must be a JSON object');
    }
    const status = raw.status === 'resolved' || raw.status === 'handoff' ? raw.status : null;
    if (!status) return sendError(res, 400, 'INVALID_INPUT', 'status must be resolved or handoff');
    const reference = trimStr(raw.reference, 2048);
    if (reference && isCaseReference(reference) && !readCaseReference(reference, deps.verifyReferenceSecrets)) {
      return sendError(res, 400, 'INVALID_REFERENCE', 'Diagnostic reference is invalid.');
    }
    const tried = Array.isArray(raw.tried)
      ? raw.tried.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 10).map((s) => redactText(s.trim().slice(0, 160)))
      : [];
    const reason = trimStr(raw.reason, MAX_REASON_CHARS);
    const nextOwner = trimStr(raw.nextOwner, 120) ?? 'Workspace administrator';
    const safeReason = reason ? redactText(reason) : '';
    const at = new Date(nowMs()).toISOString();

    await deps.audit(`user:${auth.caller.id}`, status === 'resolved' ? 'support.resolved' : 'support.handoff', 'support:case', {
      tier: auth.caps.tier,
      status,
      tried,
      ...(safeReason ? { reason: safeReason } : {}),
      nextOwner,
    });

    const summaryLines = [
      status === 'resolved' ? 'Support outcome: Resolved' : `Support handoff to: ${nextOwner}`,
      ...(tried.length ? [`Checked / tried: ${tried.join('; ')}`] : []),
      ...(safeReason ? [`Note: ${safeReason}`] : []),
      ...(reference ? [`Diagnostic reference (grants no authority): ${reference}`] : []),
    ];

    sendJson(res, 200, {
      ok: true,
      status,
      recordedAt: at,
      autoSent: false,
      handoffSummary: summaryLines.join('\n'),
    }, noStore);
  }, { delivery: 'person-private' });
}
