/** Invitations and password sign-in links. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { closeRequestsForEmail } from '../../access/requests.ts';
import type { RequestDeps } from '../../access/types.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { type InstanceConfig, passwordIdpOf } from '../../config/instance.ts';
import { PASSWORD_LINK_TTL_MS, normaliseEmail, passwordSetUrl } from '../../iam/password.ts';
import { safeMessageUrl } from '../../inbox/message-url.ts';
import { type Message, messageAwaits } from '../../inbox/target.ts';
import { randomId, sha256Hex } from '../../lib/crypto.ts';
import type { Notifier } from '../../notify/notify.ts';
import { inviteDomainAllowed, mayInviteNewPeople, resolveInvitePolicy } from '../../policy/invites.ts';
import { maySetPasswordFromLink } from '../../policy/org-config.ts';
import { createWindowQuota, mergeInvitationProject, nameWithoutEmail } from '../../projects/sharing.ts';
import { GROUP_NAMED_ROLES, PERSON_ROLES, type Grant, type Role, evaluate, roleFromGroups } from '../../rbac/evaluate.ts';
import { leadsToOwnerPower, ownerPowerGroups } from '../../rbac/owner-power.ts';
import type {
  InvitationProject, InvitationRecord, ProjectMemberRole, ProjectRecord, Store, UserRecord,
} from '../../store/types.ts';
import { JSON_BODY_CONTROL_BYTES } from '../body-limits.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import type { ResolvedIdp } from './admission.ts';

/** An invitation as the console and the CLI see it (invite spec 2.8). */
export type InvitationWire = {
  id: string; email: string; groups: string[]; invitedBy: string; inviter: { name: string } | null;
  createdAt: string; expiresAt: string | null; acceptedAt: string | null; acceptedUserId: string | null;
  acceptedUser: { name: string; email: string } | null; revokedAt: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  projects: Array<{ projectId: string; name: string | null; role: ProjectMemberRole; invitedBy: { name: string } | null }>;
  createdVia: 'console' | 'project' | 'request' | 'link'; joinLinkId?: string;
  link: string | null; linkVersion: number; openedAt: string | null;
  passwordSetup: boolean; password: 'none' | 'set';
};

/** Why `issueInvitation` wrote nothing. 'invitation-changed': the
 *  invitation there was accepted or revoked while it was being extended. */
export type IssueRefusal = 'invites-not-allowed' | 'domain-not-allowed' | 'invitations-off' | 'account-disabled' | 'invitation-changed';

export type IssueResult =
  | { status: 'created' | 'existing'; invitation: InvitationRecord; extended?: boolean }
  | { status: 'already-member'; userIds: string[] }
  | { status: 'refused'; reason: IssueRefusal };

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface InvitationRoutesWiring {
  readonly store: Store;
  readonly passwordIdp: ReturnType<typeof passwordIdpOf>;
  readonly inviteLink: (inv: Pick<InvitationRecord, 'id' | 'linkVersion'>, projectId: string | null, shownTo: Pick<UserRecord, 'id'>) => string;
  readonly idpProviders: () => Array<{ id: string; name: string; kind: 'oidc' | 'github' | 'password'; loginPath: string; }>;
  readonly config: InstanceConfig;
  readonly resolveIdp: (raw: string | null) => ResolvedIdp | null;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly accessDeps: RequestDeps;
  readonly router: ReturnType<typeof createRouter>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly LOCAL_GROUP_NAME: RegExp;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly passwordLinkRefusal: (email: string, issuer: 'operator' | UserRecord) => Promise<{ status: number; code: string; message: string; } | null>;
  readonly notifier: Notifier;
}

