/** People on a project. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { registerProjectInviteLinks } from '../../access/project-invite-links.ts';
import { approversFor, closeRequestsOnAccess } from '../../access/requests.ts';
import { registerAccessRoutes } from '../../access/routes.ts';
import type { ProjectRequestWire, RequestDeps } from '../../access/types.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { type InstanceConfig, type Secrets, linkKeys, sessionKeys } from '../../config/instance.ts';
import { displayName } from '../../iam/member.ts';
import { mayInviteNewPeople, resolveInvitePolicy } from '../../policy/invites.ts';
import { maySetPasswordFromLink } from '../../policy/org-config.ts';
import { effectiveAccessFor } from '../../projects/effective-access.ts';
import { buildShareMessage, createWindowQuota, nameWithoutEmail, roleAbove } from '../../projects/sharing.ts';
import { type Grant, type Role, evaluate } from '../../rbac/evaluate.ts';
import { type ProjectAccess, accessAtLeast, effectiveProjectAccess, grantLive } from '../../rbac/project-access.ts';
import { invalidateRenderByTool } from '../../render/pipeline.ts';
import {
  type InvitationProject, type InvitationRecord, PROJECT_MEMBER_ROLES, type ProjectMemberRole,
  type ProjectRecord, type SessionRecord, type SessionVersionContributor, type Store, type UserRecord,
} from '../../store/types.ts';
import { registerSupportRoutes } from '../../support/routes.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import type { InvitationWire, IssueResult } from './invitations.ts';

/** One address's answer to a project invite (R18) or an Invite again (R20).
 *  A row backed by a pending invitation carries its id, this project's
 *  invite link and its end date, so Lolly can copy an invite message. */
export type ProjectInviteResult = {
  email: string; status: 'added' | 'invited' | 'already' | 'refused'; reason?: string;
  invitationId?: string; link?: string; expiresAt?: string;
};

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface ProjectPeopleRoutesWiring {
  readonly config: InstanceConfig;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly store: Store;
  readonly projectAccessOf: (user: UserRecord, project: ProjectRecord, grants?: Grant[]) => Promise<ProjectAccess>;
  readonly projectAllows: (res: ServerResponse, access: ProjectAccess, min: ProjectAccess, what: string) => boolean;
  readonly accessDeps: RequestDeps;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly accountsHoldingEmail: (email: string) => Promise<{ holders: UserRecord[]; claimed: UserRecord[]; }>;
  readonly labelOf: (s: Pick<SessionRecord, 'meta'>) => string | null;
  readonly router: ReturnType<typeof createRouter>;
  readonly invitationStatus: (r: InvitationRecord, now?: number) => 'pending' | 'accepted' | 'revoked' | 'expired';
  readonly inviteLink: (inv: Pick<InvitationRecord, 'id' | 'linkVersion'>, projectId: string | null, shownTo: Pick<UserRecord, 'id'>) => string;
  readonly INVITE_EMAIL: RegExp;
  readonly issueInvitation: (actor: UserRecord, input: { email: string; groups: string[]; projects: InvitationProject[]; expiresAt?: string; createdVia: 'console' | 'project' | 'request'; passwordSetup?: boolean; accountsChecked?: boolean; reinviteOf?: string; }) => Promise<IssueResult>;
  readonly inviteProviders: () => string[];
  readonly rotateInviteLink: (res: ServerResponse, actor: UserRecord, inv: InvitationRecord) => Promise<InvitationRecord | null>;
  readonly invitationView: (r: InvitationRecord, reader: UserRecord) => Promise<InvitationWire>;
  readonly secrets: Secrets;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly formToken: (req: IncomingMessage) => { nonce: string; cookie: string; };
  readonly formTokenOk: (req: IncomingMessage, submitted: string | null) => boolean;
  readonly readSignInBody: (req: IncomingMessage) => Promise<{ json: boolean; get: (k: string) => string; } | null>;
  readonly inviteGroupsRefusal: (actor: UserRecord, groups: readonly string[], allowUnregistered?: boolean) => Promise<{ status: number; code: string; message: string; field?: string; } | null>;
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly appNow: () => Date;
  readonly revisionActor: (req: IncomingMessage, user: UserRecord) => string;
  readonly saveContributor: (actor: string, user: UserRecord) => SessionVersionContributor;
}

