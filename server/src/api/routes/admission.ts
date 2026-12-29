/** Identity provider resolution and who is admitted. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { InvitePages, InviteRef } from '../../access/invite-routes.ts';
import type { JoinRefused } from '../../access/join-links.ts';
import { acceptedNotice, noticeContext, skippedNotice, welcomeNotice } from '../../access/messages.ts';
import { relativeTime, utcDay } from '../../access/pages.ts';
import { DECLINE_SHOWN_DAYS, closeRequestsForEmail, requestStateFor } from '../../access/requests.ts';
import type { AskIdentity, AskTokenPayload, RequestDeps } from '../../access/types.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { type InstanceConfig, type Secrets, linkByEmailFor, sessionKeys } from '../../config/instance.ts';
import { type JoinAsk, admissionRefusedHtml } from '../../iam/activate-page.ts';
import {
  type AdmissionDecision, type AdmissionIdentity, type AdmissionIdp, type AdmissionPartner, decideAdmission,
  emailIsVerified,
} from '../../iam/admission.ts';
import { LINKED_STANDING_DAYS, type SignInResolution, accountSignInSeen } from '../../iam/identities.ts';
import { displayName } from '../../iam/member.ts';
import type { OidcPolicy } from '../../iam/oidc.ts';
import { mintToken, verifyToken } from '../../iam/tokens.ts';
import type { PeopleNotifier } from '../../notify/people.ts';
import { mayInviteNewPeople, resolveInvitePolicy } from '../../policy/invites.ts';
import { admittingDomains, domainOfEmail } from '../../programmes/domains.ts';
import { type HoldScope, effectivePartner, heldBy, invitationHeld, placementGroups } from '../../programmes/hold.ts';
import { PARTNER_GROUP, isProgrammeGroup, isProgrammeScoped } from '../../programmes/types.ts';
import type { Grant } from '../../rbac/evaluate.ts';
import { type ProjectAccess, accessAtLeast } from '../../rbac/project-access.ts';
import type { InvitationRecord, ProjectMemberRole, ProjectRecord, Store, UserRecord } from '../../store/types.ts';
import { sendError } from '../router.ts';
import { STATE_COOKIE } from '../app-support.ts';

// ── IdP resolution (plans/36 §3) ──────────────────────────────────────────
// 'primary' (or absent) is the idp block itself, untouched semantics and raw
// subs; an additional IdP namespaces its subs `<id>:<sub>` so two issuers
// handing out the same bare sub can never collide into one row. Confidential
// secrets ride the env var the ref names - the provider-credentialRef
// precedent (see the config-managed provider credential resolution below).
export interface ResolvedIdp {
  /** `oidc` for the primary and any issuer; `github` for the OAuth 2.0
   *  adapter (iam/github.ts); `password` for email and password (iam/password.ts). */
  kind: 'oidc' | 'github' | 'password';
  id: string; issuer: string; clientId: string; displayName: string;
  groupsClaim: string; claimMap: InstanceConfig['idp']['claimMap']; clientSecret?: string; subPrefix: string;
  /** Per-IdP sign-in constraints (plans/74 W-ID-1); never inherited between IdPs. */
  constraints: AdmissionIdp; scope: string; authParams: Record<string, string>; oidc: OidcPolicy;
  /** Whether a verified email may link this IdP's sign-in to an existing user (`linkByEmailFor`). */
  linkByEmail: boolean;
}

// ── admission (plans/74 W-ID-1) ───────────────────────────────────────────
// Asked after the identity is verified and BEFORE any user row is written,
// on every sign-in, so removing someone from the list blocks their next
// sign-in. The active invitation for the email (plans/74 W-ID-2) rides
// along so the caller can accept it once the user row exists. An accepted
// invitation keeps admitting until it is revoked, so its old expiry no
// longer applies; a pending one admits only before its expiry.
//
// "Disabled" is read across every row with the same email, not only this
// sub: subs are namespaced per IdP and email is not unique, so a person
// disabled under one IdP must not walk back in through another (or as a
// fresh row that the lists or their accepted invitation would admit).
export type SignInAdmission = AdmissionDecision & { partnerHeld?: boolean; invitation: InvitationRecord | null };