export function registerInvitationRoutes(wiring: InvitationRoutesWiring) {
  const { store, passwordIdp, inviteLink, idpProviders, config, resolveIdp, audit, accessDeps, router, requireAction, LOCAL_GROUP_NAME, memberOf, passwordLinkRefusal, notifier } = wiring;

  // ── invitations (plans/74 W-ID-2) ─────────────────────────────────────────
  // Who may sign in, one email address at a time, and the local groups that
  // person joins on their first admitted sign-in. Nothing is emailed: the
  // console and the CLI show the sign-in address to share. One active
  // invitation per email, so inviting an address again is a no-op that
  // returns the invitation already there. Each pending invitation also has
  // a personal invite link (`inviteLink`, plans/74 invite spec 2.6), which
  // the wires carry; "New link" ends every link copied before it, and
  // "Invite again" writes a fresh invitation for an address whose
  // invitation ended.
  const INVITE_EMAIL = /^[^\s@]+@[^\s@]+$/;
  const INVITE_BATCH_MAX = 200;
  const INVITE_GROUPS_MAX = 50;
  const INVITE_MAX_DAYS = 366;
  /** New links one invitation may get in a day, from the console and the
   *  project people panel together. */
  const INVITE_LINKS_PER_DAY = 10;
  const inviteLinkQuota = createWindowQuota(INVITE_LINKS_PER_DAY, 86_400_000);
  /** Lowest to highest, for "does this group's role outrank the inviter". */
  const ROLE_RANK: readonly Role[] = ['guest', 'viewer', 'member', 'author', 'approver', 'brand-manager', 'admin', 'owner'];
  const invitationStatus = (r: InvitationRecord, now = Date.now()): 'pending' | 'accepted' | 'revoked' | 'expired' =>
    r.revokedAt ? 'revoked'
      : r.acceptedAt ? 'accepted'
        : r.expiresAt && Date.parse(r.expiresAt) <= now ? 'expired' : 'pending';
  /**
   * Whether accepting this invitation gives an owner's power, so that only an
   * owner may hold its link. This reads what the invitation says. The accounts
   * that have the address by now are asked about where a password link is
   * issued and used (`passwordLinkRefusal`), which is the check that decides.
   */
  const ownersInvitation = (inv: Pick<InvitationRecord, 'email' | 'groups'>, grants: readonly Grant[]): boolean =>
    leadsToOwnerPower({ email: inv.email, accounts: [], invitedGroups: inv.groups },
      { grants, roleGroups: config.idp.roleGroups, bootstrapOwners: config.idp.bootstrapOwners });
  /**
   * Invitations as wires, with each person and project read once for the
   * whole list. People are named without their address (`nameWithoutEmail`),
   * as the invite page names them; the console shows addresses in columns
   * of their own. `link` is the workspace link (no project) and is there
   * only while the invitation is pending. `password` is 'set' once the
   * address has a password, after which `passwordSetup` offers nothing.
   * `reader` is who the wires are for: the link names them, and
   * `passwordSetup` says whether the link they copy can set a password. A
   * pending invitation that leads to an owner's power keeps its row and shows
   * its link to owners only.
   */
  const invitationViews = async (rows: readonly InvitationRecord[], reader: UserRecord): Promise<InvitationWire[]> => {
    const userIdOf = (principal: string | undefined): string | null => (principal?.startsWith('user:') ? principal.slice(5) : null);
    const userIds = new Set<string>();
    const projectIds = new Set<string>();
    for (const r of rows) {
      for (const principal of [r.invitedBy, ...(r.projects ?? []).map((p) => p.invitedBy)]) {
        const id = userIdOf(principal);
        if (id) userIds.add(id);
      }
      if (r.acceptedUserId) userIds.add(r.acceptedUserId);
      for (const p of r.projects ?? []) projectIds.add(p.projectId);
    }
    const users = new Map((await store.getUsersByIds([...userIds])).map((u) => [u.id, u]));
    const projects = new Map<string, ProjectRecord>();
    for (const id of projectIds) {
      const project = await store.getProject(id);
      if (project) projects.set(id, project);
    }
    const withPassword = new Set<string>();
    if (passwordIdp) {
      for (const email of new Set(rows.map((r) => r.email))) if (await store.getPasswordCredential(email)) withPassword.add(email);
    }
    const named = (principal: string | undefined): { name: string } | null => {
      const u = users.get(userIdOf(principal) ?? '');
      return u ? { name: nameWithoutEmail(u) } : null;
    };
    const now = Date.now();
    const grants = await store.listGrants();
    const readerSetsPasswords = maySetPasswordFromLink(config, reader, grants);
    return rows.map((r) => {
      const status = invitationStatus(r, now);
      const withheld = reader.role !== 'owner' && ownersInvitation(r, grants);
      const accepted = r.acceptedUserId ? users.get(r.acceptedUserId) : undefined;
      return {
        id: r.id, email: r.email, groups: r.groups, invitedBy: r.invitedBy, inviter: named(r.invitedBy), createdAt: r.createdAt,
        expiresAt: r.expiresAt ?? null, acceptedAt: r.acceptedAt ?? null, acceptedUserId: r.acceptedUserId ?? null,
        acceptedUser: accepted ? { name: nameWithoutEmail(accepted), email: accepted.email } : null,
        revokedAt: r.revokedAt ?? null, status,
        projects: (r.projects ?? []).map((p) => ({
          projectId: p.projectId, name: projects.get(p.projectId)?.name ?? null, role: p.role, invitedBy: named(p.invitedBy ?? r.invitedBy),
        })),
        createdVia: r.createdVia ?? 'console', ...(r.joinLinkId ? { joinLinkId: r.joinLinkId } : {}),
        link: status === 'pending' && !withheld ? inviteLink(r, null, reader) : null,
        linkVersion: r.linkVersion, openedAt: r.openedAt ?? null,
        passwordSetup: r.passwordSetup === true && readerSetsPasswords && !withheld, password: withPassword.has(r.email) ? 'set' : 'none',
      };
    });
  };
  /** One invitation as a wire. The approve route of access requests answers with it. */
  const invitationView = async (r: InvitationRecord, reader: UserRecord): Promise<InvitationWire> => (await invitationViews([r], reader))[0]!;
  /**
   * The sign-ins an invite message names ("Sign in as sam@work.com with
   * Google or GitHub"): every OIDC and GitHub sign-in, or the password one
   * when it is the only way in. A password is set from a link, so someone
   * who has none yet cannot use it to answer an invitation.
   */
  const inviteProviders = (): string[] => {
    const all = idpProviders();
    const named = all.filter((p) => p.kind !== 'password');
    return (named.length ? named : all).map((p) => p.name);
  };
  /** What the console needs to describe invitations honestly: the address to
   *  share, whether this deployment's admission rule reads invitations, and
   *  what an invite message says (the sign-ins, the password option, the
   *  domains whose invitations start with it ticked, and `instance.inviteNote`). */
  const invitationContext = () => ({
    signInUrl: config.instance.baseUrl,
    admission: {
      policy: !!config.idp.admission,
      invitations: config.idp.admission?.invitations !== false,
    },
    providers: inviteProviders(),
    passwordSignIn: !!passwordIdp,
    passwordDomains: resolveInvitePolicy(config.policy.invites).passwordDomains,
    inviteNote: config.instance.inviteNote ?? null,
  });

  /**
   * The accounts that have shown they hold this address, as opposed to every
   * account whose stored `users.email` merely says so. `users.email` is the
   * claim from the latest sign-in, verified or not, so an address an attacker
   * typed into a self-registration IdP would otherwise collect whatever was
   * shared with the real person. An account holds the address when one of its
   * sign-ins carries it and either the IdP verified it (the linking flag from
   * migration 0039) or the source is one the operator vouches for (the
   * reverse proxy, the dev provider, an IdP set to `emailVerification:
   * "trusted"`), or when it accepted the address's invitation, which needs a
   * verified sign-in, or when it has no sign-in yet (provisioned by the
   * operator). This is the bar an invitation's acceptance sets, so
   * sharing directly never reaches further than an invitation would.
   * `claimed` is every account naming the address, for the disabled check.
   */
  const trustedEmailSource = (idpId: string): boolean =>
    idpId === 'proxy' ? config.proxyAuth.enabled
      : idpId === 'dev' ? config.dev.enabled
        : resolveIdp(idpId)?.constraints.emailVerification === 'trusted';
  const accountsHoldingEmail = async (email: string): Promise<{ holders: UserRecord[]; claimed: UserRecord[] }> => {
    const e = email.trim().toLowerCase();
    const [claimed, verified, invitation] = await Promise.all([
      store.findUsersByEmail(e), store.findUsersByVerifiedEmail(e), store.findActiveInvitation(e),
    ]);
    const holders = new Map(verified.map((u) => [u.id, u]));
    if (invitation?.acceptedUserId && !holders.has(invitation.acceptedUserId)) {
      const accepted = await store.getUser(invitation.acceptedUserId);
      if (accepted) holders.set(accepted.id, accepted);
    }
    for (const u of claimed) {
      if (holders.has(u.id)) continue;
      // An account with no sign-in at all was provisioned by the operator
      // (SCIM, a seed): every sign-in writes an identity row, and migration
      // 0039 wrote one for every account before it.
      const signIns = await store.listIdentities(u.id);
      if (!signIns.length || signIns.some((i) => i.email === e && (i.emailVerified || trustedEmailSource(i.idp)))) holders.set(u.id, u);
    }
    return { holders: [...holders.values()], claimed };
  };

  /**
   * Why `actor` may not attach these local groups to an invitation, or null.
   * Attaching groups to an invitation assigns groups, so it carries every
   * control PUT /api/v1/users/:id/local-groups and the grant guard carry:
   *   - grant.edit, the action that edits a person's local groups;
   *   - no group whose mapped role outranks the inviter's own role (an
   *     owner group is owner-only, the grant guard's rule);
   *   - no group holding a grant for an owner-only action, unless an owner
   *     is inviting;
   *   - each group exists in the local registry. An owner may also name an
   *     IdP group or a role-mapped name: with a groupless IdP the owner group
   *     exists only as the bootstrap owner's IdP group, and an invitation is
   *     the console's one way to add a second owner.
   * Asked when an invitation is written and again when it is invited again.
   */
  const inviteGroupsRefusal = async (
    actor: UserRecord, groups: readonly string[], allowUnregistered = false,
  ): Promise<{ status: number; code: string; message: string; field?: string } | null> => {
    if (!groups.length) return null;
    const grants = await store.listGrants();
    const actorCtx = { userId: actor.id, groups: actor.groups, role: actor.role as Role };
    if (!evaluate(actorCtx, 'grant.edit', ['*'], grants)) {
      return { status: 403, code: 'FORBIDDEN', message: 'grant.edit required to invite people into groups', field: 'groups' };
    }
    const isOwner = actor.role === 'owner';
    const ownerPower = ownerPowerGroups(groups, { grants, roleGroups: config.idp.roleGroups });
    if (ownerPower.owner.length && !isOwner) {
      return { status: 403, code: 'OWNER_ONLY', message: `only an owner can invite into an owner group: ${ownerPower.owner.join(', ')}` };
    }
    const actorRank = ROLE_RANK.indexOf(actor.role as Role);
    const above = groups.filter((g) => ROLE_RANK.indexOf(roleFromGroups([g], config.idp.roleGroups)) > actorRank);
    if (above.length) {
      return { status: 403, code: 'ROLE_ESCALATION', message: `these groups carry a role above yours: ${above.join(', ')}`, field: 'groups' };
    }
    if (!isOwner && ownerPower.granted.length) {
      return { status: 403, code: 'OWNER_ONLY_ACTION', message: `only an owner can invite into a group holding owner-only grants: ${ownerPower.granted.join(', ')}`, field: 'groups' };
    }
    if (allowUnregistered) return null;
    const registry = new Set((await store.listLocalGroups()).map((g) => g.name));
    const ownerNamable = new Set<string>();
    if (isOwner) {
      for (const u of await store.listUsers()) for (const g of u.idpGroups) ownerNamable.add(g);
      for (const role of PERSON_ROLES) {
        const names = config.idp.roleGroups[role] ?? (GROUP_NAMED_ROLES.includes(role) ? [role] : []);
        for (const n of names) ownerNamable.add(n);
      }
    }
    const unknown = groups.filter((g) => !registry.has(g) && !ownerNamable.has(g));
    if (unknown.length) return { status: 400, code: 'UNKNOWN_GROUP', message: `not local groups: ${unknown.join(', ')}`, field: 'groups' };
    return null;
  };

  /** An `expiresAt` from a request body: absent, or an ISO time in the
   *  future and at most `INVITE_MAX_DAYS` away. */
  const parseInviteExpiry = (raw: unknown): { at?: string } | { error: string } => {
    if (raw === undefined || raw === null || raw === '') return {};
    const t = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
    const now = Date.now();
    if (!Number.isFinite(t)) return { error: 'expiresAt must be an ISO 8601 date-time' };
    if (t <= now) return { error: 'expiresAt must be in the future' };
    if (t > now + INVITE_MAX_DAYS * 86_400_000) return { error: `expiresAt must be within ${INVITE_MAX_DAYS} days` };
    return { at: new Date(t).toISOString() };
  };
  /**
   * Write, or extend, the invitation that lets a new person in (invite spec
   * 2.9). Every route that invites an address comes through here: the
   * console (R15), Invite again (R14, R20), a project invite (R18) and an
   * approved join or switch request (access/routes.ts). In order:
   *   - an address an account has shown it holds needs no invitation
   *     ('already-member'), and one that a disabled account names would
   *     never be let in ('account-disabled'). A caller that has already
   *     shared with, or refused, those accounts passes `accountsChecked`;
   *   - `policy.invites`: the allow tier, then the domain list;
   *   - `idp.admission.invitations: false`, under which sign-in reads no
   *     invitation, so one written now would never be accepted;
   *   - one active invitation per address: a new one is written, or the
   *     projects are merged into the one there (a role is only raised and
   *     its end date never moves). An accepted one comes back unchanged.
   * `passwordSetup` is kept only when `maySetPasswordFromLink` allows it for
   * the actor, and this only ever turns it on. On an invitation that gives an
   * owner's power only an owner turns it on. A new invitation supersedes
   * the address's open join request. Audited `invite.create` (`via` the
   * route, or 'reinvite' with `from` for Invite again) or `invite.extend`.
   */
  const issueInvitation = async (actor: UserRecord, input: {
    email: string; groups: string[]; projects: InvitationProject[]; expiresAt?: string;
    createdVia: 'console' | 'project' | 'request'; passwordSetup?: boolean;
    /** The caller already shared with, or refused, every account that holds the address. */
    accountsChecked?: boolean;
    /** Invite again: the ended invitation this one replaces. */
    reinviteOf?: string;
  }): Promise<IssueResult> => {
    const email = input.email.trim().toLowerCase();
    if (!input.accountsChecked) {
      const { holders, claimed } = await accountsHoldingEmail(email);
      if ([...holders, ...claimed].some((u) => u.disabledAt)) return { status: 'refused', reason: 'account-disabled' };
      if (holders.length) return { status: 'already-member', userIds: holders.map((u) => u.id) };
    }
    const grants = await store.listGrants();
    const policy = resolveInvitePolicy(config.policy.invites);
    if (!mayInviteNewPeople(actor, grants, policy)) return { status: 'refused', reason: 'invites-not-allowed' };
    if (!inviteDomainAllowed(email, policy)) return { status: 'refused', reason: 'domain-not-allowed' };
    if (config.idp.admission?.invitations === false) return { status: 'refused', reason: 'invitations-off' };
    const mayTick = (inv: Pick<InvitationRecord, 'email' | 'groups'>): boolean =>
      input.passwordSetup === true && maySetPasswordFromLink(config, actor, grants)
      && (actor.role === 'owner' || !ownersInvitation(inv, grants));
    const passwordSetup = mayTick({ email, groups: input.groups });
    const principal = `user:${actor.id}`;
    const { invitation, created } = await store.createInvitation({
      id: `inv_${randomId(10)}`, email, groups: input.groups, invitedBy: principal, createdAt: new Date().toISOString(),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.projects.length ? { projects: input.projects } : {}),
      createdVia: input.createdVia, ...(passwordSetup ? { passwordSetup: true } : {}),
    });
    if (created) {
      await audit(principal, 'invite.create', `invitation:${invitation.id}`, {
        email, groups: invitation.groups, ...(input.projects.length ? { projects: input.projects } : {}),
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        via: input.reinviteOf ? 'reinvite' : input.createdVia, ...(input.reinviteOf ? { from: input.reinviteOf } : {}),
        passwordSetup,
      });
      await closeRequestsForEmail(accessDeps, { email }, principal);
      return { status: 'created', invitation };
    }
    if (invitation.acceptedAt) return { status: 'existing', invitation };
    let current = invitation;
    let extended = false;
    for (const entry of input.projects) {
      const merged = mergeInvitationProject(current.projects ?? [], entry);
      if (!merged.changed) continue;
      const updated = await store.setInvitationProjects(current.id, merged.projects);
      if (!updated) return { status: 'refused', reason: 'invitation-changed' };
      await audit(principal, 'invite.extend', `invitation:${current.id}`, { email, project: entry });
      current = updated;
      extended = true;
    }
    if (!current.passwordSetup && mayTick(current)) {
      const updated = await store.setInvitationPasswordSetup(current.id, true);
      if (!updated) return { status: 'refused', reason: 'invitation-changed' };
      await audit(principal, 'invite.extend', `invitation:${current.id}`, { email, passwordSetup: true });
      current = updated;
      extended = true;
    }
    return { status: 'existing', invitation: current, extended };
  };

  /** Raise a pending invitation's link version, within its daily allowance,
   *  and audit it. Answers 429 or 404 itself and returns null then. */
  const rotateInviteLink = async (res: ServerResponse, actor: UserRecord, inv: InvitationRecord): Promise<InvitationRecord | null> => {
    if (!inviteLinkQuota.take(inv.id)) {
      sendError(res, 429, 'RATE_LIMITED', `at most ${INVITE_LINKS_PER_DAY} new links a day for one invitation; try again tomorrow`);
      return null;
    }
    const rotated = await store.rotateInvitationLink(inv.id);
    if (!rotated) { sendError(res, 404, 'NOT_FOUND', 'no such pending invitation'); return null; }
    await audit(`user:${actor.id}`, 'invite.link', `invitation:${rotated.id}`, { email: rotated.email, version: rotated.linkVersion });
    return rotated;
  };

  router.add('GET', '/api/v1/invitations', async (req, res) => {
    const reader = await requireAction(req, res, 'user.invite');
    if (!reader) return;
    sendJson(res, 200, { invitations: await invitationViews(await store.listInvitations(), reader), ...invitationContext() },
      { 'cache-control': 'no-store' });
  });

  router.add('POST', '/api/v1/invitations', async (req, res) => {
    const actor = await requireAction(req, res, 'user.invite');
    if (!actor) return;
    const body = (await readJson(req)) as { emails?: unknown; groups?: unknown; expiresAt?: unknown; passwordSetup?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'INVALID_INPUT', 'body must be a JSON object');

    if (!Array.isArray(body.emails) || body.emails.length === 0 || !body.emails.every((e): e is string => typeof e === 'string')) {
      return sendError(res, 400, 'INVALID_INPUT', 'emails must be a non-empty array of email addresses', { field: 'emails' });
    }
    const emails = [...new Set(body.emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
    if (emails.length === 0) return sendError(res, 400, 'INVALID_INPUT', 'emails must name at least one address', { field: 'emails' });
    if (emails.length > INVITE_BATCH_MAX) {
      return sendError(res, 400, 'INVALID_INPUT', `at most ${INVITE_BATCH_MAX} addresses per request`, { field: 'emails' });
    }
    const badEmails = emails.filter((e) => e.length > 254 || !INVITE_EMAIL.test(e));
    if (badEmails.length) {
      return sendError(res, 400, 'INVALID_INPUT', `not email addresses: ${badEmails.slice(0, 5).join(', ')}`, { field: 'emails' });
    }
    if (body.passwordSetup !== undefined && typeof body.passwordSetup !== 'boolean') {
      return sendError(res, 400, 'INVALID_INPUT', 'passwordSetup must be true or false', { field: 'passwordSetup' });
    }

    let groups: string[] = [];
    if (body.groups !== undefined && body.groups !== null) {
      if (!Array.isArray(body.groups) || !body.groups.every((g): g is string => typeof g === 'string')) {
        return sendError(res, 400, 'INVALID_INPUT', 'groups must be an array of local group names', { field: 'groups' });
      }
      groups = [...new Set(body.groups.map((g) => g.trim()).filter(Boolean))];
      if (groups.length > INVITE_GROUPS_MAX) {
        return sendError(res, 400, 'INVALID_INPUT', `at most ${INVITE_GROUPS_MAX} groups per invitation`, { field: 'groups' });
      }
      const badGroups = groups.filter((g) => !LOCAL_GROUP_NAME.test(g));
      if (badGroups.length) {
        return sendError(res, 400, 'INVALID_INPUT', `group names must be slugs (letters, digits, . _ -), 64 characters at most: ${badGroups.join(', ')}`, { field: 'groups' });
      }
    }
    const refusal = await inviteGroupsRefusal(actor, groups);
    if (refusal) return sendError(res, refusal.status, refusal.code, refusal.message, refusal.field ? { field: refusal.field } : undefined);

    const expiry = parseInviteExpiry(body.expiresAt);
    if ('error' in expiry) return sendError(res, 400, 'INVALID_INPUT', expiry.error, { field: 'expiresAt' });
    const expiresAt = expiry.at;

    const createdAt = new Date().toISOString();
    type Applied = { email: string; status: 'applied' | 'already' | 'refused'; reason?: string; userIds: string[]; groups: string[]; created: false };
    const out: Array<(InvitationWire & { created: boolean }) | Applied> = [];
    // policy.invites governs every invitation that lets a new person sign in,
    // this route's included: `issueInvitation` applies the `allow` tier and
    // the domain list to each address that gets an invitation. Giving groups
    // to an account that already exists is not inviting, so they do not
    // apply to that branch, and an account that holds an address asked
    // without groups needs nothing at all ('already', plans/75 A5).
    for (const email of emails) {
      const refuse = (reason: string): Applied => ({ email, status: 'refused', reason, userIds: [], groups, created: false });
      // An address that already has an account gets the groups now instead of
      // an invitation (plans/74), under every check above. Not your own
      // account, not a disabled one, and an owner's only by an owner, the
      // same lines the People view's disable and revoke routes hold. Only an
      // account that has shown it holds the address takes them
      // (`accountsHoldingEmail`); one that merely claims it gets an
      // invitation, which a verified sign-in has to accept.
      const { holders, claimed } = groups.length ? await accountsHoldingEmail(email) : { holders: [], claimed: [] };
      const named = [...holders, ...claimed];
      if (holders.length) {
        if (named.some((a) => a.id === actor.id)) { out.push(refuse('self')); continue; }
        if (named.some((a) => a.disabledAt)) { out.push(refuse('account-disabled')); continue; }
        if (actor.role !== 'owner' && named.some((a) => a.role === 'owner')) { out.push(refuse('owner-only')); continue; }
        const accounts = holders;
        const registry = new Set((await store.listLocalGroups()).map((g) => g.name));
        for (const name of groups.filter((g) => !registry.has(g))) await store.putLocalGroup({ name, createdAt });
        for (const account of accounts) {
          const joined = groups.filter((g) => !account.localGroups.includes(g));
          if (!joined.length) continue;
          const updated = await store.setLocalGroups(account.id, [...account.localGroups, ...joined]);
          if (updated) {
            await audit(`user:${actor.id}`, 'user.local-groups', `user:${updated.id}`, { localGroups: updated.localGroups, via: 'invitation' });
          }
        }
        out.push({ email, status: 'applied', userIds: accounts.map((a) => a.id), groups, created: false });
        continue;
      }
      const issued = await issueInvitation(actor, {
        email, groups, projects: [], ...(expiresAt ? { expiresAt } : {}), createdVia: 'console', passwordSetup: body.passwordSetup === true,
      });
      if (issued.status === 'refused') { out.push(refuse(issued.reason)); continue; }
      if (issued.status === 'already-member') { out.push({ email, status: 'already', userIds: issued.userIds, groups, created: false }); continue; }
      out.push({ ...(await invitationView(issued.invitation, actor)), created: issued.status === 'created' });
    }
    sendJson(res, out.some((r) => r.created) ? 201 : 200, { invitations: out, ...invitationContext() });
  });

  // New link (invite spec R13): every link copied for this invitation before,
  // the console's and each project's alike, stops working. Only while it is
  // pending; an invitation that ended is invited again instead.
  router.add('POST', '/api/v1/invitations/:id/link', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'user.invite');
    if (!actor) return;
    const inv = await store.getInvitation(ctx.params.id as string);
    if (!inv || inv.revokedAt) return sendError(res, 404, 'NOT_FOUND', 'no such active invitation');
    if (invitationStatus(inv) !== 'pending') {
      return sendError(res, 409, 'NOT_PENDING', 'only a pending invitation gets a new link; invite the address again instead');
    }
    // A new link ends the one an owner sent, and a non-owner is shown neither.
    if (actor.role !== 'owner' && ownersInvitation(inv, await store.listGrants())) {
      return sendError(res, 403, 'OWNER_ONLY', 'only an owner can replace the link of an invitation that gives owner access');
    }
    const rotated = await rotateInviteLink(res, actor, inv);
    if (!rotated) return;
    sendJson(res, 200, { invitation: await invitationView(rotated, actor) });
  });

  // Invite again (invite spec R14): a fresh invitation, with a new link, for
  // the address of one that expired or was revoked. Its groups pass the
  // checks of a new invitation, asked again now; its projects keep the
  // people who put them there, whose standing acceptance asks again. An
  // expired invitation ends in the same step, so its links stop working.
  // Without `expiresAt` the new one ends after `policy.invites.maxTtlHours`,
  // or never when the old one never did.
  router.add('POST', '/api/v1/invitations/:id/reinvite', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'user.invite');
    if (!actor) return;
    const old = await store.getInvitation(ctx.params.id as string);
    if (!old) return sendError(res, 404, 'NOT_FOUND', 'no such invitation');
    const was = invitationStatus(old);
    if (was !== 'expired' && was !== 'revoked') {
      return sendError(res, 409, 'NOT_ENDED', 'only an invitation that expired or was revoked can be invited again');
    }
    const body = (await readJson(req)) as { expiresAt?: unknown } | null;
    if (body !== null && (typeof body !== 'object' || Array.isArray(body))) return sendError(res, 400, 'INVALID_INPUT', 'body must be a JSON object');
    const expiry = parseInviteExpiry(body?.expiresAt);
    if ('error' in expiry) return sendError(res, 400, 'INVALID_INPUT', expiry.error, { field: 'expiresAt' });
    const active = await store.findActiveInvitation(old.email);
    if (active && invitationStatus(active) !== 'expired') {
      return sendError(res, 409, 'ACTIVE_INVITATION', 'this address already has an invitation', { invitation: await invitationView(active, actor) });
    }
    const refusal = await inviteGroupsRefusal(actor, old.groups);
    if (refusal) return sendError(res, refusal.status, refusal.code, refusal.message, refusal.field ? { field: refusal.field } : undefined);
    const ttlHours = resolveInvitePolicy(config.policy.invites).maxTtlHours;
    const expiresAt = expiry.at ?? (old.expiresAt ? new Date(Date.now() + ttlHours * 3_600_000).toISOString() : undefined);
    // An entry with no inviter of its own was the old invitation's inviter's;
    // naming them keeps acceptance asking about the same person.
    const projects = (old.projects ?? []).map((p) => ({ ...p, invitedBy: p.invitedBy ?? old.invitedBy }));
    const issued = await issueInvitation(actor, {
      email: old.email, groups: old.groups, projects, ...(expiresAt ? { expiresAt } : {}),
      createdVia: old.createdVia === 'link' ? 'console' : old.createdVia ?? 'console', passwordSetup: old.passwordSetup === true, reinviteOf: old.id,
    });
    if (issued.status === 'existing') {
      return sendError(res, 409, 'ACTIVE_INVITATION', 'this address already has an invitation', { invitation: await invitationView(issued.invitation, actor) });
    }
    if (issued.status === 'already-member') {
      return sendError(res, 409, 'ALREADY_MEMBER', 'an account already holds this address, so it needs no invitation', { userIds: issued.userIds });
    }
    if (issued.status === 'refused') {
      const refused: Record<IssueRefusal, [number, string, string]> = {
        'invites-not-allowed': [403, 'FORBIDDEN', 'your role cannot invite new people here'],
        'domain-not-allowed': [403, 'DOMAIN_NOT_ALLOWED', 'this instance does not invite addresses at this domain'],
        'invitations-off': [409, 'INVITATIONS_OFF', 'sign-in reads no invitations on this instance (idp.admission.invitations is false)'],
        'account-disabled': [409, 'ACCOUNT_DISABLED', 'this address belongs to a disabled account; re-enable it first'],
        'invitation-changed': [409, 'INVITATION_CHANGED', 'the invitation changed meanwhile; try again'],
      };
      const [status, code, message] = refused[issued.reason];
      return sendError(res, status, code, message);
    }
    sendJson(res, 201, { invitation: await invitationView(issued.invitation, actor) });
  });

  router.add('DELETE', '/api/v1/invitations/:id', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'user.invite');
    if (!actor) return;
    const existing = await store.getInvitation(ctx.params.id as string);
    if (!existing || existing.revokedAt) return sendError(res, 404, 'NOT_FOUND', 'no such active invitation');
    // Revoking an accepted invitation can block that person's next sign-in, so
    // an owner's stays owner-only, like disabling an owner.
    if (existing.acceptedUserId && actor.role !== 'owner') {
      const invitee = await store.getUser(existing.acceptedUserId);
      if (invitee?.role === 'owner') return sendError(res, 403, 'OWNER_ONLY', "only an owner can revoke an owner's invitation");
    }
    const revoked = await store.revokeInvitation(existing.id, new Date().toISOString());
    if (!revoked) return sendError(res, 404, 'NOT_FOUND', 'no such active invitation');
    await audit(`user:${actor.id}`, 'invite.revoke', `invitation:${revoked.id}`, {
      email: revoked.email, was: invitationStatus(existing),
    });
    sendJson(res, 200, await invitationView(revoked, actor));
  });

  // ── password sign-in links (plans/74) ──────────────────────────────────────
  // How a person gets an email and password sign-in: an admin or owner issues
  // a one-time link here and passes it on by hand (nothing is emailed). The
  // link opens GET /api/auth/password/set. Whoever holds it can set the
  // password for the address and so sign in as that address, which is why
  // this takes a person's session (never a service token), the admin role
  // and `user.invite`, and why `passwordLinkRefusal` keeps an address that
  // leads to an owner, or to an account that signs in some other way,
  // owner-only. The same rules are asked again when the link is used.
  router.add('POST', '/api/v1/admin/password-links', async (req, res) => {
    const actor = await memberOf(req);
    if (!actor) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const actorCtx = { userId: actor.id, groups: actor.groups, role: actor.role as Role };
    if (!['admin', 'owner'].includes(actor.role) || !evaluate(actorCtx, 'user.invite', ['*'], await store.listGrants())) {
      return sendError(res, 403, 'FORBIDDEN', 'an admin or owner with user.invite issues sign-in links');
    }
    if (!passwordIdp) return sendError(res, 404, 'NO_PASSWORD_SIGN_IN', 'email and password sign-in is not configured on this instance');
    const body = (await readJson(req, JSON_BODY_CONTROL_BYTES)) as { email?: unknown; purpose?: unknown } | null;
    const email = typeof body?.email === 'string' ? normaliseEmail(body.email) : '';
    if (!email || email.length > 254 || !INVITE_EMAIL.test(email)) {
      return sendError(res, 400, 'INVALID_INPUT', 'email must be an email address', { field: 'email' });
    }
    const purpose = body?.purpose;
    if (purpose !== 'setup' && purpose !== 'reset') {
      return sendError(res, 400, 'INVALID_INPUT', 'purpose must be "setup" or "reset"', { field: 'purpose' });
    }
    const refused = await passwordLinkRefusal(email, actor);
    if (refused) return sendError(res, refused.status, refused.code, refused.message, refused.code === 'NOT_ADMITTED' ? { field: 'email' } : undefined);
    const token = randomId(32);
    const now = Date.now();
    const expiresAt = new Date(now + PASSWORD_LINK_TTL_MS).toISOString();
    await store.createPasswordLink({
      tokenHash: sha256Hex(token), email, purpose, createdBy: `user:${actor.id}`, createdAt: new Date(now).toISOString(), expiresAt,
    });
    await audit(`user:${actor.id}`, 'auth.password.link.issue', 'session', { idp: passwordIdp.id, email, purpose });
    sendJson(res, 201, { url: passwordSetUrl(config.instance.baseUrl, token), expiresAt }, { 'cache-control': 'no-store' });
  });

  router.add('GET', '/api/v1/messages', async (req, res) => {
    if (!(await requireAction(req, res, 'message.send'))) return;
    const [messages, counts] = [await store.listMessages(), await store.ackCounts()];
    sendJson(res, 200, { messages: messages.map((m) => ({ ...m, awaits: messageAwaits(m), acks: counts.get(m.id) ?? 0 })) });
  });

  router.add('POST', '/api/v1/messages', async (req, res) => {
    const user = await requireAction(req, res, 'message.send');
    if (!user) return;
    const body = (await readJson(req)) as Partial<Message> | null;
    if (!body?.title || typeof body.title !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'title required');
    if (body.cta && !safeMessageUrl(body.cta.url)) return sendError(res, 400, 'INVALID_INPUT', 'cta.url must be an HTTP URL or an instance-relative path');
    const msg: Message = {
      id: `msg_${randomId(8)}`,
      kind: (['announcement', 'upgrade', 'policy', 'approval', 'expiry'] as const).includes(body.kind as never) ? body.kind as Message['kind'] : 'announcement',
      severity: (['info', 'action', 'blocking'] as const).includes(body.severity as never) ? body.severity as Message['severity'] : 'info',
      audience: body.audience ?? {},
      title: body.title.slice(0, 200),
      ...(body.body ? { body: String(body.body).slice(0, 4000) } : {}),
      ...(body.cta ? { cta: body.cta } : {}),
      ...(body.startsAt ? { startsAt: body.startsAt } : {}),
      ...(body.endsAt ? { endsAt: body.endsAt } : {}),
      dismissible: body.dismissible !== false,
    };
    await store.putMessage(msg);
    await audit(`user:${user.id}`, 'message.send', `message:${msg.id}`, { kind: msg.kind, severity: msg.severity });
    // Webhook only (plans/35 wave 1): a broadcast forwarded to the org's own
    // endpoint (a chat channel, usually). Mailing every member would double
    // the inbox this message IS.
    notifier.event('message.sent', { id: msg.id, kind: msg.kind, severity: msg.severity, title: msg.title });
    sendJson(res, 201, msg);
  });
  return { accountsHoldingEmail, inviteGroupsRefusal, issueInvitation, inviteProviders, invitationStatus, INVITE_EMAIL, rotateInviteLink, invitationView };
}
