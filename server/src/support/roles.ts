// SPDX-License-Identifier: MPL-2.0
/**
 * Support role audit and capability resolution.
 *
 * Lolly Work does not define a separate "support" role in `ROLES`.
 * Existing roles are: viewer, member, author, approver, brand-manager,
 * admin, owner, guest (plus automation for service tokens only).
 *
 * Support access is derived strictly from existing roles and explicit RBAC
 * grants (never from workspace-wide `policy.invites.allow: "members"`):
 *   - operator:     admin or owner role
 *   - delegated:    member with explicit RBAC grants (`user.invite`,
 *                   `policy.edit`, `grant.edit`, `programme.manage`, or
 *                   `project.manage`)
 *   - support-only: member with `message.send` only (read-only diagnostics,
 *                   safe reply preview and handoff; zero grant/invite/admin
 *                   authority, no directory browsing, no hidden project reads,
 *                   no other-user export/approval reads, no unrelated tenant
 *                   discovery)
 *   - none:         everyone else (ordinary member even when invites allow
 *                   members, viewer, author, approver, brand-manager, guest,
 *                   service token, or any partner programme-scoped account)
 */
import type { InstanceConfig } from '../config/instance.ts';
import { mayInviteNewPeople, resolveInvitePolicy } from '../policy/invites.ts';
import { isProgrammeScoped, type ProgrammeRecord } from '../programmes/types.ts';
import { evaluate, type Grant, type PrincipalCtx, type Role } from '../rbac/evaluate.ts';
import type { UserRecord } from '../store/types.ts';

export type SupportTier = 'operator' | 'delegated' | 'support-only' | 'none';

export interface SupportCapabilities {
  tier: SupportTier;
  canUseSupportDesk: boolean;
  canBrowseDirectory: boolean;
  canGrantAccess: boolean;
  canReissueInvite: boolean;
  canApproveRequests: boolean;
  canManageUsers: boolean;
  canInspectProgrammes: boolean;
  canViewHiddenProjects: boolean;
  /** Programme ids this caller may inspect (empty for support-only without team ownership). */
  permittedProgrammeIds: string[];
}

export function principalOf(user: Pick<UserRecord, 'id' | 'groups' | 'role'>): PrincipalCtx {
  return { userId: user.id, groups: user.groups, role: user.role as Role };
}

/**
 * Evaluate what a caller is permitted to see and do in the support desk.
 * Never grants new authority beyond existing RBAC roles and grants.
 */
export function resolveSupportCapabilities(
  caller: UserRecord | null | undefined,
  grants: Grant[],
  config: Pick<InstanceConfig, 'policy'>,
  programmes: readonly ProgrammeRecord[] = [],
): SupportCapabilities {
  const denied: SupportCapabilities = {
    tier: 'none',
    canUseSupportDesk: false,
    canBrowseDirectory: false,
    canGrantAccess: false,
    canReissueInvite: false,
    canApproveRequests: false,
    canManageUsers: false,
    canInspectProgrammes: false,
    canViewHiddenProjects: false,
    permittedProgrammeIds: [],
  };
  if (!caller || caller.disabledAt) return denied;
  if (caller.role === 'guest' || caller.role === 'automation' || caller.id.startsWith('svc_')) return denied;
  // Partner programme accounts can never access internal support diagnostics.
  if (isProgrammeScoped(caller.groups, caller.role)) return denied;

  const ctx = principalOf(caller);
  const isOperator = caller.role === 'admin' || caller.role === 'owner';
  const invitePolicy = resolveInvitePolicy(config.policy.invites);

  const canMessage = evaluate(ctx, 'message.send', ['*'], grants);
  const canPolicy = evaluate(ctx, 'policy.edit', ['*'], grants);
  const canGrantEdit = evaluate(ctx, 'grant.edit', ['*'], grants);
  // Require an explicit RBAC `user.invite` right (admin/owner role default or
  // explicit allow grant). Generic `policy.invites.allow === "members"` must
  // NEVER turn ordinary members into delegated support agents.
  const hasExplicitInvitePermission = evaluate(ctx, 'user.invite', ['*'], grants);
  const canInvite = hasExplicitInvitePermission && mayInviteNewPeople(caller, grants, invitePolicy);
  const canProjectManage = evaluate(ctx, 'project.manage', ['*'], grants);

  const managesAllProgrammes = evaluate(ctx, 'programme.manage', ['*'], grants);
  const managedProgrammeIds = programmes
    .filter((p) => managesAllProgrammes || evaluate(ctx, 'programme.manage', [`programme:${p.id}`, '*'], grants))
    .map((p) => p.id);
  const teamProgrammeIds = programmes
    .filter((p) => Boolean(p.team && caller.groups.includes(p.team)))
    .map((p) => p.id);

  const canManageAnyProgramme = managesAllProgrammes || managedProgrammeIds.length > 0;
  const hasDelegatedScope = canInvite || canPolicy || canGrantEdit || canManageAnyProgramme || canProjectManage;

  let tier: SupportTier = 'none';
  if (isOperator) tier = 'operator';
  else if (hasDelegatedScope) tier = 'delegated';
  else if (canMessage) tier = 'support-only';
  else return denied;

  const permittedProgrammeIds = isOperator
    ? programmes.map((p) => p.id)
    : [...new Set([...managedProgrammeIds, ...teamProgrammeIds])];

  return {
    tier,
    canUseSupportDesk: true,
    canBrowseDirectory: isOperator,
    canGrantAccess: isOperator || canProjectManage,
    canReissueInvite: canInvite,
    canApproveRequests: isOperator || canInvite || canProjectManage,
    canManageUsers: isOperator && canGrantEdit,
    canInspectProgrammes: isOperator || canManageAnyProgramme,
    canViewHiddenProjects: isOperator,
    permittedProgrammeIds,
  };
}