/** A sign-in started from an invite page, carried to the refusal: the
 *  invitation it was for and the link it came from. */
export type InviteCarried = { ref: InviteRef; invitation: InvitationRecord };

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface AdmissionRoutesWiring {
  readonly config: InstanceConfig;
  readonly secrets: Secrets;
  readonly store: Store;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly accessDeps: RequestDeps;
  readonly people: PeopleNotifier;
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly projectAccessOf: (user: UserRecord, project: ProjectRecord, grants?: Grant[]) => Promise<ProjectAccess>;
  readonly shareProjectWith: (project: ProjectRecord, target: UserRecord, role: ProjectMemberRole, actor: { principal: string; name: string; userId: string | null; }, via: 'invite' | 'invitation' | 'request', opts?: { message?: boolean; }) => Promise<'added' | 'already'>;
  readonly formToken: (req: IncomingMessage) => { nonce: string; cookie: string; };
  readonly idpLabel: (idp: string) => string;
  readonly invitePages: InvitePages;
  readonly passwordPageHeaders: { 'content-type': string; 'cache-control': string; 'x-content-type-options': string; 'referrer-policy': string; 'content-security-policy': string; };
}

export function registerAdmissionRoutes(wiring: AdmissionRoutesWiring) {
  const { config, secrets, store, audit, accessDeps, people, sessionVerify } = wiring;

  /** The authorize-request extras and admission pins one IdP block declares. */
  const idpExtras = (c: typeof config.idp | (typeof config.idp.additional)[number]) => ({
    oidc: { tokenEndpointAuthMethod: c.tokenEndpointAuthMethod, signingAlgorithm: c.signingAlgorithm,
      trustedAudiences: c.trustedAudiences, assurance: c.assurance } satisfies OidcPolicy,
    constraints: {
      ...(c.hostedDomain ? { hostedDomain: c.hostedDomain } : {}),
      ...(c.tenantId ? { tenantId: c.tenantId } : {}),
      emailVerification: c.emailVerification ?? 'claim',
    } satisfies AdmissionIdp,
    linkByEmail: linkByEmailFor(c, c === config.idp),
    scope: (c.scopes ?? ['openid', 'profile', 'email']).join(' '),
    // A pinned Google domain is also sent as `hd`, so the account picker
    // offers the right account first. Configured authParams.hd must agree.
    authParams: { ...(c.hostedDomain ? { hd: c.hostedDomain } : {}), ...(c.authParams ?? {}) } as Record<string, string>,
  });
  const resolveIdp = (raw: string | null): ResolvedIdp | null => {
    if (!raw || raw === 'primary') {
      if (!config.idp.issuer) return null;
      return {
        kind: 'oidc', id: 'primary', issuer: config.idp.issuer, clientId: config.idp.clientId,
        displayName: config.idp.displayName, groupsClaim: config.idp.groupsClaim,
        claimMap: config.idp.claimMap,
        ...(secrets.idpClientSecret ? { clientSecret: secrets.idpClientSecret } : {}),
        subPrefix: '',
        ...idpExtras(config.idp),
      };
    }
    const extra = config.idp.additional.find((a) => a.id === raw);
    if (!extra) return null;
    const secret = extra.clientSecretRef ? process.env[extra.clientSecretRef] : undefined;
    return {
      kind: extra.kind ?? 'oidc', id: extra.id, issuer: extra.issuer, clientId: extra.clientId,
      displayName: extra.displayName, groupsClaim: extra.groupsClaim, claimMap: extra.claimMap,
      ...(secret ? { clientSecret: secret } : {}),
      // A password subject names the credential, not the entry, so renaming
      // the entry's id never strands the accounts made through it.
      subPrefix: extra.kind === 'password' ? 'password:' : `${extra.id}:`,
      ...idpExtras(extra),
    };
  };
  /** How long one sign-in's groups and standing carry over to the person's
   *  other sign-ins (iam/identities.ts `LINKED_STANDING_DAYS`). */
  const linkedStandingMs = (config.idp.linkedStandingDays ?? LINKED_STANDING_DAYS) * 86_400_000;
  /**
   * The invitation a sign-in's other verified addresses carry (GitHub's
   * secondary ones, plans/74 invite spec M5), for when its own address has
   * none that still admits. Only a pending one, or one this same account
   * already accepted, and never one whose address belongs to a disabled
   * account: a second address must not walk a turned-off person back in.
   */
  const invitationForOtherAddress = async (
    addresses: readonly string[], email: string, accountIds: Array<string | undefined>,
  ): Promise<InvitationRecord | null> => {
    const own = email.trim().toLowerCase();
    for (const address of addresses) {
      if (address === own) continue;
      const inv = await store.findActiveInvitation(address);
      if (!inv || (inv.acceptedAt && !accountIds.includes(inv.acceptedUserId))) continue;
      if ((await store.findUsersByEmail(address)).some((u) => !!u.disabledAt)) continue;
      return inv;
    }
    return null;
  };
  /**
   * What partner programmes add to admission (plans/82 M1 part 2b): the
   * domains people can join through now, and whether this address holds a
   * live membership made through one. A membership added from a list is not
   * counted: that person's invitation decides, so revoking it still works.
   */
  const partnerAdmission = async (email: string, scopes: HoldScope[], userId?: string): Promise<AdmissionPartner & { heldDomain: boolean }> => {
    const now = Date.now();
    const address = email.trim().toLowerCase();
    const [domains, memberships] = await Promise.all([store.listPartnerDomains(), address ? store.listMemberships() : Promise.resolve([])]);
    const domain = domainOfEmail(address);
    const available = admittingDomains(domains.map(d => ({
      ...d, rules: d.rules.filter(r => !heldBy(scopes, placementGroups(r), userId)),
    })), now);
    return {
      heldDomain: !!domain && !available.includes(domain) && admittingDomains(domains, now).includes(domain),
      domains: available,
      member: memberships.some((m) => m.via === 'domain' && !heldBy(scopes, placementGroups(m), userId) && m.email === address && !m.endedAt && !(m.endsAt && Date.parse(m.endsAt) <= now)),
    };
  };
  const admissionInputs = async (sub: string, email: string, linkedUser?: UserRecord | null, invitationEmails: readonly string[] = []) => {
    const existing = await store.getUserBySub(sub);
    const sameEmail = email.trim() ? await store.findUsersByEmail(email) : [];
    // A sign-in linked to a disabled person is refused like that person's own.
    const disabled = !!existing?.disabledAt || !!linkedUser?.disabledAt || sameEmail.some((u) => !!u.disabledAt);
    const own = config.idp.admission?.invitations === false || !email.trim()
      ? null
      : await store.findActiveInvitation(email);
    // The sign-in's own address first; another verified address only when
    // that one has no invitation that admits (none, or one past its end).
    const ownAdmits = !!own && (!!own.acceptedAt || !own.expiresAt || Date.parse(own.expiresAt) > Date.now());
    const invitation = ownAdmits || config.idp.admission?.invitations === false || !invitationEmails.length
      ? own
      : (await invitationForOtherAddress(invitationEmails, email, [existing?.id, linkedUser?.id])) ?? own;
    // An accepted invitation carries its own account's standing: a disabled
    // person does not come back as a second account through another address. An
    // account that exists keeps its own, so a duplicate can be disabled.
    const holder = invitation?.acceptedUserId && !existing && !linkedUser ? await store.getUser(invitation.acceptedUserId) : null;
    const scopes = await store.activeHolds();
    const userId = linkedUser?.id ?? existing?.id;
    const invitationView = invitation && !invitationHeld(scopes, invitation.groups, userId)
      ? { email: invitation.email, expiresAt: invitation.acceptedAt ? null : invitation.expiresAt ?? null, revokedAt: invitation.revokedAt ?? null }
      : null;
    return { disabled: disabled || !!holder?.disabledAt, invitation, invitationView, partner: await partnerAdmission(email, scopes, userId) };
  };
  const admitSignIn = async (
    identity: AdmissionIdentity & { sub: string }, idp: AdmissionIdp, resolution?: SignInResolution,
  ): Promise<SignInAdmission> => {
    const linkedUser = resolution && resolution.via !== 'new' ? resolution.user : null;
    const { disabled, invitation, invitationView, partner } = await admissionInputs(identity.sub, identity.email, linkedUser, identity.invitationEmails);
    // A partner domain or membership admits a new account or a partner, never
    // an existing staff account on its own: that account is admitted as it
    // was before (its own rules, or its linked standing below) or not at all,
    // so a domain rule can neither narrow staff nor let in someone whose
    // invitation was revoked.
    const held = resolution && resolution.via !== 'new' ? resolution.user : await store.getUserBySub(identity.sub);
    if (held && !await effectivePartner(store, held)) return { ok: false, reason: 'not-invited', invitation: null };
    const partnerFor = held && !isProgrammeScoped(held.groups, held.role) ? undefined : partner;
    const decision = decideAdmission({ ...identity, disabled }, idp, config.idp.admission, invitationView, Date.now(), partnerFor);
    // A sign-in already linked to a member (a link row, or a verified-email
    // match) is admitted on that member's standing when only the lists refuse
    // it: a personal GitHub address need not be listed for a person the
    // instance already admits. The per-IdP pins and the disabled state are
    // never bypassed, and the member's own email must still pass the lists.
    // That standing is only as fresh as the account's own sign-in, which
    // passes the work IdP's pins and the lists by itself: once it has not
    // been seen for the window (the work IdP deleted the person, say), a
    // linked sign-in no longer carries them in.
    if (!decision.ok && (decision.reason === 'not-invited' || decision.reason === 'email-unverified')
      && linkedUser && resolution && resolution.via !== 'legacy' && linkedUser.sub !== identity.sub
      && accountSignInSeen(linkedUser, await store.listIdentities(linkedUser.id), Date.now(), linkedStandingMs)
      && await stillAdmitted(linkedUser)) {
      return { ok: true, via: 'linked', emailVerified: emailIsVerified(identity, idp), invitation };
    }
    // Open admission must not turn a blocked placement into an unscoped account.
    const partnerHeld = resolution?.via === 'new' && decision.ok && decision.emailVerified
      && (partner.heldDomain || (invitation && !invitationView && !invitation.acceptedAt
        && !partner.domains.includes(domainOfEmail(identity.email) ?? '')))
      && !(invitationView && invitation?.groups.some(isProgrammeGroup));
    return { ...decision, invitation, partnerHeld: !!partnerHeld };
  };
  /**
   * Whether a stored member would still be admitted, for a session minted
   * without the IdP (the device-code flow). The email was verified at the
   * original sign-in and the per-IdP pins were checked then, so only the
   * lists, the invitation and the disabled state are asked again. A dev
   * sign-in never passed admission, so its rows are not judged by it.
   * When the lists refuse, an invitation this account accepted still admits
   * it until revoked: that covers a person who got in through an invitation
   * sent to another of their addresses (invite spec M5).
   */
  const stillAdmitted = async (user: UserRecord): Promise<boolean> => {
    if (user.sub.startsWith('dev:')) return !user.disabledAt;
    const { disabled, invitationView, partner } = await admissionInputs(user.sub, user.email);
    // Partner admission counts for partners only, as at sign-in.
    if (decideAdmission({ email: user.email, emailVerified: true, disabled }, { emailVerification: 'trusted' },
      config.idp.admission, invitationView, Date.now(), isProgrammeScoped(user.groups, user.role) ? partner : undefined).ok) return true;
    if (disabled || !config.idp.admission || config.idp.admission.invitations === false) return false;
    const accepted = await store.findInvitationAcceptedBy(user.id);
    return !!accepted && !invitationHeld(await store.activeHolds(), accepted.groups, user.id);
  };
  /**
   * Accept a pending invitation for an account that holds its address, once
   * (plans/74 W-ID-2; invite spec 2.9). Three ways get here: a sign-in that
   * proves the address (`acceptInvitationAtSignIn`), Join on the invite page
   * for a signed-in holder, and a linked sign-in that proves it
   * (`finishLink`); `meta.via` says which. The caller has made sure the
   * account holds the address. The invitation's groups join the person's
   * local groups (any not yet in the local registry are created), its
   * projects are shared, and then the notices go out: a welcome to the
   * invitee, "accepted" to each person who invited them, and one notice
   * per project that could not be applied. The invitee's open join request,
   * and every switch request on this invitation, are moot now and close.
   * Returns the user as it stands.
   */
  const acceptInvitationFor = async (
    user: UserRecord, pending: InvitationRecord,
    meta: { via: 'sign-in' | 'join' | 'link'; provider?: 'oidc' | 'github' | 'password' | 'proxy'; idp?: string },
  ): Promise<UserRecord> => {
    if (pending.acceptedAt || pending.revokedAt) return user;
    if (invitationHeld(await store.activeHolds(), pending.groups, user.id)) {
      if (Date.parse(user.createdAt) >= Date.parse(pending.createdAt) && !user.localGroups.includes(PARTNER_GROUP)) {
        return await store.setLocalGroups(user.id, [...user.localGroups, PARTNER_GROUP]) ?? user;
      }
      return user;
    }
    const at = new Date().toISOString();
    const accepted = await store.acceptInvitation(pending.id, user.id, at);
    if (!accepted) return user; // expired, revoked or accepted by a racing sign-in
    // Groups go to an account the invitation preceded. The route gives groups
    // straight to an account that holds the address (`accountsHoldingEmail`)
    // and writes an invitation for one that merely claims it, which keeps
    // its groups here: the invitation was not written for that account. An
    // older account takes groups only by signing in with a NEW address,
    // through a sign-in linked to it (plans/74, "One person, many sign-ins"):
    // the invitation was written for whoever holds that mailbox, and that
    // person is this account, so its groups apply. The inviter's own account
    // never takes groups from its own invitation. An invite link writes its
    // invitation only for someone with no account, moments before the account
    // is made, so two clocks a little apart must not decide.
    const regroupable = accepted.invitedBy !== `user:${user.id}`
      && (accepted.createdVia === 'link' || Date.parse(user.createdAt) >= Date.parse(accepted.createdAt) || accepted.email !== user.email.trim().toLowerCase());
    const applied = regroupable ? accepted.groups : [];
    const registry = new Set((await store.listLocalGroups()).map((g) => g.name));
    const createdGroups = applied.filter((g) => !registry.has(g));
    for (const name of createdGroups) await store.putLocalGroup({ name, createdAt: at });
    const joined = applied.filter((g) => !user.localGroups.includes(g));
    const next = joined.length ? (await store.setLocalGroups(user.id, [...user.localGroups, ...joined])) ?? user : user;
    await audit(`user:${user.id}`, 'invite.accept', `invitation:${accepted.id}`, {
      via: meta.via, ...(meta.provider ? { provider: meta.provider } : {}), ...(meta.idp ? { idp: meta.idp } : {}), email: accepted.email,
      groups: accepted.groups, ...(createdGroups.length ? { createdGroups } : {}),
      ...(!regroupable && accepted.groups.length ? { groupsNotApplied: 'existing-account' } : {}),
      ...(accepted.projects?.length ? { projects: accepted.projects } : {}),
    });
    // Projects (plans/74) apply to any account, new or not, and a role is
    // only ever raised. Each entry is applied on the standing of the person
    // who put it there, asked again now rather than trusted from when they
    // wrote it: they must still be an enabled account that manages the
    // project and may still invite people, and the role must still be one
    // the policy gives. Otherwise a pending invitation would keep a removed
    // or offboarded manager's access alive until it expired. A project
    // archived or gone since is skipped too; every skip is audited.
    const shared: Array<{ project: ProjectRecord; role: ProjectMemberRole; inviterId: string }> = [];
    const skippedProjects: ProjectRecord[] = [];
    if (accepted.projects?.length) {
      const grants = await store.listGrants();
      const policy = resolveInvitePolicy(config.policy.invites);
      const inviters = new Map<string, UserRecord | null>();
      const skipped: Array<{ projectId: string; reason: string }> = [];
      for (const entry of accepted.projects) {
        const by = entry.invitedBy ?? accepted.invitedBy;
        const inviterId = by.startsWith('user:') ? by.slice(5) : null;
        if (inviterId && !inviters.has(inviterId)) inviters.set(inviterId, await effectivePartner(store, await store.getUser(inviterId)));
        const inviter = inviterId ? inviters.get(inviterId) ?? null : null;
        const project = await store.getProject(entry.projectId);
        const reason = !project || project.archivedAt ? 'project-unavailable'
          : !inviter || inviter.disabledAt ? 'inviter-unavailable'
            : !policy.projectRoles.includes(entry.role) ? 'role-not-allowed'
              : !mayInviteNewPeople(inviter, grants, policy) ? 'inviter-may-not-invite'
                : !accessAtLeast(await wiring.projectAccessOf(inviter, project, grants), 'manager') ? 'inviter-not-manager'
                  : null;
        if (reason || !project || !inviter) {
          skipped.push({ projectId: entry.projectId, reason: reason ?? 'inviter-unavailable' });
          if (project) skippedProjects.push(project);
          continue;
        }
        const actor = { principal: `user:${inviter.id}`, name: displayName(inviter), userId: inviter.id };
        // The welcome notice names the project, so the share sends no message
        // of its own (invite spec 2.9).
        await wiring.shareProjectWith(project, next, entry.role, actor, 'invitation', { message: false });
        shared.push({ project, role: entry.role, inviterId: inviter.id });
      }
      if (skipped.length) {
        await audit(`user:${user.id}`, 'invite.project.skip', `invitation:${accepted.id}`, { email: accepted.email, skipped });
      }
    }
    await tellAccepted(next, accepted, shared, skippedProjects);
    const by = `user:${user.id}`;
    await closeRequestsForEmail(accessDeps, { email: accepted.email, invitationId: accepted.id }, by);
    if (next.email.trim().toLowerCase() !== accepted.email) await closeRequestsForEmail(accessDeps, { email: next.email }, by);
    return next;
  };
  /** The notices an acceptance sends (invite spec 2.10): the welcome to the
   *  invitee, naming the first project shared; "accepted" to each distinct
   *  person who invited them (accounts only, never the invitee, at most 5),
   *  with the project they added or, for a console invitation, the console;
   *  and a notice for each project that could not be applied. */
  const ACCEPTED_NOTICES_MAX = 5;
  const tellAccepted = async (
    invitee: UserRecord, inv: InvitationRecord,
    shared: Array<{ project: ProjectRecord; role: ProjectMemberRole; inviterId: string }>, skipped: ProjectRecord[],
  ): Promise<void> => {
    const ctx = noticeContext(config, Date.now());
    const accountOf = async (principal: string): Promise<UserRecord | null> =>
      principal.startsWith('user:') ? store.getUser(principal.slice(5)) : null;
    const first = shared[0];
    const welcomer = first ? await store.getUser(first.inviterId) : await accountOf(inv.invitedBy);
    await people.tell({
      message: welcomeNotice({
        invitationId: inv.id, inviteeId: invitee.id, inviter: welcomer,
        ...(first ? { project: { id: first.project.id, name: first.project.name, role: first.role } } : {}),
      }, ctx),
      kind: 'accepted',
    });
    const principals = [inv.invitedBy, ...(inv.projects ?? []).map((e) => e.invitedBy ?? inv.invitedBy)];
    // A link brings many people in, so its maker is not told about each one:
    // the console counts them.
    const inviterIds = inv.createdVia === 'link' ? [] : [...new Set(principals.filter((p) => p.startsWith('user:')).map((p) => p.slice(5)))]
      .filter((id) => id !== invitee.id).slice(0, ACCEPTED_NOTICES_MAX);
    for (const inviterId of inviterIds) {
      const inviter = await store.getUser(inviterId);
      if (!inviter || inviter.disabledAt) continue;
      const theirs = shared.find((s) => s.inviterId === inviterId);
      await people.tell({
        message: acceptedNotice({
          invitationId: inv.id, inviterId, invitee,
          ...(theirs ? { project: { id: theirs.project.id, name: theirs.project.name } } : { console: inv.createdVia !== 'project' }),
        }, ctx),
        kind: 'accepted',
      });
    }
    for (const project of skipped) {
      await people.tell({ message: skippedNotice({ invitationId: inv.id, inviteeId: invitee.id, project }, ctx), kind: 'accepted' });
    }
  };
  /**
   * After the user row exists: a pending invitation for this verified email
   * (or another verified address of the sign-in) is accepted. This also runs
   * on an open instance (no admission block), where the invitation did not
   * decide entry but still carries its groups and projects.
   */
  const acceptInvitationAtSignIn = async (
    user: UserRecord, admitted: SignInAdmission, meta: { provider: 'oidc' | 'github' | 'password' | 'proxy'; idp?: string },
  ): Promise<UserRecord> => {
    const pending = admitted.invitation;
    if (!admitted.ok || !admitted.emailVerified || !pending || pending.acceptedAt || pending.revokedAt) return user;
    return acceptInvitationFor(user, pending, { ...meta, via: 'sign-in' });
  };
  /** How long the ask forms on a refusal page stay good (`lw/ask`). */
  const ASK_TTL_SEC = 1800;
  const mintAsk = (payload: AskTokenPayload): string => mintToken('lw/ask', payload, secrets.session, ASK_TTL_SEC);
  /** An `lw/ask` token's payload, or null for one that is forged, expired or malformed. */
  const readAsk = (token: string): AskTokenPayload | null => {
    const p = token ? verifyToken<AskTokenPayload>('lw/ask', token, sessionVerify) : null;
    return p && typeof p.e === 'string' && typeof p.idp === 'string' && typeof p.sub === 'string' ? p : null;
  };
  /** The "Ask to join" part of a refusal for someone not invited (invite
   *  spec 3.6), and the form cookie it needs. */
  const joinAskFor = async (req: IncomingMessage, identity: AskIdentity): Promise<{ join: JoinAsk; cookie?: string }> => {
    if (!config.policy.requests.join) return { join: { state: 'off' } };
    const now = Date.now();
    const state = await requestStateFor(accessDeps, { kind: 'join', email: identity.email });
    if (!state.open && state.lastDeclined) {
      const on = Date.parse(state.lastDeclined.answeredAt ?? state.lastDeclined.createdAt);
      return { join: { state: 'declined', on: utcDay(new Date(on).toISOString(), now), againAfter: utcDay(new Date(on + DECLINE_SHOWN_DAYS * 86_400_000).toISOString(), now) } };
    }
    const { nonce, cookie } = wiring.formToken(req);
    const ask = mintAsk({ e: identity.email, idp: identity.idp, sub: identity.sub, ...(identity.name ? { n: identity.name } : {}) });
    return {
      join: state.open ? { state: 'open', ask, csrf: nonce, askedAgo: relativeTime(state.open.createdAt, now) } : { state: 'form', ask, csrf: nonce },
      cookie,
    };
  };
  /**
   * The phone-friendly 403 page, plus the `auth.denied` audit row. The
   * account is named on the page (the person needs to see which one they
   * used) and in the audit row (an admin needs it to send an invitation).
   * `json` answers an API caller (the password route) with the error
   * instead. A person who is simply not invited may ask to join from the
   * page; one who came through an open invite link reads why the link did
   * not let them in (`join`); one who came from an invite link with another account gets the
   * wrong-account page instead, where they may ask to use this account.
   * Either way no user row is written.
   */
  const refuseSignIn = async (
    req: IncomingMessage, res: ServerResponse, who: AskIdentity, reason: Extract<AdmissionDecision, { ok: false }>['reason'],
    meta: { provider: 'oidc' | 'github' | 'password' | 'proxy'; idp?: string; switchHref: string; json?: boolean; invite?: InviteCarried; join?: JoinRefused },
  ): Promise<void> => {
    const email = who.email.trim().toLowerCase();
    await audit('anonymous', 'auth.denied', 'session', {
      provider: meta.provider, ...(meta.idp ? { idp: meta.idp } : {}), reason, email,
      ...(meta.invite ? { invitationId: meta.invite.invitation.id } : {}),
      ...(meta.join ? { inviteLinkId: meta.join.linkId, inviteLink: meta.join.reason } : {}),
    });
    if (meta.json) return sendError(res, 403, 'NOT_ADMITTED', 'this account may not sign in here', { reason });
    const clearState = meta.provider !== 'proxy' ? [`${STATE_COOKIE}=; Path=/api/auth; HttpOnly; Max-Age=0`] : [];
    const provider = meta.idp ? wiring.idpLabel(meta.idp) : meta.provider === 'proxy' ? wiring.idpLabel('proxy') : null;
    if (meta.invite && reason === 'not-invited') {
      await audit('anonymous', 'invite.wrong-account', `invitation:${meta.invite.invitation.id}`, {
        email, provider: meta.provider, ...(meta.idp ? { idp: meta.idp } : {}), admitted: false,
      });
      return wiring.invitePages.sendWrongAccount(req, res, {
        ref: meta.invite.ref, invitation: meta.invite.invitation, identity: { ...who, email },
        provider: provider ?? 'another sign-in', github: meta.provider === 'github', extraCookies: clearState,
      });
    }
    // Only a sign-in whose address was proven gets here as not-invited
    // (iam/admission.ts refuses an unverified one first), so the ask
    // carries an address someone controls.
    // Someone who has an account already needs their other sign-in, not a request.
    const ask = reason === 'not-invited' && config.idp.admission && meta.join?.reason !== 'has-account' ? await joinAskFor(req, { ...who, email }) : null;
    res.writeHead(403, {
      ...wiring.passwordPageHeaders, 'cache-control': 'private, no-store',
      ...(clearState.length || ask?.cookie ? { 'set-cookie': [...clearState, ...(ask?.cookie ? [ask.cookie] : [])] } : {}),
    });
    res.end(admissionRefusedHtml(config.instance.name, {
      email: who.email, reason, switchHref: meta.switchHref, provider, github: meta.provider === 'github',
      ...(ask ? { join: ask.join } : {}), ...(meta.join ? { words: { heading: meta.join.heading, why: meta.join.why } } : {}),
    }));
  };
  /** What /api/auth/config and the manifest advertise - one entry per house.
   *  Config validation lets an additional entry stand without the primary
   *  issuer only when it is the password one. */
  const idpProviders = (): Array<{ id: string; name: string; kind: 'oidc' | 'github' | 'password'; loginPath: string }> => [
    ...(config.idp.issuer ? [{ id: 'primary', name: config.idp.displayName || 'SSO', kind: 'oidc' as const, loginPath: '/api/auth/login?idp=primary' }] : []),
    ...config.idp.additional.map((a) => ({ id: a.id, name: a.displayName, kind: a.kind ?? 'oidc', loginPath: `/api/auth/login?idp=${a.id}` })),
  ];
  return { idpProviders, resolveIdp, linkedStandingMs, refuseSignIn, acceptInvitationFor, admitSignIn, acceptInvitationAtSignIn, admissionInputs, mintAsk, readAsk, stillAdmitted };
}