export function registerProjectPeopleRoutes(wiring: ProjectPeopleRoutesWiring) {
  const { config, memberOf, store, projectAccessOf, projectAllows, accessDeps, audit, accountsHoldingEmail, labelOf, router, invitationStatus, inviteLink, INVITE_EMAIL, issueInvitation, inviteProviders, rotateInviteLink, invitationView, secrets, linkVerify, formToken, formTokenOk, readSignInBody, inviteGroupsRefusal, sessionVerify, appNow, revisionActor, saveContributor } = wiring;

  // ── people on a project (plans/74 "Invite from inside Lolly") ─────────────
  // A project's owner, its explicit members (project_members) and the open
  // invitations that carry it. Anyone who can see the project may list the
  // people; emails, invitations and access requests are shown only to
  // managers. Adding, changing and removing people needs manager (owner,
  // manager member, or project.manage on a project they can see). Someone
  // who already has an account becomes a member at once and gets an inbox
  // message; an unknown address gets an invitation (created or extended)
  // carrying the project, within `policy.invites` (policy/invites.ts), with
  // a personal invite link for this project's entry (invite spec R17 to R20).
  const PROJECT_INVITE_BATCH_MAX = 50;
  /** How long an expired invitation stays on the people panel, so a manager
   *  can invite the address again. */
  const PROJECT_INVITE_EXPIRED_SHOWN_DAYS = 30;
  /** Addresses an hour for a caller without `user.invite` (see the route). */
  const PROJECT_INVITE_ADDRESSES_PER_HOUR = 100;
  const projectInviteQuota = createWindowQuota(PROJECT_INVITE_ADDRESSES_PER_HOUR, 3_600_000);
  const isMemberRole = (v: unknown): v is ProjectMemberRole =>
    typeof v === 'string' && (PROJECT_MEMBER_ROLES as readonly string[]).includes(v);
  // Where Lolly itself lives: `appUrl` on a split deploy, else this instance,
  // which serves the shell same-origin. The share inbox message (cta.url)
  // follows the same rule, so the link to send and the message never differ.
  const projectLink = (projectId: string): string =>
    `${(config.instance.appUrl ?? config.instance.baseUrl).replace(/\/+$/, '')}/#/team/project/${encodeURIComponent(projectId)}`;

  /** Resolve the caller, the project and their level on it, answering
   *  401/404/403 itself (returns null having answered). */
  const projectGate = async (req: IncomingMessage, res: ServerResponse, projectId: string, min: ProjectAccess) => {
    const user = await memberOf(req);
    if (!user) { sendError(res, 401, 'UNAUTHORIZED', 'sign in first'); return null; }
    const project = await store.getProject(projectId);
    if (!project) { sendError(res, 404, 'NOT_FOUND', 'no such project'); return null; }
    const grants = await store.listGrants();
    const access = await projectAccessOf(user, project, grants);
    if (!projectAllows(res, access, min, 'project')) return null;
    return { user, project, access, grants };
  };

  /**
   * Give an existing account a role on the project, or raise the one it has.
   * Never lowers a role: asking for less than someone already has is
   * 'already', and lowering is an explicit PATCH. A membership whose end date
   * has passed gives no access, so it counts as no membership here: a share,
   * an accepted invitation or an approved request restores the person at the
   * role asked for, with no end date. A raise keeps a live end date.
   *
   * The inbox message goes out only when the person was not on the project
   * (a raise is not news worth a message), and a dismissal is never cleared:
   * the message id is per (project, person), so removing and re-adding
   * someone rewrites the one row and leaves it dismissed. Sending inbox
   * messages is otherwise the admin `message.send` action, so each inviter
   * also has a daily allowance (`SHARE_MESSAGES_PER_DAY`); past it the
   * membership is still added and the audit row says the message was held.
   * `opts.message: false` sends none: an accepted invitation sends its
   * welcome instead, and an approved request its answer.
   *
   * `via` says what put the person on: a share or project invite
   * ('invite'), an accepted invitation ('invitation') or an approved access
   * request ('request'). Either way the person's open requests for this
   * project that ask for no more than they now have are superseded
   * (`closeRequestsOnAccess`), so their approvers stop seeing them.
   */
  const SHARE_MESSAGES_PER_DAY = 200;
  const shareMessageQuota = createWindowQuota(SHARE_MESSAGES_PER_DAY, 86_400_000);
  const shareProjectWith = async (
    project: ProjectRecord, target: UserRecord, role: ProjectMemberRole,
    actor: { principal: string; name: string; userId: string | null }, via: 'invite' | 'invitation' | 'request',
    opts: { message?: boolean } = {},
  ): Promise<'added' | 'already'> => {
    // 'already' closes invitations too, which tidies a row left open before
    // this rule existed the next time someone shares with the person.
    if (project.ownerId === target.id) { await closeMemberInvitations(project, target, actor.principal); return 'already'; }
    const stored = await store.getProjectMember(project.id, target.id);
    const existing = stored && grantLive(stored.expiresAt, Date.now()) ? stored : null;
    if (existing && !roleAbove(role, existing.role)) {
      await closeMemberInvitations(project, target, actor.principal);
      await closeRequestsOnAccess(accessDeps, { projectId: project.id, userId: target.id, role: existing.role }, actor.principal);
      return 'already';
    }
    const addedAt = new Date().toISOString();
    await store.putProjectMember({ projectId: project.id, userId: target.id, role, addedBy: actor.principal, addedAt,
      ...(existing?.expiresAt ? { expiresAt: existing.expiresAt } : {}) });
    let messageHeld = false;
    if (!existing && target.id !== actor.userId && opts.message !== false) {
      if (shareMessageQuota.take(actor.principal)) {
        await store.putMessage(buildShareMessage({
          projectId: project.id, projectName: project.name, role, inviteeId: target.id,
          inviterName: actor.name, appBase: config.instance.appUrl ?? '', at: addedAt,
        }));
      } else {
        messageHeld = true;
      }
    }
    await audit(actor.principal, 'project.member.add', `project:${project.id}`, {
      userId: target.id, role, via, ...(existing ? { from: existing.role } : {}), ...(stored && !existing ? { restored: true } : {}),
      ...(messageHeld ? { message: 'held' } : {}),
    });
    await closeMemberInvitations(project, target, actor.principal);
    await closeRequestsOnAccess(accessDeps, { projectId: project.id, userId: target.id, role }, actor.principal);
    return 'added';
  };

  /**
   * Someone on the project (its owner or a member) needs no invitation to
   * it, so this takes the project off any pending invitation for an address
   * the person holds (`accountsHoldingEmail`, the bar sharing itself uses).
   * A project-made invitation left with no projects and no groups is revoked
   * in the same step. Two kinds stay open with nothing left on them instead:
   * a console invitation, because whether it admits the person is an
   * admin's call (`DELETE /api/v1/invitations/:id`), and one for an account
   * with no sign-in yet (provisioned by the operator), which may be how that
   * person gets in the first time. Each change is audited under `principal`,
   * whoever put the person on the project.
   */
  const closeMemberInvitations = async (project: ProjectRecord, member: UserRecord, principal: string): Promise<void> => {
    const signIns = await store.listIdentities(member.id);
    const emails = new Set([member.email, ...signIns.map((i) => i.email ?? '')]
      .map((e) => e.trim().toLowerCase()).filter(Boolean));
    for (const email of emails) {
      const inv = await store.findActiveInvitation(email);
      if (!inv || inv.acceptedAt || !(inv.projects ?? []).some((p) => p.projectId === project.id)) continue;
      // An address the person only claims stays invited: the invitation is
      // for whoever holds the mailbox, who may be someone else.
      if (!(await accountsHoldingEmail(email)).holders.some((h) => h.id === member.id)) continue;
      const closed = await store.dropInvitationProject(inv.id, project.id, new Date().toISOString(), {
        revokeWhenEmpty: inv.createdVia === 'project' && signIns.length > 0,
      });
      if (!closed) continue; // accepted, revoked or changed in between
      const detail = { email: inv.email, projectId: project.id, userId: member.id, via: 'membership' };
      if (closed.revokedAt) await audit(principal, 'invite.revoke', `invitation:${inv.id}`, { ...detail, was: 'pending' });
      else await audit(principal, 'invite.project.remove', `invitation:${inv.id}`, detail);
    }
  };

  /**
   * The open requests for a project, as its people panel lists them (invite
   * spec R17): only those the caller may answer now (`approversFor`, asked
   * again on every read), oldest first, each with the session link it came
   * from when that session is still on the project. The approvers of a
   * project request are the same people whoever asked (a requester has
   * less than manager on the project, so is never one of them), so they are
   * worked out once.
   */
  const projectRequestsFor = async (caller: UserRecord, project: ProjectRecord): Promise<ProjectRequestWire[]> => {
    const open = (await store.listAccessRequests({ status: 'open', now: new Date().toISOString(), kinds: ['project'], projectIds: [project.id] }))
      .filter((r) => r.userId && r.projectId === project.id);
    if (!open.length || !(await approversFor(accessDeps, open[0]!)).some((u) => u.id === caller.id)) return [];
    const people = new Map((await store.getUsersByIds([...new Set(open.map((r) => r.userId!))])).map((u) => [u.id, u]));
    const out: ProjectRequestWire[] = [];
    for (const r of open) {
      const who = people.get(r.userId!);
      if (!who || who.disabledAt) continue;
      const session = r.viaSessionId ? await store.getSession(r.viaSessionId) : null;
      out.push({
        id: r.id, userId: who.id, name: nameWithoutEmail(who), email: r.email,
        role: r.role === 'editor' || r.role === 'commenter' ? r.role : 'viewer', currentRole: r.currentRole ?? 'none',
        ...(r.note ? { note: r.note } : {}), createdAt: r.createdAt,
        ...(session && session.projectId === project.id && !session.deletedAt ? { viaSession: { id: session.id, name: labelOf(session) } } : {}),
      });
    }
    return out;
  };

  router.add('GET', '/api/v1/projects/:id/members', async (req, res, ctx) => {
    const gate = await projectGate(req, res, ctx.params.id as string, 'viewer');
    if (!gate) return;
    const { user, project, access, grants } = gate;
    const manager = accessAtLeast(access, 'manager');
    // Whether this caller may hand the project on: exactly the test
    // `PATCH /api/v1/projects/:id` applies to `ownerId` (the owner, or a
    // holder of project.manage), so Lolly offers Make owner only where the
    // transfer would be accepted.
    const canTransfer = project.ownerId === user.id
      || evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'project.manage', ['*'], grants);
    const rows = (await store.listProjectMembers(project.id)).filter((m) => m.userId !== project.ownerId);
    const people = new Map((await store.getUsersByIds([project.ownerId, ...rows.map((m) => m.userId)])).map((u) => [u.id, u]));
    // Emails are for managers only, and so is a name that would fall back to
    // one: `displayName` returns the address for an account with no name.
    // `isMe` marks the caller's own row, so Lolly can word leaving the
    // project, or lowering your own role, as what it is. `via` says the row
    // is the owner or an explicit member; the other ways in are `effective`.
    const person = (userId: string, role: ProjectAccess, addedAt: string) => {
      const u = people.get(userId);
      const name = u ? (manager ? displayName(u) : nameWithoutEmail(u)) : userId;
      return {
        userId, name, ...(manager && u ? { email: u.email } : {}), role, via: userId === project.ownerId ? 'owner' as const : 'member' as const,
        addedAt, ...(userId === user.id ? { isMe: true } : {}),
      };
    };
    const members = [person(project.ownerId, 'owner', project.createdAt), ...rows.map((m) => person(m.userId, m.role, m.addedAt))];
    const effective = manager ? await effectiveAccessFor(store, user, project, new Set(members.map((m) => m.userId)), grants) : null;
    // An invitation for an address someone on the project already holds is
    // not listed when accepting it would change nothing: that person is in,
    // and is shown once, as a member. Adding a member closes such
    // invitations (`closeMemberInvitations`); this covers a row left open
    // before that rule existed, and an address a member came to hold
    // without an acceptance (a linked sign-in). An invitation that would
    // still raise a holder's role stays listed, so a manager can see that
    // grant and withdraw it: acceptance at sign-in applies it.
    // Expired invitations stay listed for `PROJECT_INVITE_EXPIRED_SHOWN_DAYS`,
    // marked so, for Invite again. A pending one carries this project's
    // invite link, when it was first opened, and who put the project on it.
    const standing = new Map<string, ProjectAccess>([
      ...rows.map((m) => [m.userId, m.role] as [string, ProjectAccess]), [project.ownerId, 'owner'],
    ]);
    const nowMs = Date.now();
    const open = manager
      ? await store.listProjectInvitations(project.id, {
        now: new Date(nowMs).toISOString(), expiredSince: new Date(nowMs - PROJECT_INVITE_EXPIRED_SHOWN_DAYS * 86_400_000).toISOString(),
      })
      : [];
    const entryOf = (inv: (typeof open)[number]) => (inv.projects ?? []).find((p) => p.projectId === project.id)!;
    const roleOn = (inv: (typeof open)[number]) => entryOf(inv).role;
    const inert = await Promise.all(open.map(async (inv) => {
      const { holders } = await accountsHoldingEmail(inv.email);
      return holders.length > 0 && holders.every((h) => accessAtLeast(standing.get(h.id) ?? 'none', roleOn(inv)));
    }));
    const listed = open.filter((_, i) => !inert[i]);
    const inviterIdOf = (inv: (typeof open)[number]): string | null => {
      const by = entryOf(inv).invitedBy ?? inv.invitedBy;
      return by.startsWith('user:') ? by.slice(5) : null;
    };
    // What the link this manager copies can do, not what another person's could.
    const setsPasswords = maySetPasswordFromLink(config, user, grants);
    const inviters = new Map((await store.getUsersByIds([...new Set(listed.map(inviterIdOf).filter((id): id is string => !!id))])).map((u) => [u.id, u]));
    const invitations = manager
      ? listed.map((inv) => {
        const pending = invitationStatus(inv, nowMs) === 'pending';
        const inviter = inviters.get(inviterIdOf(inv) ?? '');
        return {
          id: inv.id, email: inv.email, role: roleOn(inv),
          createdAt: inv.createdAt, ...(inv.expiresAt ? { expiresAt: inv.expiresAt } : {}),
          status: pending ? 'pending' as const : 'expired' as const,
          ...(inv.openedAt ? { openedAt: inv.openedAt } : {}),
          ...(inviter ? { invitedByName: nameWithoutEmail(inviter) } : {}),
          passwordSetup: inv.passwordSetup === true && setsPasswords,
          ...(pending ? { link: inviteLink(inv, project.id, user) } : {}),
        };
      })
      : null;
    const requests = manager ? await projectRequestsFor(user, project) : null;
    sendJson(res, 200, {
      myRole: access, canTransfer, members, ...(effective ?? {}), ...(invitations ? { invitations } : {}), ...(requests ? { requests } : {}),
    }, { 'cache-control': 'no-store' });
  });
  /**
   * Invite one address to a project. Only an account that has shown it holds
   * the address is shared with directly (`accountsHoldingEmail`); one that
   * merely claims it in `users.email` is treated as unknown and gets an
   * invitation, which a verified sign-in has to accept. Admission refuses
   * every row of an address when one is disabled, so sharing with it would
   * add a member who cannot sign in: a caller who sees the directory is told,
   * and anyone else gets what an unknown address gets. Everything else goes
   * through `issueInvitation`.
   */
  const inviteToProject = async (o: {
    user: UserRecord; project: ProjectRecord; email: string; role: ProjectMemberRole;
    seesDirectory: boolean; expiresAt: string; passwordSetup: boolean; reinviteOf?: string;
  }): Promise<ProjectInviteResult> => {
    const { user, project, email, role } = o;
    if (email.length > 254 || !INVITE_EMAIL.test(email)) return { email, status: 'refused', reason: 'invalid-email' };
    const { holders, claimed } = await accountsHoldingEmail(email);
    const disabled = [...holders, ...claimed].some((a) => a.disabledAt);
    if (disabled && o.seesDirectory) return { email, status: 'refused', reason: 'account-disabled' };
    if (holders.length && !disabled) {
      const actor = { principal: `user:${user.id}`, name: displayName(user), userId: user.id };
      let added = false;
      for (const account of holders) if ((await shareProjectWith(project, account, role, actor, 'invite')) === 'added') added = true;
      return { email, status: added ? 'added' : 'already' };
    }
    const entry = { projectId: project.id, role, invitedBy: `user:${user.id}` };
    const issued = await issueInvitation(user, {
      email, groups: [], projects: [entry], expiresAt: o.expiresAt, createdVia: 'project',
      passwordSetup: o.passwordSetup, accountsChecked: true, ...(o.reinviteOf ? { reinviteOf: o.reinviteOf } : {}),
    });
    if (issued.status === 'refused') return { email, status: 'refused', reason: issued.reason };
    if (issued.status === 'already-member') return { email, status: 'already' };
    const inv = issued.invitation;
    // An open invitation for the address already exists: `issueInvitation`
    // added this project to it (a higher role replaces a lower one, never the
    // other way). Its end date stays as it was, so a project invite cannot
    // prolong an invitation somebody else wrote. An accepted one has done its
    // work; the person signs in under another address, so there is nobody to
    // add. That answer says an account exists, so a caller without
    // `user.invite` gets the plain 'unavailable' instead.
    if (inv.acceptedAt) return { email, status: 'refused', reason: o.seesDirectory ? 'invitation-accepted' : 'unavailable' };
    const linked = invitationStatus(inv) === 'pending'
      ? { invitationId: inv.id, link: inviteLink(inv, project.id, user), ...(inv.expiresAt ? { expiresAt: inv.expiresAt } : {}) }
      : {};
    return { email, status: issued.status === 'created' || issued.extended ? 'invited' : 'already', ...linked };
  };
  /** What Lolly needs to write an invite message from this inviter (R18). */
  const inviteMessageContext = (inviter: UserRecord) => ({
    workspace: config.instance.name, inviter: nameWithoutEmail(inviter), providers: inviteProviders(),
    ...(config.instance.inviteNote ? { note: config.instance.inviteNote } : {}),
  });

  router.add('POST', '/api/v1/projects/:id/invite', async (req, res, ctx) => {
    const gate = await projectGate(req, res, ctx.params.id as string, 'manager');
    if (!gate) return;
    const { user, project, grants } = gate;
    if (project.archivedAt) return sendError(res, 409, 'PROJECT_ARCHIVED', 'restore the project before inviting people to it');
    const body = (await readJson(req)) as { emails?: unknown; role?: unknown; passwordSetup?: unknown } | null;
    if (!isMemberRole(body?.role)) {
      return sendError(res, 400, 'INVALID_INPUT', 'role must be viewer, editor or manager', { field: 'role' });
    }
    const role = body.role;
    const policy = resolveInvitePolicy(config.policy.invites);
    if (!policy.projectRoles.includes(role)) {
      return sendError(res, 403, 'ROLE_NOT_ALLOWED', `this instance does not allow giving the ${role} role by invitation`, { field: 'role' });
    }
    if (!Array.isArray(body.emails) || body.emails.length === 0 || !body.emails.every((e): e is string => typeof e === 'string')) {
      return sendError(res, 400, 'INVALID_INPUT', 'emails must be a non-empty array of email addresses', { field: 'emails' });
    }
    if (body.passwordSetup !== undefined && typeof body.passwordSetup !== 'boolean') {
      return sendError(res, 400, 'INVALID_INPUT', 'passwordSetup must be true or false', { field: 'passwordSetup' });
    }
    const emails = [...new Set(body.emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
    if (emails.length === 0) return sendError(res, 400, 'INVALID_INPUT', 'emails must name at least one address', { field: 'emails' });
    if (emails.length > PROJECT_INVITE_BATCH_MAX) {
      return sendError(res, 400, 'INVALID_INPUT', `at most ${PROJECT_INVITE_BATCH_MAX} addresses per request`, { field: 'emails' });
    }
    // Who already has an account here is directory knowledge: GET
    // /api/v1/users is for admins, and the collab invite route answers one
    // code so it cannot be probed. A caller without `user.invite` therefore
    // never learns from this route that an account is disabled (it is
    // handled like an unknown address), and spends an hourly allowance of
    // addresses, so the existing-account answer cannot be run over a list.
    // What sharing itself shows them (the person appears on the project) is
    // the residual, described in docs/sharing.md.
    const seesDirectory = evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'user.invite', ['*'], grants);
    if (!seesDirectory && !projectInviteQuota.take(user.id, emails.length)) {
      return sendError(res, 429, 'RATE_LIMITED', `at most ${PROJECT_INVITE_ADDRESSES_PER_HOUR} addresses an hour; try again later`);
    }
    // A link that can set a password is a credential, so the tick counts
    // only for an admin or owner with `user.invite` (`maySetPasswordFromLink`);
    // anyone else's is ignored, not refused, like a hidden form field.
    const passwordSetup = body.passwordSetup === true && maySetPasswordFromLink(config, user, grants);
    const expiresAt = new Date(Date.now() + policy.maxTtlHours * 3_600_000).toISOString();
    const results: ProjectInviteResult[] = [];
    for (const email of emails) {
      results.push(await inviteToProject({ user, project, email, role, seesDirectory, expiresAt, passwordSetup }));
    }
    sendJson(res, 200, { results, link: projectLink(project.id), message: inviteMessageContext(user) });
  });

  // New link for this project's entry on an invitation (invite spec R19).
  // The link version belongs to the invitation, so every link copied for it
  // before stops working, this project's and any other's; whoever needs one
  // copies it again. Shares the console's daily allowance per invitation.
  router.add('POST', '/api/v1/projects/:id/invitations/:invitationId/link', async (req, res, ctx) => {
    const gate = await projectGate(req, res, ctx.params.id as string, 'manager');
    if (!gate) return;
    const { user, project } = gate;
    const inv = await store.getInvitation(ctx.params.invitationId as string);
    if (!inv || inv.revokedAt || inv.acceptedAt || !(inv.projects ?? []).some((p) => p.projectId === project.id)) {
      return sendError(res, 404, 'NOT_FOUND', 'no such open invitation on this project');
    }
    if (invitationStatus(inv) !== 'pending') {
      return sendError(res, 409, 'NOT_PENDING', 'this invitation has expired; invite the address again instead');
    }
    const rotated = await rotateInviteLink(res, user, inv);
    if (!rotated) return;
    sendJson(res, 200, { link: inviteLink(rotated, project.id, user), expiresAt: rotated.expiresAt ?? null });
  });

  // Invite again from the people panel (invite spec R20): a fresh
  // invitation to this project, at the role the expired one gave, for its
  // address. Only for a manager who may invite new people (plans/75 C12),
  // within the same hourly allowance as a project invite. The expired
  // invitation ends in the same step, so its links stop working; whatever
  // else it carried (another project, groups) is not carried over, since
  // those were someone else's to give. It answers as a project invite
  // does, with one row.
  router.add('POST', '/api/v1/projects/:id/invitations/:invitationId/reinvite', async (req, res, ctx) => {
    const gate = await projectGate(req, res, ctx.params.id as string, 'manager');
    if (!gate) return;
    const { user, project, grants } = gate;
    if (project.archivedAt) return sendError(res, 409, 'PROJECT_ARCHIVED', 'restore the project before inviting people to it');
    const policy = resolveInvitePolicy(config.policy.invites);
    if (!mayInviteNewPeople(user, grants, policy)) {
      return sendError(res, 403, 'FORBIDDEN', 'your role cannot invite new people here; ask an admin');
    }
    const old = await store.getInvitation(ctx.params.invitationId as string);
    const entry = old && !old.revokedAt && !old.acceptedAt ? (old.projects ?? []).find((p) => p.projectId === project.id) : undefined;
    if (!old || !entry) return sendError(res, 404, 'NOT_FOUND', 'no such invitation on this project');
    if (invitationStatus(old) !== 'expired') {
      return sendError(res, 409, 'NOT_ENDED', 'only an expired invitation can be invited again');
    }
    if (!policy.projectRoles.includes(entry.role)) {
      return sendError(res, 403, 'ROLE_NOT_ALLOWED', `this instance does not allow giving the ${entry.role} role by invitation`);
    }
    const seesDirectory = evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'user.invite', ['*'], grants);
    if (!seesDirectory && !projectInviteQuota.take(user.id, 1)) {
      return sendError(res, 429, 'RATE_LIMITED', `at most ${PROJECT_INVITE_ADDRESSES_PER_HOUR} addresses an hour; try again later`);
    }
    const result = await inviteToProject({
      user, project, email: old.email, role: entry.role, seesDirectory,
      expiresAt: new Date(Date.now() + policy.maxTtlHours * 3_600_000).toISOString(),
      passwordSetup: old.passwordSetup === true && maySetPasswordFromLink(config, user, grants), reinviteOf: old.id,
    });
    sendJson(res, 200, { results: [result], link: projectLink(project.id), message: inviteMessageContext(user) });
  });

  router.add('PATCH', '/api/v1/projects/:id/members/:userId', async (req, res, ctx) => {
    const gate = await projectGate(req, res, ctx.params.id as string, 'manager');
    if (!gate) return;
    const { user, project } = gate;
    const body = (await readJson(req)) as { role?: unknown } | null;
    if (!isMemberRole(body?.role)) return sendError(res, 400, 'INVALID_INPUT', 'role must be viewer, editor or manager', { field: 'role' });
    const role = body.role;
    if (!resolveInvitePolicy(config.policy.invites).projectRoles.includes(role)) {
      return sendError(res, 403, 'ROLE_NOT_ALLOWED', `this instance does not allow giving the ${role} role`, { field: 'role' });
    }
    const targetId = ctx.params.userId as string;
    if (targetId === project.ownerId) {
      return sendError(res, 409, 'PROJECT_OWNER', 'the owner has no member role; transfer the project to change its owner');
    }
    const existing = await store.getProjectMember(project.id, targetId);
    if (!existing) return sendError(res, 404, 'NOT_FOUND', 'no such member on this project');
    if (existing.role !== role) {
      // Update only: a removal that happens between the read and this write
      // leaves no row, and the change answers 404 instead of re-adding them.
      if (!(await store.updateProjectMemberRole(project.id, targetId, role))) {
        return sendError(res, 404, 'NOT_FOUND', 'no such member on this project');
      }
      await audit(`user:${user.id}`, 'project.member.role', `project:${project.id}`, { userId: targetId, from: existing.role, to: role });
      // The person's open requests for no more than the new role are moot.
      await closeRequestsOnAccess(accessDeps, { projectId: project.id, userId: targetId, role }, `user:${user.id}`);
    }
    const target = await store.getUser(targetId);
    sendJson(res, 200, {
      userId: targetId, name: target ? displayName(target) : targetId,
      ...(target ? { email: target.email } : {}), role, addedAt: existing.addedAt,
    });
  });

  // Managers remove anyone but the owner; anyone may remove themselves (leave).
  router.add('DELETE', '/api/v1/projects/:id/members/:userId', async (req, res, ctx) => {
    const gate = await projectGate(req, res, ctx.params.id as string, 'viewer');
    if (!gate) return;
    const { user, project, access } = gate;
    const targetId = ctx.params.userId as string;
    if (targetId !== user.id && !projectAllows(res, access, 'manager', 'project')) return;
    if (targetId === project.ownerId) {
      return sendError(res, 409, 'PROJECT_OWNER', 'the owner cannot be removed; transfer the project first');
    }
    if (!(await store.deleteProjectMember(project.id, targetId))) return sendError(res, 404, 'NOT_FOUND', 'no such member on this project');
    await audit(`user:${user.id}`, 'project.member.remove', `project:${project.id}`, { userId: targetId, ...(targetId === user.id ? { self: true } : {}) });
    res.writeHead(204); res.end();
  });

  // Take this project off an open invitation. When the invitation was made by
  // a project invite and this project was all it still carried, it is
  // revoked too, so the address can no longer sign in through it. A console
  // invitation (`createdVia: 'console'`) only loses the project: whether it
  // admits the person is an admin's call (`DELETE /api/v1/invitations/:id`,
  // `user.invite`), never a project manager's. The revoke only takes a row
  // that is still pending, so an acceptance that comes first is kept.
  router.add('DELETE', '/api/v1/projects/:id/invitations/:invitationId', async (req, res, ctx) => {
    const gate = await projectGate(req, res, ctx.params.id as string, 'manager');
    if (!gate) return;
    const { user, project } = gate;
    const inv = await store.getInvitation(ctx.params.invitationId as string);
    if (!inv || inv.revokedAt || inv.acceptedAt || !(inv.projects ?? []).some((p) => p.projectId === project.id)) {
      return sendError(res, 404, 'NOT_FOUND', 'no such open invitation on this project');
    }
    const remaining = (inv.projects ?? []).filter((p) => p.projectId !== project.id);
    if (!remaining.length && !inv.groups.length && inv.createdVia === 'project') {
      const revoked = await store.revokeInvitation(inv.id, new Date().toISOString(), { pendingOnly: true });
      if (!revoked) return sendError(res, 404, 'NOT_FOUND', 'no such open invitation on this project');
      await audit(`user:${user.id}`, 'invite.revoke', `invitation:${inv.id}`, { email: inv.email, was: 'pending', via: 'project', projectId: project.id });
    } else {
      if (!(await store.setInvitationProjects(inv.id, remaining))) return sendError(res, 404, 'NOT_FOUND', 'no such open invitation on this project');
      await audit(`user:${user.id}`, 'invite.project.remove', `invitation:${inv.id}`, { email: inv.email, projectId: project.id });
    }
    res.writeHead(204); res.end();
  });

  // Access requests (plans/74 invite spec R6 to R12, access/routes.ts): ask
  // for a project or to edit it, your own asks, and the list, approve and
  // decline for whoever may answer. After the invitation and project regions,
  // so the closures it takes already exist.
  registerAccessRoutes(router, {
    ...accessDeps, memberOf, projectAccessOf, shareProjectWith, issueInvitation, invitationView, inviteLink,
  });
  registerProjectInviteLinks(router, {
    store, config, memberOf, projectGate, projectAccessOf, shareProjectWith, issueInvitation, audit,
    linkSecret: secrets.link, linkVerify, formToken, formTokenOk,
    readForm: async req => { const form = await readSignInBody(req); return form && !form.json ? form : null; },
  });
  registerSupportRoutes(router, {
    store, config, accessDeps, memberOf, projectAccessOf, shareProjectWith, issueInvitation, inviteGroupsRefusal, audit,
    referenceSecret: secrets.session, verifyReferenceSecrets: sessionVerify,
    now: () => appNow().getTime(),
  });

  // POST /sessions/bulk - multi-edit: merge `set` by EXACT input id into every
  // matched session (the client /pro batch rule). Needs BOTH session.edit and
  // project.manage. dryRun previews a per-field diff; apply writes each session
  // via per-session CAS (`matched` is a snapshot, so a session someone edited
  // in between is exactly the one a sweep must not stomp - plans/23 §3.B),
  // reporting losers in `skipped` rather than retrying; commits a revision and
  // a save version with each applied session (`commitSessionRevision`), busts
  // affected render keys, and audits ONE event (keys only - never input VALUES).
  router.add('POST', '/api/v1/sessions/bulk', async (req, res) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const grants = await store.listGrants();
    const pctx = { userId: user.id, groups: user.groups, role: user.role as Role };
    if (!evaluate(pctx, 'session.edit', ['*'], grants) || !evaluate(pctx, 'project.manage', ['*'], grants)) {
      return sendError(res, 403, 'FORBIDDEN', 'session.edit and project.manage required for bulk edits');
    }
    const body = (await readJson(req)) as {
      filter?: { projectId?: string; toolId?: string }; set?: Record<string, unknown>; dryRun?: boolean;
    } | null;
    const set = body?.set && typeof body.set === 'object' && !Array.isArray(body.set) ? body.set : null;
    if (!set || Object.keys(set).length === 0) return sendError(res, 400, 'INVALID_INPUT', 'set with at least one input id required');
    const filter: { projectId?: string; toolId?: string } = {};
    if (typeof body?.filter?.projectId === 'string') filter.projectId = body.filter.projectId;
    if (typeof body?.filter?.toolId === 'string') filter.toolId = body.filter.toolId;
    const keys = Object.keys(set);

    // Only sessions in projects the caller may edit (admins: every project).
    const candidates = await store.listSessionsFiltered(filter);
    const memberships = new Map((await store.listUserProjectMemberships(user.id)).map((m) => [m.projectId, m]));
    const projectCache = new Map<string, ProjectRecord | null>();
    const matched: SessionRecord[] = [];
    for (const s of candidates) {
      if (!projectCache.has(s.projectId)) projectCache.set(s.projectId, await store.getProject(s.projectId));
      const p = projectCache.get(s.projectId);
      if (p && accessAtLeast(effectiveProjectAccess(user, p, memberships.get(p.id) ?? null, grants), 'editor')) matched.push(s);
    }

    if (body?.dryRun) {
      const diffs = matched.map((s) => {
        const before: Record<string, unknown> = {};
        const after: Record<string, unknown> = {};
        for (const k of keys) { before[k] = s.inputs[k]; after[k] = set[k]; }
        return { sessionId: s.id, label: labelOf(s), before, after };
      });
      return sendJson(res, 200, { matched: matched.length, diffs });
    }

    const now = new Date().toISOString();
    const saver = revisionActor(req, user);
    const applied: SessionRecord[] = [];
    const skipped: Array<{ sessionId: string; rev: number; reason?: 'collab-active' }> = [];
    for (const s of matched) {
      const inputs = { ...s.inputs, ...set }; // merge by EXACT input id
      const next: SessionRecord = { ...s, inputs, rev: s.rev + 1, updatedBy: user.id, updatedAt: now };
      const version = { kind: 'save' as const, contributors: [saveContributor(saver, user)], createdBy: user.id };
      if (!(await store.commitSessionRevision({ next, expectedRev: s.rev, actor: saver, version })).committed) {
        // A session in a live room is skipped too, but it is not a conflict.
        // A refusal at the snapshot's own rev on a live session was the room's
        // lease even if the room has let go since (the PUT route's rule).
        const fresh = await store.getSession(s.id);
        const live = await store.collabLeaseActive(s.id) || (!!fresh && !fresh.deletedAt && fresh.rev === s.rev);
        skipped.push({ sessionId: s.id, rev: s.rev, ...(live ? { reason: 'collab-active' as const } : {}) });
        continue;
      }
      applied.push(next);
    }
    // Bust affected render caches (reachable invalidation entry point, plans §6b).
    // The per-session rev bump also changes any future render key that folds in
    // session state; this by-tool bust drops the render plane's own cached bytes.
    for (const toolId of new Set(applied.map((s) => s.toolId))) invalidateRenderByTool(toolId);
    // `skipped` in the audit counts revision conflicts only: stats/overview folds
    // it into conflicts30d.
    const conflicts = skipped.filter((k) => !k.reason).length;
    await audit(`user:${user.id}`, 'sessions.bulk',
      filter.projectId ? `project:${filter.projectId}` : filter.toolId ? `tool:${filter.toolId}` : 'sessions:all',
      { matched: matched.length, applied: applied.length, ...(conflicts ? { skipped: conflicts } : {}),
        ...(conflicts < skipped.length ? { collabActive: skipped.length - conflicts } : {}),
        ...(filter.toolId ? { toolId: filter.toolId } : {}), ...(filter.projectId ? { projectId: filter.projectId } : {}), keys });
    sendJson(res, 200, { applied: applied.length, skipped });
  });
  return { shareProjectWith, projectGate, closeMemberInvitations };
}
