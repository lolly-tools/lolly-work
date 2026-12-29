/** One person with several sign-ins: linking and unlinking their own. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { InvitePages, InviteRef } from '../../access/invite-routes.ts';
import type { JoinLinks, JoinRefused } from '../../access/join-links.ts';
import type { AskIdentity } from '../../access/types.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { type InstanceConfig, type Secrets, sessionKeys } from '../../config/instance.ts';
import { signInErrorHtml } from '../../iam/activate-page.ts';
import {
  type AdmissionDecision, type AdmissionIdentity, type AdmissionIdp, bootstrapOwnerGroup, decideAdmission,
  emailIsVerified,
} from '../../iam/admission.ts';
import { GitHubSignInError, exchangeGitHubCode, fetchGitHubIdentity } from '../../iam/github.ts';
import { type SignInResolution, idpPin, resolveSignIn, signInUpsert, standingGroups } from '../../iam/identities.ts';
import { displayName } from '../../iam/member.ts';
import { type MappedIdentity, discover, exchangeCode, fetchJwks, kidOf, mapClaims, verifyIdToken } from '../../iam/oidc.ts';
import { resolveProxyIdentity } from '../../iam/proxy-auth.ts';
import { type SessionUser, mintSessionCookie } from '../../iam/sessions.ts';
import { verifyToken } from '../../iam/tokens.ts';
import { joinThroughDomain } from '../../programmes/domain-routes.ts';
import { effectivePartner } from '../../programmes/hold.ts';
import { roleFromGroups } from '../../rbac/evaluate.ts';
import { identitySettingsHash } from '../../setup/configuration.ts';
import type { InvitationRecord, Store, UserRecord } from '../../store/types.ts';
import { createRouter, sendError } from '../router.ts';
import type { InviteCarried, ResolvedIdp, SignInAdmission } from './admission.ts';
import { STATE_COOKIE } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface LinkedSignInRoutesWiring {
  readonly config: InstanceConfig;
  readonly resolveIdp: (raw: string | null) => ResolvedIdp | null;
  readonly store: Store;
  readonly linkedStandingMs: number;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly signInFailed: (req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string, opts: { retryHref: string; html?: boolean; heading?: string; retryLabel?: string; }) => void;
  readonly refuseSignIn: (req: IncomingMessage, res: ServerResponse, who: AskIdentity, reason: Extract<AdmissionDecision, { ok: false; }>['reason'], meta: { provider: 'oidc' | 'github' | 'password' | 'proxy'; idp?: string; switchHref: string; json?: boolean; invite?: InviteCarried; }) => Promise<void>;
  readonly acceptInvitationFor: (user: UserRecord, pending: InvitationRecord, meta: { via: 'sign-in' | 'join' | 'link'; provider?: 'oidc' | 'github' | 'password' | 'proxy'; idp?: string; }) => Promise<UserRecord>;
  readonly admitSignIn: (identity: AdmissionIdentity & { sub: string; }, idp: AdmissionIdp, resolution?: SignInResolution) => Promise<SignInAdmission>;
  readonly acceptInvitationAtSignIn: (user: UserRecord, admitted: SignInAdmission, meta: { provider: 'oidc' | 'github' | 'password' | 'proxy'; idp?: string; }) => Promise<UserRecord>;
  readonly secrets: Secrets;
  readonly secure: boolean;
  readonly sessionTtlSec: number;
  readonly router: ReturnType<typeof createRouter>;
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly returnToSafe: (raw: string | null) => string;
  readonly invitePages: InvitePages;
  readonly joinLinks: Pick<JoinLinks, 'claim' | 'accessEnded'>;
}

export function registerLinkedSignInRoutes(wiring: LinkedSignInRoutesWiring) {
  const { config, resolveIdp, store, linkedStandingMs, audit, memberOf, signInFailed, refuseSignIn, acceptInvitationFor, admitSignIn, acceptInvitationAtSignIn, secrets, secure, sessionTtlSec, router, sessionVerify, fetchImpl, returnToSafe } = wiring;

  // ── linked sign-ins (plans/74, "One person, many sign-ins") ───────────────
  /** An IdP's display name for a stored identity's `idp` id. */
  const idpLabel = (idp: string): string => {
    if (idp === 'primary') return config.idp.displayName || 'SSO';
    if (idp === 'proxy') return config.proxyAuth.displayName || 'Single sign-on';
    if (idp === 'dev') return 'Developer sign-in';
    return config.idp.additional.find((a) => a.id === idp)?.displayName ?? idp;
  };
  /** Whether the verified identity vouches for its email address. */
  const linkableEmail = (identity: AdmissionIdentity, idp: ResolvedIdp): boolean =>
    emailIsVerified(identity, idp.constraints);
  /** The directory pin of a stored identity's IdP (iam/identities.ts
   *  `idpPin`); undefined when that IdP is no longer configured. */
  const pinOfIdp = (idpId: string): string | null | undefined => {
    const r = resolveIdp(idpId);
    return r ? idpPin(r.constraints) : undefined;
  };
  /** The audit `provider` for a sign-in through this IdP: GitHub is OAuth 2.0, not OIDC. */
  const providerOf = (idp: ResolvedIdp): 'oidc' | 'github' | 'password' => idp.kind;
  /**
   * The writes an admitted sign-in makes: the user row (iam/identities.ts
   * `signInUpsert`), its identity row, and the audit rows for a link made by
   * email or held back as ambiguous. Returns the user the session is minted
   * for, under the row's own `users.sub` whichever sign-in was used.
   */
  const recordSignIn = async (args: {
    resolution: SignInResolution; sub: string; idp: string; email: string; emailVerified: boolean;
    /** `profile.groups` is what this sign-in asserts: the IdP's groups plus
     *  any bootstrap owner group it earned. */
    profile: import('../../store/types.ts').UserUpsert; provider: string;
  }): Promise<UserRecord> => {
    const { resolution, sub } = args;
    const now = Date.now();
    const at = new Date(now).toISOString();
    // Each sign-in speaks for its own groups; the account carries what its
    // sign-ins seen within the window asserted (iam/identities.ts).
    const asserted = [...new Set(args.profile.groups.filter(Boolean))];
    const prior = resolution.via === 'new' ? [] : await store.listIdentities(resolution.user.id);
    const groups = standingGroups(asserted, prior, sub, now, linkedStandingMs);
    const user = await store.upsertUserBySub(signInUpsert(resolution, sub, args.profile, groups));
    const email = args.email.trim().toLowerCase();
    const linked = await store.linkIdentity({
      identitySub: sub, userId: user.id, idp: args.idp, ...(email ? { email } : {}),
      emailVerified: args.emailVerified, groups: asserted, linkedAt: at, lastLoginAt: at,
    });
    if (resolution.via === 'email' && linked?.created) {
      await audit(`user:${user.id}`, 'identity.link', `user:${user.id}`, { via: 'email', provider: args.provider, idp: args.idp, email });
    } else if (resolution.via === 'new' && resolution.pinned) {
      // The one account holding this address was proven only through IdPs
      // pinned to a directory this sign-in's IdP does not share: it gets an
      // account of its own, and the person can link by hand from the other.
      await audit(`user:${user.id}`, 'identity.link-held', `user:${user.id}`, {
        provider: args.provider, idp: args.idp, email, reason: 'pinned',
      });
    } else if (resolution.via === 'new' && resolution.candidates > 1) {
      // Two accounts already prove this address: guessing would hand one
      // person's work to the other, so this sign-in gets its own account and
      // an owner can merge by hand.
      await audit(`user:${user.id}`, 'identity.link-ambiguous', `user:${user.id}`, {
        provider: args.provider, idp: args.idp, email, candidates: resolution.candidates,
      });
    }
    return user;
  };
  /**
   * The end of a self-service link (GET /api/auth/link): the verified identity
   * joins the CURRENT user, with no email match needed, because the person
   * proved both sides in one browser. The session that started the link must
   * still be the one finishing it. The IdP's own pins (hosted domain, tenant)
   * still apply, since a sign-in through it would be refused anyway; the
   * admission lists do not, because the member is already admitted.
   */
  const finishLink = async (
    req: IncomingMessage, res: ServerResponse, box: { returnTo: string; linkTo?: string },
    idp: ResolvedIdp, identity: MappedIdentity,
  ): Promise<void> => {
    const clearState = `${STATE_COOKIE}=; Path=/api/auth; HttpOnly; Max-Age=0`;
    const again = `/api/auth/link?idp=${encodeURIComponent(idp.id)}&returnTo=${encodeURIComponent(box.returnTo)}`;
    const me = await memberOf(req);
    if (!me || me.id !== box.linkTo) {
      return signInFailed(req, res, 401, 'LINK_SESSION', 'You were signed out while adding this sign-in. Sign in again, then add it from your profile.',
        { retryHref: `/api/auth/login?returnTo=${encodeURIComponent(box.returnTo)}`, html: true, heading: 'Sign-in not added', retryLabel: 'Sign in' });
    }
    const pins = decideAdmission({ ...identity, disabled: false }, idp.constraints, undefined, null);
    if (!pins.ok) {
      return refuseSignIn(req, res, { email: identity.email, idp: idp.id, sub: identity.sub }, pins.reason,
        { provider: providerOf(idp), idp: idp.id, switchHref: `${again}&prompt=select_account` });
    }
    const owner = (await store.getUserByIdentity(identity.sub)) ?? (await store.getUserBySub(identity.sub));
    const at = new Date().toISOString();
    const email = identity.email.trim().toLowerCase();
    // A link proves control of the account, not standing in its directory:
    // the groups its IdP asserts count from its first real sign-in, which
    // runs admission. Until then the row asserts none.
    const linked = owner && owner.id !== me.id ? null : await store.linkIdentity({
      identitySub: identity.sub, userId: me.id, idp: idp.id, ...(email ? { email } : {}),
      emailVerified: linkableEmail(identity, idp), linkedAt: at, lastLoginAt: at,
    });
    if (!linked) {
      await audit(`user:${me.id}`, 'identity.link-refused', `user:${me.id}`, { idp: idp.id, reason: 'other-user' });
      return signInFailed(req, res, 409, 'IDENTITY_IN_USE',
        `That ${idpLabel(idp.id)} account already signs in as someone else here. Sign out of it at ${idpLabel(idp.id)} and try again with another account, or ask an owner to remove it from the other person.`,
        { retryHref: box.returnTo, html: true, heading: 'This sign-in belongs to someone else', retryLabel: 'Back' });
    }
    if (linked.created) {
      await audit(`user:${me.id}`, 'identity.link', `user:${me.id}`, { via: 'self', idp: idp.id, ...(email ? { email } : {}) });
      // The sign-in just added proves its address: a pending invitation for
      // it is accepted now (plans/75 A11), unless this account wrote it.
      const inv = linkableEmail(identity, idp) && email ? await store.findActiveInvitation(email) : null;
      if (inv && !inv.acceptedAt && !(inv.expiresAt && Date.parse(inv.expiresAt) <= Date.now()) && inv.invitedBy !== `user:${me.id}`) {
        await acceptInvitationFor(me, inv, { via: 'link', provider: providerOf(idp), idp: idp.id });
      }
    }
    res.writeHead(302, { location: box.returnTo, 'set-cookie': clearState });
    res.end();
  };

  /**
   * The end of every interactive sign-in once the person is proven: the
   * OIDC and GitHub callback and the email and password routes all finish
   * here, so a check added here reaches every way in. In order: which user
   * the identity belongs to (iam/identities.ts, read before admission so a
   * sign-in linked to a disabled person is refused), admission BEFORE any
   * write (a refused person gets no user row), the bootstrap owner group,
   * the user and identity rows, the invitation, the audit rows, and a newly
   * minted session for the account. On a refusal the refusal is sent and
   * the answer is null; otherwise the caller sends `cookie` with its own
   * response (a redirect, or JSON for an API caller).
   *
   * A password sign-in may join the one account that already proves its
   * address, like any sign-in, but its own identity row is stored as
   * unverified: the address is one an admin typed, not one a mailbox
   * proved, so a later sign-in through another provider never joins an
   * account by it. `ownerAllowed: false` (a password not set from an owner's
   * link) refuses the session when the account it reaches is an owner's.
   * `invite`: the sign-in started from an invite page with an account that
   * is not the invited one, so a refusal is the wrong-account page.
   * `join`: the sign-in started from an open invite link, so a new person
   * takes a place on the link here, once their address is proved, and
   * admission is asked again. An account that exists already takes none.
   *
   * A password asserts no name, so a password sign-in keeps the name the
   * account has, unless the identity brings one: the name typed on the
   * set-password page, which then replaces the whole name. That reaches the
   * account the password belongs to; an account that signs in another way
   * keeps the name that sign-in gives it.
   */
  const completeSignIn = async (
    req: IncomingMessage, res: ServerResponse, idp: ResolvedIdp, identity: MappedIdentity,
    opts: { switchHref: string; json?: boolean; ownerAllowed?: boolean; invite?: InviteCarried; join?: string },
  ): Promise<{ user: UserRecord; cookie: string } | null> => {
    const provider = providerOf(idp);
    const verifiedForLinking = linkableEmail(identity, idp);
    const resolution = await resolveSignIn(store, {
      sub: identity.sub, email: identity.email, emailVerified: verifiedForLinking, linkByEmail: idp.linkByEmail,
      pin: idpPin(idp.constraints), pinOf: pinOfIdp, linkableOf: id => resolveIdp(id)?.linkByEmail ?? false,
    });
    let admitted = await admitSignIn(identity, idp.constraints, resolution);
    let joinRefused: JoinRefused | null = null;
    if (opts.join && (admitted.ok ? !admitted.invitation && !admitted.partnerHeld : admitted.reason === 'not-invited')) {
      if (resolution.via !== 'new') joinRefused = admitted.ok ? null : await wiring.joinLinks.accessEnded(opts.join);
      else if (verifiedForLinking) {
        joinRefused = await wiring.joinLinks.claim(opts.join, identity);
        if (!joinRefused) admitted = await admitSignIn(identity, idp.constraints, resolution);
      }
    }
    if (!admitted.ok) {
      const name = [identity.firstname, identity.lastname].filter(Boolean).join(' ');
      await refuseSignIn(req, res, { email: identity.email, idp: idp.id, sub: identity.sub, ...(name ? { name } : {}) }, admitted.reason, {
        provider, idp: idp.id, switchHref: opts.switchHref, ...(opts.json ? { json: true } : {}), ...(opts.invite ? { invite: opts.invite } : {}),
        ...(joinRefused ? { join: joinRefused } : {}),
      });
      return null;
    }
    if (admitted.partnerHeld) {
      sendError(res, 403, 'PARTNER_HELD', 'This relationship is temporarily restricted.');
      return null;
    }
    // The other addresses matched an invitation; they are never stored.
    const { emailVerified: _verified, hd: _hd, tid: _tid, invitationEmails: _others, oidc: _oidc, ...profile } = identity;
    if (idp.kind === 'password' && resolution.via !== 'new') {
      const held = resolution.user;
      if (profile.firstname) profile.lastname = undefined;
      else {
        if (held.firstname) profile.firstname = held.firstname;
        if (held.lastname) profile.lastname = held.lastname;
      }
      if (!profile.title && held.title) profile.title = held.title;
    }
    const ownerGroup = resolution.via === 'new' && !(await store.findUsersByEmail(identity.email)).length ? bootstrapOwnerGroup(admitted, identity.email, config.idp.bootstrapOwners, config.idp.roleGroups.owner) : null;
    if (ownerGroup && !profile.groups.includes(ownerGroup)) profile.groups = [...profile.groups, ownerGroup];
    /** The refusal for a password that may not open an owner's account. */
    const refuseOwnerSession = async (): Promise<null> => {
      await audit('anonymous', 'auth.denied', 'session', {
        provider, idp: idp.id, reason: 'owner-link-required', email: identity.email.trim().toLowerCase(),
      });
      const message = 'This account is an owner of this workspace. An owner signs in with a password only when another owner issued the link that set it. Ask an owner for a new sign-in link.';
      if (opts.json) {
        sendError(res, 403, 'OWNER_LINK_REQUIRED', message);
      } else {
        res.writeHead(403, {
          'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; frame-ancestors 'none'",
        });
        res.end(signInErrorHtml(config.instance.name, { message, retryHref: '', heading: 'Ask an owner for a new sign-in link' }));
      }
      return null;
    };
    // Before any write when it is already plain (an owner's account, a
    // bootstrap owner); again below on the account as it then stands.
    if (opts.ownerAllowed === false && ((resolution.via !== 'new' && resolution.user.role === 'owner') || ownerGroup)) {
      return refuseOwnerSession();
    }
    const upserted = await recordSignIn({
      resolution, sub: identity.sub, idp: idp.id, email: identity.email,
      emailVerified: idp.kind === 'password' ? false : verifiedForLinking,
      profile: { ...profile, role: roleFromGroups(profile.groups, config.idp.roleGroups) },
      provider,
    });
    if (ownerGroup && !(await store.listLocalGroups()).some(g => g.name === ownerGroup)) await store.putLocalGroup({ name: ownerGroup, createdAt: new Date().toISOString() });
    const bootstrapped = ownerGroup ? (await store.setLocalGroups(upserted.id, [...new Set([...upserted.localGroups, ownerGroup])]))! : upserted;
    // The row exists now, so an invitation's groups can be joined to it, and
    // a partner domain's programme (plans/82 M1 part 2b).
    const user = await joinThroughDomain(store, audit, await acceptInvitationAtSignIn(bootstrapped, admitted, { provider, idp: idp.id }),
      { email: identity.email, verified: admitted.ok && admitted.emailVerified, via: admitted.ok ? admitted.via : '', newAccount: resolution.via === 'new' });
    // Whatever else made the account an owner meanwhile (an invitation's
    // groups) is caught here, before a session exists.
    if (opts.ownerAllowed === false && user.role === 'owner') return refuseOwnerSession();
    const standingRows = (await store.listIdentities(user.id)).filter(r => r.identitySub !== identity.sub
      && ((r.groups?.length ?? 0) > 0 || (admitted.via === 'linked' && r.identitySub === user.sub)));
    const standingEnds = standingRows.map(r => Date.parse(r.lastLoginAt ?? '') + linkedStandingMs).filter(t => Number.isFinite(t) && t > Date.now());
    const effective = await effectivePartner(store, user);
    if (!effective) { sendError(res, 403, 'PARTNER_HELD', 'This relationship is temporarily restricted.'); return null; }
    const sessionUser: SessionUser = {
      sub: user.sub, email: user.email, groups: effective.groups, role: user.role,
      name: displayName(user), epoch: user.sessionEpoch, authenticatedAt: Date.now(),
      ...(identity.oidc ? { oidc: identity.oidc } : {}),
      ...(standingEnds.length ? { standingUntil: Math.min(...standingEnds) } : {}),
    };
    if (ownerGroup) await audit(`user:${user.id}`, 'auth.bootstrap-owner', `user:${user.id}`, { provider, idp: idp.id, group: ownerGroup });
    await audit(`user:${user.id}`, 'auth.login', 'session', { provider, idp: idp.id, ...(admitted.via !== 'open' ? { admittedVia: admitted.via } : {}), setupFingerprint: identitySettingsHash(config) });
    return { user, cookie: mintSessionCookie(sessionUser, secrets.session, secure, sessionTtlSec) };
  };

  router.add('GET', '/api/auth/callback', async (req, res, ctx) => {
    if (!config.idp.issuer) return sendError(res, 404, 'NO_IDP', 'no OIDC issuer configured');
    const cookies = req.headers.cookie ?? '';
    const stateCookie = /(?:^|;\s*)lw_state=([^;]+)/.exec(cookies)?.[1];
    const box = stateCookie
      ? verifyToken<{ returnTo: string; verifier: string; nonce: string; state: string; idp?: string; linkTo?: string; invite?: InviteRef; join?: string }>('lw/state', stateCookie, sessionVerify)
      : null;
    if (!box || box.state !== ctx.url.searchParams.get('state')) {
      return signInFailed(req, res, 400, 'BAD_STATE', 'This sign-in expired or was started in another browser. Start again from here.', { retryHref: '/api/auth/login' });
    }
    // The SAME house that started the flow finishes it - the id rides the
    // signed state token, so a crafted callback cannot cross issuers. A token
    // from before multi-IdP carries no id and reads as primary.
    const idp = resolveIdp(box.idp ?? 'primary');
    if (!idp || idp.kind === 'password') return sendError(res, 400, 'BAD_STATE', 'the IdP that started this sign-in is no longer configured');
    const code = ctx.url.searchParams.get('code');
    // "Try again" restarts what was started: during a link, the link. A
    // fresh sign-in there would replace the person's session, and could
    // create a second, empty account for the identity they meant to add.
    const retryHref = box.linkTo
      ? `/api/auth/link?idp=${encodeURIComponent(idp.id)}&returnTo=${encodeURIComponent(box.returnTo)}`
      : `/api/auth/login?idp=${encodeURIComponent(idp.id)}&returnTo=${encodeURIComponent(box.returnTo)}`;
    const failHeading = box.linkTo ? { heading: 'Sign-in not added' } : {};
    if (!code) {
      return signInFailed(req, res, 400, 'NO_CODE', `${idp.displayName || 'The identity provider'} did not complete the sign-in. If you cancelled, you can start again.`,
        { retryHref, html: idp.kind === 'github', ...failHeading });
    }
    let identity: MappedIdentity;
    if (idp.kind === 'github') {
      // GitHub is OAuth 2.0 (iam/github.ts): the access token is used for two
      // API reads and then dropped; it is never stored or logged. Every
      // failure becomes the HTML page plus an `auth.failed` audit row.
      try {
        if (!idp.clientSecret) throw new GitHubSignInError('token', 'the GitHub client secret is not set on this instance');
        const accessToken = await exchangeGitHubCode({
          code, verifier: box.verifier, clientId: idp.clientId, clientSecret: idp.clientSecret,
          redirectUri: `${config.instance.baseUrl}/api/auth/callback`, fetchImpl,
        });
        identity = await fetchGitHubIdentity(accessToken, fetchImpl);
      } catch (err) {
        const reason = err instanceof GitHubSignInError ? err.reason : 'profile';
        await audit('anonymous', 'auth.failed', 'session', { provider: 'github', idp: idp.id, reason });
        const message = reason === 'no-email'
          ? 'GitHub did not share a verified email address for this account. Add an email address in your GitHub settings, confirm it from the message GitHub sends, then try again.'
          : 'GitHub did not finish the sign-in. Wait a moment and try again; if it keeps happening, tell an owner of this workspace.';
        return signInFailed(req, res, reason === 'no-email' ? 403 : 502, reason === 'no-email' ? 'NO_EMAIL' : 'IDP_FAILED', message, { retryHref, html: true, ...failHeading });
      }
    } else {
      // Every step below talks to the IdP or judges what it sent. A failure in
      // any of them is the HTML page plus an `auth.failed` row naming the step
      // (a fixed word, never the IdP's own error text), as for GitHub above,
      // instead of an unhandled 500 carrying raw JSON.
      let step: 'discovery' | 'issuer-mismatch' | 'token' | 'no-id-token' | 'jwks' | 'id-token' | 'claims' | 'session' = 'discovery';
      try {
        const disco = await discover(idp.issuer, fetchImpl);
        // OIDC Discovery 4.3: the document's issuer must be the one it was fetched
        // for. Checking it against the CONFIGURED issuer, not against itself, is
        // what stops a discovery answer from naming a different authority.
        if (disco.issuer !== idp.issuer) {
          step = 'issuer-mismatch';
          throw new Error('IdP discovery names a different issuer than configured');
        }
        step = 'token';
        const tokens = await exchangeCode({
          tokenEndpoint: disco.token_endpoint, authMethod: idp.oidc.tokenEndpointAuthMethod,
          supportedAuthMethods: disco.token_endpoint_auth_methods_supported,
          code, verifier: box.verifier,
          clientId: idp.clientId,
          ...(idp.clientSecret ? { clientSecret: idp.clientSecret } : {}),
          redirectUri: `${config.instance.baseUrl}/api/auth/callback`,
          fetchImpl,
        });
        if (!tokens.id_token) {
          step = 'no-id-token';
          throw new Error('IdP returned no id_token');
        }
        step = 'jwks';
        const jwks = await fetchJwks(disco.jwks_uri, fetchImpl, kidOf(tokens.id_token));
        step = 'id-token';
        const claims = await verifyIdToken(tokens.id_token, jwks, {
          ...idp.oidc, issuer: idp.issuer, clientId: idp.clientId, nonce: box.nonce,
        });
        step = 'claims';
        identity = mapClaims(claims, idp.claimMap, idp.groupsClaim);
        step = 'session';
        if (claims.sid !== undefined && (typeof claims.sid !== 'string' || !claims.sid || claims.sid.length > 1024)) throw new Error('invalid IdP session');
        identity.oidc = { idp: idp.id, issuer: idp.issuer, clientId: idp.clientId, subject: identity.sub,
          iat: claims.iat as number, ...(typeof claims.sid === 'string' ? { sid: claims.sid } : {}) };
        if (await store.oidcSessionRevoked(identity.oidc)) throw new Error('IdP session was signed out');
      } catch (err) {
        // The library messages name a step and an HTTP status, never a token or secret.
        console.warn(`[lolly-work] sign-in through ${idp.id} failed at ${step}: ${(err as Error)?.message ?? err}`);
        await audit('anonymous', 'auth.failed', 'session', { provider: providerOf(idp), idp: idp.id, reason: step });
        const name = idp.displayName || 'The identity provider';
        const message = step === 'session'
          ? `${name} could not establish an active session. Sign in again with your identity provider.`
          : step === 'claims'
          ? `${name} did not share an email address for this account. This workspace needs one to know who you are. Try again with another account, or tell an owner of this workspace.`
          : `${name} did not finish the sign-in. Wait a moment and try again; if it keeps happening, tell an owner of this workspace.`;
        return signInFailed(req, res, step === 'claims' || step === 'session' ? 403 : 502, step === 'claims' ? 'NO_EMAIL' : 'IDP_FAILED', message, { retryHref, html: true, ...failHeading });
      }
    }
    // The namespace prefix (empty for primary) keeps two issuers' subs apart.
    identity.sub = `${idp.subPrefix}${identity.sub}`;
    // A self-service link (GET /api/auth/link) ends here: no new session.
    if (box.linkTo) return finishLink(req, res, box, idp, identity);
    // Started from an invite page (invite spec 2.9): the invitation as it
    // stands now. One withdrawn, accepted, ended or replaced meanwhile makes
    // this a plain sign-in that goes to the app, not to its project.
    const invitation = box.invite ? await wiring.invitePages.liveInvitation(box.invite) : null;
    const returnTo = box.invite && !invitation ? '/' : box.returnTo;
    // The invited account proves the invited address: its own, when the IdP
    // vouches for it, or another verified address of a GitHub account.
    let carried: InviteCarried | undefined;
    if (box.invite && invitation) {
      const proven = [
        ...(emailIsVerified(identity, idp.constraints) ? [identity.email.trim().toLowerCase()] : []),
        ...(idp.kind === 'github' ? identity.invitationEmails ?? [] : []),
      ];
      if (!proven.includes(invitation.email)) carried = { ref: box.invite, invitation };
    }
    const again = `/api/auth/login?${config.idp.additional.length ? '' : `idp=${encodeURIComponent(idp.id)}&`}prompt=select_account&returnTo=${encodeURIComponent(returnTo)}`;
    const done = await completeSignIn(req, res, idp, identity, { switchHref: again, ...(carried ? { invite: carried } : {}), ...(box.join ? { join: box.join } : {}) });
    if (!done) return;
    const clearState = `${STATE_COOKIE}=; Path=/api/auth; HttpOnly; Max-Age=0`;
    if (carried) {
      // Not the invited account, but one this workspace admits anyway: the
      // person is signed in, and the page says whose invitation it was.
      await audit(`user:${done.user.id}`, 'invite.wrong-account', `invitation:${carried.invitation.id}`, {
        email: identity.email.trim().toLowerCase(), provider: providerOf(idp), idp: idp.id, admitted: true,
      });
      return wiring.invitePages.sendOtherAccount(req, res, { ref: carried.ref, invitation: carried.invitation, user: done.user, extraCookies: [done.cookie, clearState] });
    }
    res.writeHead(302, { location: returnTo, 'set-cookie': [done.cookie, clearState] });
    res.end();
  });

  // Dev provider - secret-free local sign-in, gated hard on config.dev.enabled.
  router.add('GET', '/api/auth/dev', async (_req, res, ctx) => {
    if (!config.dev.enabled) return sendError(res, 404, 'NOT_FOUND', 'dev provider disabled');
    const email = ctx.url.searchParams.get('email') ?? config.dev.users[0]?.email;
    const devUser = config.dev.users.find((u) => u.email === email);
    if (!devUser) return sendError(res, 403, 'UNKNOWN_DEV_USER', 'email not in dev.users');
    const groups = devUser.groups ?? [];
    const user = await store.upsertUserBySub({
      sub: `dev:${devUser.email}`, email: devUser.email, groups,
      role: roleFromGroups(groups, config.idp.roleGroups),
      ...(devUser.name ? { firstname: devUser.name } : {}),
    });
    // Recorded so the profile lists it; a dev address is never verified, so
    // it never links anything by email.
    const devAt = new Date().toISOString();
    await store.linkIdentity({ identitySub: user.sub, userId: user.id, idp: 'dev', email: user.email, emailVerified: false, linkedAt: devAt, lastLoginAt: devAt });
    const effective = await effectivePartner(store, user);
    if (!effective) return sendError(res, 403, 'PARTNER_HELD', 'This relationship is temporarily restricted.');
    const sessionUser: SessionUser = {
      sub: user.sub, email: user.email, groups: effective.groups, role: user.role, name: devUser.name ?? user.email,
      epoch: user.sessionEpoch,
    };
    await audit(`user:${user.id}`, 'auth.login', 'session', { provider: 'dev' });
    res.writeHead(302, {
      location: returnToSafe(ctx.url.searchParams.get('returnTo')),
      'set-cookie': mintSessionCookie(sessionUser, secrets.session, secure, sessionTtlSec),
    });
    res.end();
  });

  // Reverse-proxy provider (iam/proxy-auth.ts): the authenticating proxy in
  // front of this instance already knows who the person is and says so in
  // request headers; this route turns that into an ordinary member session.
  // The proxy's shared secret gates it, so a request that reached the port
  // without passing the proxy gets a 403 and an audit row, never a session.
  router.add('GET', '/api/auth/proxy', async (req, res, ctx) => {
    if (!config.proxyAuth.enabled) return sendError(res, 404, 'NOT_FOUND', 'proxy sign-in disabled');
    const resolved = await resolveProxyIdentity(req.headers, config.proxyAuth, secrets);
    if (!resolved.ok) {
      // The presented secret is never written anywhere; only that one was wrong.
      await audit('anonymous', 'auth.proxy.rejected', 'session', { code: resolved.code, ...(resolved.cause ? { cause: resolved.cause } : {}) });
      return sendError(res, resolved.status, resolved.code, resolved.message);
    }
    const id = resolved.identity;
    // The same admission rule as OIDC. The proxy is the authority for the
    // address it sends, so its email counts as verified; only the proxy can
    // switch accounts, so the refusal page offers no link.
    // The proxy never links by email (it is `trusted`, and linkByEmail is off
    // for trusted IdPs), so its sign-ins resolve by identity row, by the
    // legacy users.sub, or as a new user.
    const proxySub = `proxy:${id.user}`;
    const resolution = await resolveSignIn(store, { sub: proxySub, email: id.email, emailVerified: false, linkByEmail: false });
    const admitted = await admitSignIn({ sub: proxySub, email: id.email }, { emailVerification: 'trusted' }, resolution);
    if (!admitted.ok) {
      const name = [id.firstname, id.lastname].filter(Boolean).join(' ');
      return refuseSignIn(req, res, { email: id.email, idp: 'proxy', sub: proxySub, ...(name ? { name } : {}) }, admitted.reason, { provider: 'proxy', switchHref: '' });
    }
    if (admitted.partnerHeld) return sendError(res, 403, 'PARTNER_HELD', 'This relationship is temporarily restricted.');
    const ownerGroup = resolution.via === 'new' && !(await store.findUsersByEmail(id.email)).length ? bootstrapOwnerGroup(admitted, id.email, config.idp.bootstrapOwners, config.idp.roleGroups.owner) : null;
    const proxyGroups = ownerGroup && !id.groups.includes(ownerGroup) ? [...id.groups, ownerGroup] : id.groups;
    const upserted = await recordSignIn({
      resolution, sub: proxySub, idp: 'proxy', email: id.email, emailVerified: false, provider: 'proxy',
      profile: {
        sub: proxySub, email: id.email, groups: proxyGroups,
        role: roleFromGroups(proxyGroups, config.idp.roleGroups),
        ...(id.firstname ? { firstname: id.firstname } : {}),
        ...(id.lastname ? { lastname: id.lastname } : {}),
      },
    });
    if (ownerGroup && !(await store.listLocalGroups()).some(g => g.name === ownerGroup)) await store.putLocalGroup({ name: ownerGroup, createdAt: new Date().toISOString() });
    const bootstrapped = ownerGroup ? (await store.setLocalGroups(upserted.id, [...new Set([...upserted.localGroups, ownerGroup])]))! : upserted;
    const user = await joinThroughDomain(store, audit, await acceptInvitationAtSignIn(bootstrapped, admitted, { provider: 'proxy' }),
      { email: id.email, verified: admitted.ok && admitted.emailVerified, via: admitted.ok ? admitted.via : '', newAccount: resolution.via === 'new' });
    const effective = await effectivePartner(store, user);
    if (!effective) return sendError(res, 403, 'PARTNER_HELD', 'This relationship is temporarily restricted.');
    const sessionUser: SessionUser = {
      sub: user.sub, email: user.email, groups: effective.groups, role: user.role,
      name: displayName(user), epoch: user.sessionEpoch, authenticatedAt: Date.now(),
    };
    if (ownerGroup) await audit(`user:${user.id}`, 'auth.bootstrap-owner', `user:${user.id}`, { provider: 'proxy', group: ownerGroup });
    await audit(`user:${user.id}`, 'auth.login', 'session', { provider: 'proxy', directory: id.sources.directory, ...(admitted.via !== 'open' ? { admittedVia: admitted.via } : {}), setupFingerprint: identitySettingsHash(config) });
    res.writeHead(302, {
      location: returnToSafe(ctx.url.searchParams.get('returnTo')),
      'set-cookie': mintSessionCookie(sessionUser, secrets.session, secure, sessionTtlSec),
    });
    res.end();
  });
  return { idpLabel, providerOf, completeSignIn };
}
