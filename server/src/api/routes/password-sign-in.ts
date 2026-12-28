/** Email and password sign-in. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AskIdentity } from '../../access/types.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { type InstanceConfig, passwordIdpOf } from '../../config/instance.ts';
import { ACCOUNT_NAME_MAX, passwordLinkDeadHtml, passwordSetHtml } from '../../iam/activate-page.ts';
import {
  type AdmissionDecision, type AdmissionIdentity, type AdmissionIdp, type AdmissionPartner, decideAdmission,
} from '../../iam/admission.ts';
import type { SignInResolution } from '../../iam/identities.ts';
import type { MappedIdentity } from '../../iam/oidc.ts';
import {
  OPERATOR_LINK_ISSUER, PASSWORD_MIN_LENGTH, checkPasswordRules, hashPassword as hashSignInPassword,
  normaliseEmail, passwordRuleMessage, verifyPassword as verifySignInPassword,
} from '../../iam/password.ts';
import { ScryptBusyError, randomId, scryptQueueFull, sha256Hex } from '../../lib/crypto.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import { leadsToOwnerPower } from '../../rbac/owner-power.ts';
import type { InvitationRecord, PasswordLinkRecord, Store, UserRecord } from '../../store/types.ts';
import { createRouter, readJson, readRaw, sendError } from '../router.ts';
import type { InviteCarried, ResolvedIdp, SignInAdmission } from './admission.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface PasswordSignInRoutesWiring {
  readonly passwordIdp: ReturnType<typeof passwordIdpOf>;
  readonly resolveIdp: (raw: string | null) => ResolvedIdp | null;
  readonly clearFormCookie: string;
  readonly router: ReturnType<typeof createRouter>;
  readonly returnToSafe: (raw: string | null) => string;
  readonly renderPasswordLogin: (req: IncomingMessage, res: ServerResponse, status: number, opts: { returnTo: string; email?: string; error?: string; invitedEmail?: string; }, extraHeaders?: Record<string, string>) => void;
  readonly formTokenOk: (req: IncomingMessage, submitted: string | null) => boolean;
  readonly store: Store;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly completeSignIn: (req: IncomingMessage, res: ServerResponse, idp: ResolvedIdp, identity: MappedIdentity, opts: { switchHref: string; json?: boolean; ownerAllowed?: boolean; invite?: InviteCarried; }) => Promise<{ user: UserRecord; cookie: string; } | null>;
  readonly passwordLoginHref: (returnTo: string) => string;
  readonly config: InstanceConfig;
  readonly admissionInputs: (sub: string, email: string, linkedUser?: UserRecord | null, invitationEmails?: readonly string[]) => Promise<{ disabled: boolean; invitation: InvitationRecord | null; invitationView: { email: string; expiresAt: string | null; revokedAt: string | null; } | null; partner: AdmissionPartner & { heldDomain: boolean; }; }>;
  readonly passwordPageHeaders: { 'content-type': string; 'cache-control': string; 'x-content-type-options': string; 'referrer-policy': string; 'content-security-policy': string; };
  readonly formToken: (req: IncomingMessage) => { nonce: string; cookie: string; };
  readonly admitSignIn: (identity: AdmissionIdentity & { sub: string; }, idp: AdmissionIdp, resolution?: SignInResolution) => Promise<SignInAdmission>;
  readonly refuseSignIn: (req: IncomingMessage, res: ServerResponse, who: AskIdentity, reason: Extract<AdmissionDecision, { ok: false; }>['reason'], meta: { provider: 'oidc' | 'github' | 'password' | 'proxy'; idp?: string; switchHref: string; json?: boolean; invite?: InviteCarried; }) => Promise<void>;
}

export function registerPasswordSignInRoutes(wiring: PasswordSignInRoutesWiring) {
  const { passwordIdp, resolveIdp, clearFormCookie, router, returnToSafe, renderPasswordLogin, formTokenOk, store, audit, completeSignIn, passwordLoginHref, config, admissionInputs, passwordPageHeaders, formToken, admitSignIn, refuseSignIn } = wiring;

  // ── email and password sign-in (plans/74) ─────────────────────────────────
  // For people whose organisation blocks the instance's other sign-ins. There
  // is no sign-up: a password is set only from a one-time link an admin issues
  // (POST /api/v1/admin/password-links) and passes on by hand, since nothing
  // is emailed from here. A sign-in then finishes through `completeSignIn`
  // like every other, so admission, linking by email, invitations and
  // "Disable access" apply unchanged. Every route rides the auth rate-limit
  // bucket; on top of it a credential locks for PASSWORD_LOCK_MS after
  // PASSWORD_MAX_FAILURES attempts in a row without a success, each counted
  // before its password is checked. A password, its hash and a link token
  // are never logged or audited.
  const PASSWORD_MAX_FAILURES = 10;
  const PASSWORD_LOCK_MS = 15 * 60 * 1000;
  const PASSWORD_BODY_MAX = 8 * 1024;
  /** The one answer for an unknown email, a wrong password and a locked
   *  credential, so the form says nothing about which accounts exist. */
  const PASSWORD_MISMATCH = 'That email and password do not match.';
  const passwordSignIn = (): ResolvedIdp | null => (passwordIdp ? resolveIdp(passwordIdp.id) : null);
  /** A form post or, for an API caller, a JSON body; null for anything else. */
  const readSignInBody = async (req: IncomingMessage): Promise<{ json: boolean; get: (k: string) => string } | null> => {
    const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type === 'application/x-www-form-urlencoded') {
      const form = new URLSearchParams((await readRaw(req, PASSWORD_BODY_MAX)).toString('utf8'));
      return { json: false, get: (k) => form.get(k) ?? '' };
    }
    if (type === 'application/json') {
      const body = (await readJson(req, PASSWORD_BODY_MAX)) as Record<string, unknown> | null;
      return { json: true, get: (k) => (body && typeof body === 'object' && typeof body[k] === 'string' ? body[k] as string : '') };
    }
    return null;
  };
  /** The signed-in answer: a 303 for the form, JSON for an API caller. */
  const sendSignedIn = (res: ServerResponse, json: boolean, cookie: string, returnTo: string): void => {
    if (json) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': cookie });
      res.end(JSON.stringify({ ok: true, returnTo }));
      return;
    }
    res.writeHead(303, { location: returnTo, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': [cookie, clearFormCookie] });
    res.end();
  };

  /** The busy answer while too many password checks are waiting (lib/crypto.ts). */
  const BUSY_MESSAGE = 'Too many people are signing in right now. Wait a moment, then try again.';

  router.add('POST', '/api/auth/password/login', async (req, res) => {
    const idp = passwordSignIn();
    if (!idp) return sendError(res, 404, 'NO_IDP', 'email and password sign-in is not configured');
    const body = await readSignInBody(req);
    if (!body) return sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'send the form, or application/json for an API call');
    const { json } = body;
    const email = normaliseEmail(body.get('email'));
    const password = body.get('password');
    const returnTo = returnToSafe(body.get('returnTo') || null);
    const fail = (status: number, code: string, message: string, headers: Record<string, string> = {}): void => {
      if (!json) return renderPasswordLogin(req, res, status, { returnTo, ...(email ? { email } : {}), error: message }, headers);
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      sendError(res, status, code, message);
    };
    // A JSON body needs a preflight from another origin, which this server
    // never grants, so only the form needs the double-submit token.
    if (!json && !formTokenOk(req, body.get('csrf'))) {
      return fail(403, 'FORM_EXPIRED', 'This form expired. Enter your email and password again.');
    }
    if (!email || !password) return fail(400, 'INVALID_INPUT', 'Enter your email and password.');
    // Turned away before anything is counted, so a flood of guesses cannot
    // spend a real person's attempts while they wait.
    if (scryptQueueFull()) return fail(503, 'BUSY', BUSY_MESSAGE, { 'retry-after': '2' });
    // The attempt is counted BEFORE the password is checked, in one atomic
    // step: a burst of parallel guesses then gets at most PASSWORD_MAX_FAILURES
    // real checks before the lock, however many arrive at once.
    const attempt = await store.reservePasswordAttempt(email, new Date().toISOString(), { maxFailures: PASSWORD_MAX_FAILURES, lockMs: PASSWORD_LOCK_MS });
    const cred = attempt.status === 'reserved' ? attempt.credential : null;
    // Always one derivation, against a stand-in when there is no credential
    // or it is locked, so the time taken says neither.
    let check: { ok: boolean; needsRehash: boolean };
    try {
      check = await verifySignInPassword(password, cred?.hash ?? null);
    } catch (err) {
      if (err instanceof ScryptBusyError) return fail(503, 'BUSY', BUSY_MESSAGE, { 'retry-after': '2' });
      throw err;
    }
    if (!cred || !check.ok) {
      if (attempt.status === 'reserved' && attempt.locks) {
        await audit('anonymous', 'auth.password.locked', 'session', {
          provider: 'password', idp: idp.id, email: attempt.credential.email, until: attempt.credential.lockedUntil,
        });
      }
      // An address with no credential is recorded by hash only: anyone can
      // type anything here, and the audit chain is no place for it.
      await audit('anonymous', 'auth.password.fail', 'session', {
        provider: 'password', idp: idp.id,
        reason: attempt.status === 'none' ? 'unknown-email' : attempt.status === 'locked' ? 'locked' : 'wrong-password',
        email: attempt.status !== 'none' ? attempt.credential.email : email,
      });
      return fail(400, 'INVALID_CREDENTIALS', PASSWORD_MISMATCH);
    }
    // Cleared as it stands now, not from the row read above: a lock another
    // attempt set meanwhile goes too, since this one had the password.
    await store.clearPasswordFailures(cred.email);
    if (check.needsRehash) {
      try {
        await store.rehashPasswordCredential(cred.email, cred.hash, await hashSignInPassword(password), new Date().toISOString());
      } catch (err) {
        if (!(err instanceof ScryptBusyError)) throw err; // the next sign-in rehashes instead
      }
    }
    const identity: MappedIdentity = { sub: `${idp.subPrefix}${cred.id}`, email: cred.email, emailVerified: true, groups: [] };
    const done = await completeSignIn(req, res, idp, identity, { switchHref: passwordLoginHref(returnTo), json, ownerAllowed: cred.ownerIssued });
    if (done) sendSignedIn(res, json, done.cookie, returnTo);
  });

  /**
   * Who stands behind a password link: the operator (scripts/password-link.ts,
   * owner-level), or the person who issued it, asked again now rather than
   * trusted from when they issued it. They must still be an enabled admin or
   * owner who may invite people; otherwise null, and their links stop
   * working, as an invitation's projects stop applying for an inviter who
   * may no longer give them.
   */
  const passwordLinkIssuer = async (createdBy: string | undefined): Promise<'operator' | UserRecord | null> => {
    if (createdBy === OPERATOR_LINK_ISSUER) return 'operator';
    const id = createdBy?.startsWith('user:') ? createdBy.slice(5) : null;
    const user = id ? await store.getUser(id) : null;
    if (!user || user.disabledAt || !['admin', 'owner'].includes(user.role)) return null;
    const ctx = { userId: user.id, groups: user.groups, role: user.role as Role };
    return evaluate(ctx, 'user.invite', ['*'], await store.listGrants()) ? user : null;
  };
  /**
   * Why a password link for `email` may not be issued, or used, on
   * `issuer`'s authority; null when it may. Asked when the link is issued
   * and again when it is opened and used, so what changed in the seven days
   * between (a promotion, a disabled account, a sign-in made meanwhile)
   * counts. Whoever holds the link can sign in as the address, so:
   *  - never for a disabled account;
   *  - an address that leads to an owner's power (an owner's account, a
   *    bootstrap owner, an owner-only grant to the account or to one of its
   *    groups, or a pending invitation into such a group) is owner-only
   *    (`leadsToOwnerPower`), unless the account is the issuer's own;
   *  - adding a password to an account that signs in some other way hands
   *    the link holder that account, so it is owner-only too, unless the
   *    account is the issuer's own;
   *  - the sign-in must be one admission lets in now.
   */
  const passwordLinkRefusal = async (
    email: string, issuer: 'operator' | UserRecord,
  ): Promise<{ status: number; code: string; message: string } | null> => {
    const asOwner = issuer === 'operator' || issuer.role === 'owner';
    const [claimed, verified, invitation, cred] = await Promise.all([
      store.findUsersByEmail(email), store.findUsersByVerifiedEmail(email), store.findActiveInvitation(email), store.getPasswordCredential(email),
    ]);
    // The account the address's password already reaches, whatever its own email.
    const reached = cred ? await store.getUserByIdentity(`password:${cred.id}`) : null;
    const accounts = [...new Map([...claimed, ...verified, ...(reached ? [reached] : [])].map((u) => [u.id, u])).values()];
    if (accounts.some((u) => u.disabledAt)) {
      return { status: 409, code: 'ACCOUNT_DISABLED', message: 'this address belongs to a disabled account; re-enable it first' };
    }
    const pendingInvitation = invitation && !invitation.acceptedAt && !invitation.revokedAt ? invitation : null;
    if (!asOwner) {
      const others = accounts.filter((u) => u.id !== issuer.id); // the issuer already has what their own account gives
      const leadsToOwner = leadsToOwnerPower({ email, accounts: others, invitedGroups: pendingInvitation?.groups ?? [] },
        { grants: await store.listGrants(), roleGroups: config.idp.roleGroups, bootstrapOwners: config.idp.bootstrapOwners });
      if (leadsToOwner) {
        return { status: 403, code: 'OWNER_ONLY', message: 'only an owner can issue a sign-in link for someone with owner access' };
      }
      for (const u of accounts) {
        if (u.id === issuer.id) continue; // a password for the issuer's own account
        const rows = await store.listIdentities(u.id);
        if (!rows.some((r) => r.identitySub.startsWith('password:') && r.email === email)) {
          return { status: 403, code: 'OWNER_ONLY', message: 'this address belongs to someone who already signs in another way; only an owner can add a password to their account' };
        }
      }
    }
    const { disabled, invitationView, partner } = await admissionInputs('', email);
    const decision = decideAdmission({ email, emailVerified: true, disabled }, { emailVerification: 'claim' }, config.idp.admission, invitationView, Date.now(), partner);
    if (!decision.ok) {
      return { status: 409, code: 'NOT_ADMITTED', message: 'this address may not sign in here: invite it first, or add it or its domain to the sign-in rule' };
    }
    return null;
  };

  /** A link token as the URL carries it: 32 random bytes, base64url. */
  const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
  const sendLinkDead = (res: ServerResponse): void => {
    res.writeHead(410, { ...passwordPageHeaders, 'referrer-policy': 'no-referrer' });
    res.end(passwordLinkDeadHtml(config.instance.name, passwordLoginHref('/')));
  };
  const renderPasswordSet = (
    req: IncomingMessage, res: ServerResponse, status: number,
    opts: { token: string; email: string; purpose: 'setup' | 'reset'; error?: string; returnTo?: string; name?: string; nameError?: boolean },
    extraHeaders: Record<string, string> = {},
  ): void => {
    const { nonce, cookie } = formToken(req);
    res.writeHead(status, { ...passwordPageHeaders, ...extraHeaders, 'set-cookie': cookie });
    res.end(passwordSetHtml(config.instance.name, { ...opts, csrf: nonce, minLength: PASSWORD_MIN_LENGTH }));
  };
  /** The live link a token names (null when there is none) and whether it
   *  still stands on its issuer's authority (`refusal` says why not). */
  const usablePasswordLink = async (tokenHash: string): Promise<
    | { link: PasswordLinkRecord; refusal: string }
    | { link: PasswordLinkRecord; refusal: null; issuer: 'operator' | UserRecord }
    | null
  > => {
    const link = tokenHash ? await store.findLivePasswordLink(tokenHash, new Date().toISOString()) : null;
    if (!link) return null;
    const issuer = await passwordLinkIssuer(link.createdBy);
    if (!issuer) return { link, refusal: 'issuer-unavailable' };
    const refused = await passwordLinkRefusal(link.email, issuer);
    return refused ? { link, refusal: refused.code } : { link, refusal: null, issuer };
  };

  // Opening a link only reads it; the POST below spends it.
  router.add('GET', '/api/auth/password/set', async (req, res, ctx) => {
    if (!passwordSignIn()) return sendError(res, 404, 'NO_IDP', 'email and password sign-in is not configured');
    const token = ctx.url.searchParams.get('token') ?? '';
    const usable = await usablePasswordLink(LINK_TOKEN.test(token) ? sha256Hex(token) : '');
    if (!usable || usable.refusal) return sendLinkDead(res);
    renderPasswordSet(req, res, 200, { token, email: usable.link.email, purpose: usable.link.purpose });
  });

  router.add('POST', '/api/auth/password/set', async (req, res) => {
    const idp = passwordSignIn();
    if (!idp) return sendError(res, 404, 'NO_IDP', 'email and password sign-in is not configured');
    const body = await readSignInBody(req);
    if (!body || body.json) return sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'send the form');
    const token = body.get('token');
    const tokenHash = LINK_TOKEN.test(token) ? sha256Hex(token) : '';
    const usable = await usablePasswordLink(tokenHash);
    if (!usable) return sendLinkDead(res);
    if (usable.refusal !== null) {
      // Recorded so an owner can see why a link they expected to work did not.
      await audit('anonymous', 'auth.password.link.refused', 'session', { provider: 'password', idp: idp.id, email: usable.link.email, reason: usable.refusal });
      return sendLinkDead(res);
    }
    const { link, issuer } = usable;
    // Where the person goes once signed in: the project an invite link was
    // for (invite spec 2.9), held to this instance; a link an admin issued
    // from the console carries none and goes to the app.
    const returnTo = returnToSafe(body.get('returnTo') || null);
    const typedName = body.get('name').replace(/\s+/g, ' ').trim();
    const again = (status: number, error: string, headers: Record<string, string> = {}, nameError = false): void =>
      renderPasswordSet(req, res, status, {
        token, email: link.email, purpose: link.purpose, error, returnTo, ...(typedName ? { name: typedName } : {}), ...(nameError ? { nameError } : {}),
      }, headers);
    if (!formTokenOk(req, body.get('csrf'))) return again(403, 'This form expired. Enter your new password again.');
    // The rules are checked before the link is spent, so a typo does not cost
    // the person their link. The name is optional and plain text, one line.
    if (Array.from(typedName).length > ACCOUNT_NAME_MAX) return again(400, `Your name can be at most ${ACCOUNT_NAME_MAX} characters.`, {}, true);
    if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(typedName)) return again(400, 'Use only ordinary characters in your name.', {}, true);
    const password = body.get('password');
    if (password !== body.get('confirm')) return again(400, 'The two passwords do not match.');
    const rule = checkPasswordRules(password, link.email);
    if (rule) return again(400, passwordRuleMessage(rule));
    let hash: string;
    try {
      hash = await hashSignInPassword(password);
    } catch (err) {
      if (err instanceof ScryptBusyError) return again(503, BUSY_MESSAGE, { 'retry-after': '2' });
      throw err;
    }
    const at = new Date().toISOString();
    // Spent exactly once: of two racing posts, one gets the row back.
    const spent = await store.consumePasswordLink(tokenHash, at);
    if (!spent) return sendLinkDead(res);
    const existing = await store.getPasswordCredential(spent.email);
    // A new password ends what the old one opened: a reset usually means the
    // old one got out. The account's sessions end before the new one is
    // minted, so only this browser stays signed in.
    const holder = existing ? await store.getUserByIdentity(`password:${existing.id}`) : null;
    if (holder) await store.bumpSessionEpoch(holder.id);
    const ownerIssued = issuer === 'operator' || issuer.role === 'owner';
    const cred = await store.putPasswordCredential({ id: existing?.id ?? `pwc_${randomId(12)}`, email: spent.email, hash, at, ownerIssued });
    await audit('anonymous', 'auth.password.set', 'session', {
      provider: 'password', idp: idp.id, email: cred.email, purpose: spent.purpose, ...(spent.createdBy ? { issuedBy: spent.createdBy } : {}),
      ...(holder ? { sessionsRevoked: true } : {}),
    });
    const identity: MappedIdentity = {
      sub: `${idp.subPrefix}${cred.id}`, email: cred.email, emailVerified: true, groups: [], ...(typedName ? { firstname: typedName } : {}),
    };
    const enrollmentTargets = holder ? [holder] : await store.findUsersByVerifiedEmail(cred.email);
    const enrollmentTarget = enrollmentTargets.length === 1 ? enrollmentTargets[0] : undefined;
    if (enrollmentTarget) {
      const admitted = await admitSignIn(identity, idp.constraints, { via: 'legacy', user: enrollmentTarget });
      if (!admitted.ok) {
        await refuseSignIn(req, res, { email: identity.email, idp: idp.id, sub: identity.sub }, admitted.reason, { provider: 'password', idp: idp.id, switchHref: passwordLoginHref(returnTo) });
        return;
      }
      const linked = await store.linkIdentity({ identitySub: identity.sub, userId: enrollmentTarget.id, idp: idp.id,
        email: cred.email, emailVerified: false, linkedAt: at });
      if (!linked) return sendError(res, 409, 'IDENTITY_IN_USE', 'this password belongs to another account');
      if (linked.created) await audit(`user:${enrollmentTarget.id}`, 'identity.link', `user:${enrollmentTarget.id}`, { via: 'password-link', provider: 'password', idp: idp.id, email: cred.email });
    }
    const done = await completeSignIn(req, res, idp, identity, { switchHref: passwordLoginHref(returnTo), ownerAllowed: cred.ownerIssued });
    if (done) sendSignedIn(res, false, done.cookie, returnTo);
  });
  return { passwordLinkIssuer, passwordLinkRefusal, readSignInBody, renderPasswordSet };
}
