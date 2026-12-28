/** Invite links, sign-in requests and device-code sign-in. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type InviteRef, registerInviteRoutes } from '../../access/invite-routes.ts';
import type { AskTokenPayload, RequestDeps } from '../../access/types.ts';
import { REVIEW_CONVERSATION_CAPABILITIES } from '../../approvals/conversation.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { brandedServicesConfig } from '../../branded-services/types.ts';
import { type InstanceConfig, type Secrets, linkKeys, passwordIdpOf, sessionKeys } from '../../config/instance.ts';
import { activateDoneHtml, activateFormHtml, activateSignedOutHtml } from '../../iam/activate-page.ts';
import { type DeviceAuth, normalizeUserCode } from '../../iam/device-auth.ts';
import { revokeBrowserSessions } from '../../iam/local-logout.ts';
import { displayName, resolveMember } from '../../iam/member.ts';
import { registerOidcLogout } from '../../iam/oidc-logout-routes.ts';
import { OPERATOR_LINK_ISSUER } from '../../iam/password.ts';
import {
  GUEST_COOKIE, type Principal, SESSION_COOKIE, chainTtlSec, clearCookie, mintSessionCookie, readMemberSession,
  sessionChainStart,
} from '../../iam/sessions.ts';
import { randomId, sha256Hex } from '../../lib/crypto.ts';
import { clientIp } from '../../observability/rate-limit.ts';
import { effectivePartner, invitationHeld } from '../../programmes/hold.ts';
import type { Grant, Role } from '../../rbac/evaluate.ts';
import type { ProjectAccess } from '../../rbac/project-access.ts';
import { consoleAccess } from '../../setup/console-access.ts';
import type { ApiTokenRecord, InvitationRecord, ProjectRecord, Store, UserRecord } from '../../store/types.ts';
import { FORM_BODY_BYTES } from '../body-limits.ts';
import { createRouter, readJson, readRaw, sendError, sendJson } from '../router.ts';
import type { ResolvedIdp } from './admission.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface InviteAndDeviceSignInRoutesWiring {
  readonly passwordIdp: ReturnType<typeof passwordIdpOf>;
  readonly store: Store;
  readonly passwordLinkIssuer: (createdBy: string | undefined) => Promise<'operator' | UserRecord | null>;
  readonly passwordLinkRefusal: (email: string, issuer: 'operator' | UserRecord) => Promise<{ status: number; code: string; message: string; } | null>;
  readonly router: ReturnType<typeof createRouter>;
  readonly config: InstanceConfig;
  readonly accessDeps: RequestDeps;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly secrets: Secrets;
  readonly mintAsk: (payload: AskTokenPayload) => string;
  readonly readAsk: (token: string) => AskTokenPayload | null;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly formToken: (req: IncomingMessage) => { nonce: string; cookie: string; };
  readonly formTokenOk: (req: IncomingMessage, submitted: string | null) => boolean;
  readonly readSignInBody: (req: IncomingMessage) => Promise<{ json: boolean; get: (k: string) => string; } | null>;
  readonly returnToSafe: (raw: string | null) => string;
  readonly idpProviders: () => Array<{ id: string; name: string; kind: 'oidc' | 'github' | 'password'; loginPath: string; }>;
  readonly idpLabel: (idp: string) => string;
  readonly resolveIdp: (raw: string | null) => ResolvedIdp | null;
  readonly renderPasswordLogin: (req: IncomingMessage, res: ServerResponse, status: number, opts: { returnTo: string; email?: string; error?: string; invitedEmail?: string; }, extraHeaders?: Record<string, string>) => void;
  readonly redirectToIdp: (req: IncomingMessage, res: ServerResponse, idp: ResolvedIdp, returnTo: string, askedPrompt: 'select_account' | 'login' | null, linkTo?: string, carry?: { invite?: InviteRef; loginHint?: string; }) => Promise<void>;
  readonly renderPasswordSet: (req: IncomingMessage, res: ServerResponse, status: number, opts: { token: string; email: string; purpose: 'setup' | 'reset'; error?: string; returnTo?: string; name?: string; nameError?: boolean; }, extraHeaders?: Record<string, string>) => void;
  readonly acceptInvitationFor: (user: UserRecord, pending: InvitationRecord, meta: { via: 'sign-in' | 'join' | 'link'; provider?: 'oidc' | 'github' | 'password' | 'proxy'; idp?: string; }) => Promise<UserRecord>;
  readonly principalOf: (req: IncomingMessage) => Promise<Principal | null>;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly secure: boolean;
  readonly authProvider: () => { provider: 'oidc' | 'proxy' | 'password' | 'dev' | null; providerName: string | null; loginPath: string | null; };
  readonly deviceAuth: DeviceAuth;
  readonly stillAdmitted: (user: UserRecord) => Promise<boolean>;
  readonly sessionTtlSec: number;
  readonly sessionMaxSec: number;
  readonly accountsHoldingEmail: (email: string) => Promise<{ holders: UserRecord[]; claimed: UserRecord[]; }>;
  readonly projectAccessOf: (user: UserRecord, project: ProjectRecord, grants?: Grant[]) => Promise<ProjectAccess>;
  readonly presentedServiceToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | false | null>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
}

export function registerInviteAndDeviceSignInRoutes(wiring: InviteAndDeviceSignInRoutesWiring) {
  const { passwordIdp, store, passwordLinkIssuer, passwordLinkRefusal, router, config, accessDeps, audit, linkVerify, secrets, mintAsk, readAsk, memberOf, formToken, formTokenOk, readSignInBody, returnToSafe, idpProviders, idpLabel, resolveIdp, renderPasswordLogin, redirectToIdp, renderPasswordSet, acceptInvitationFor, principalOf, fetchImpl, sessionVerify, secure, authProvider, deviceAuth, stillAdmitted, sessionTtlSec, sessionMaxSec } = wiring;

  // ── invite links and sign-in requests (plans/74 invite spec R1 to R3) ──
  // The routes live in access/invite-routes.ts; what they need from the
  // sign-in code above is handed over here.
  /**
   * Who stands behind the invite page's one-link password now (invite spec
   * 2.9), or null when it may not set one: password sign-in on, the
   * invitation pending and live with the flag set, no password for the
   * address yet, and the person this link was shown to still an admin or
   * owner who may issue sign-in links for the address. Whoever reads a link
   * can use it, so its reader is the one asked about. The people who made
   * the invitation are not: asking about them would lend their standing to
   * anyone else the link is shown to.
   */
  const passwordSetupIssuer = async (inv: InvitationRecord, shownTo: string | undefined): Promise<'operator' | UserRecord | null> => {
    if (!passwordIdp || !inv.passwordSetup || inv.acceptedAt || inv.revokedAt) return null;
    if (inv.expiresAt && Date.parse(inv.expiresAt) <= Date.now()) return null;
    if (invitationHeld(await store.activeHolds(), inv.groups)) return null;
    if (await store.getPasswordCredential(inv.email)) return null;
    const issuer = shownTo ? await passwordLinkIssuer(`user:${shownTo}`) : null;
    if (!issuer) return null;
    return (await passwordLinkRefusal(inv.email, issuer)) ? null : issuer;
  };
  /** How long the one-time link the invite page makes lasts: only as long
   *  as the person needs to fill in the form it opens. */
  const INVITE_PASSWORD_LINK_TTL_MS = 3_600_000;
  const invitePages = registerInviteRoutes(router, {
    store, config, accessDeps, audit, linkVerify, linkSecret: secrets.link, mintAsk, readAsk, memberOf, formToken, formTokenOk,
    readForm: async (req) => {
      const body = await readSignInBody(req);
      return body && !body.json ? body : null;
    },
    returnToSafe, providers: idpProviders, idpLabel,
    startSignIn: async (req, res, o) => {
      const idp = resolveIdp(o.idpId);
      if (!idp) return sendError(res, 404, 'NO_IDP', `no IdP named "${o.idpId}" is configured`);
      if (idp.kind === 'password') return renderPasswordLogin(req, res, 200, { returnTo: o.returnTo, invitedEmail: o.email });
      await redirectToIdp(req, res, idp, o.returnTo, o.prompt, undefined, { invite: o.invite, loginHint: o.email });
    },
    passwordSetupIssuer,
    renderInvitePasswordSet: async (req, res, o) => {
      const token = randomId(32);
      const now = Date.now();
      const issuedBy = o.issuer === 'operator' ? OPERATOR_LINK_ISSUER : `user:${o.issuer.id}`;
      await store.createPasswordLink({
        tokenHash: sha256Hex(token), email: o.invitation.email, purpose: 'setup', createdBy: issuedBy,
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + INVITE_PASSWORD_LINK_TTL_MS).toISOString(),
      });
      await audit(issuedBy, 'auth.password.link.issue', 'session', {
        idp: passwordIdp?.id, email: o.invitation.email, purpose: 'setup', via: 'invitation', invitationId: o.invitation.id,
      });
      renderPasswordSet(req, res, 200, { token, email: o.invitation.email, purpose: 'setup', returnTo: o.returnTo });
    },
    hasPassword: async (email) => !!(await store.getPasswordCredential(email)),
    acceptInvitationFor: (user, inv, meta) => acceptInvitationFor(user, inv, meta),
    accountsHoldingEmail: (email) => wiring.accountsHoldingEmail(email),
    projectAccessOf: (user, project) => wiring.projectAccessOf(user, project),
    now: Date.now,
  });

  router.add('GET', '/api/auth/session', async (req, res) => {
    const p = await principalOf(req);
    if (!p) {
      // No browser session: a live service token says which token it is, so an
      // automation can check its own identity and role before it acts. A cookie
      // always answers first, so nothing a browser sends changes here.
      const token = await wiring.presentedServiceToken(req);
      if (!token) return sendError(res, 401, 'UNAUTHORIZED', 'no session');
      return sendJson(res, 200, { kind: 'service', user: { sub: token.user.sub, role: token.user.role, label: token.record.label, ...(token.record.scopes ? { scopes: token.record.scopes } : {}) } },
        { 'cache-control': 'no-store' });
    }
    if (p.kind === 'guest') {
      const link = p.guest.sessionRef ? await store.getLink(p.guest.linkId) : null;
      return sendJson(res, 200, { kind: 'guest', guest: { name: p.guest.name, inviter: p.guest.inviter, toolId: p.guest.toolId,
        ...(link && !link.target.fieldRequest ? { sessionRef: p.guest.sessionRef } : {}) } });
    }
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'session user unknown or disabled');
    const bsEnabled = brandedServicesConfig(config).enabled;
    const access = consoleAccess({ userId: user.id, groups: user.groups, role: user.role as Role }, await store.listGrants(), config.policy.activity, { brandedServicesEnabled: bsEnabled });
    return sendJson(res, 200, {
      kind: 'member',
      user: { sub: user.sub, email: user.email, groups: user.groups, role: user.role },
      console: access,
      capabilities: {
        reviewConversations: REVIEW_CONVERSATION_CAPABILITIES,
        ...(bsEnabled ? { brandedServices: true } : {}),
      },
      ...(p.user.oidc ? { providerLogoutPath: '/api/auth/logout-provider' } : {}),
    }, { 'cache-control': 'no-store' });
  });

  registerOidcLogout({ router, store, fetchImpl, resolveIdp, memberOf, secret: secrets.session, keys: sessionVerify,
    secure, baseUrl: config.instance.baseUrl, audit });

  router.add('POST', '/api/auth/logout', async (req, res) => {
    const actor = await memberOf(req);
    await revokeBrowserSessions(store, req.headers.cookie, sessionVerify);
    if (actor) await audit(`user:${actor.id}`, 'auth.logout', 'session');
    res.writeHead(204, { 'set-cookie': [clearCookie(SESSION_COOKIE, secure), clearCookie(GUEST_COOKIE, secure)] });
    res.end();
  });

  // ── device-code sign-in (plans/34 wave 4) ─────────────────────────────────
  // RFC 8628's shape with this instance's session as the artifact: a device
  // asks for a code pair, a person already signed in in a browser confirms the
  // short code at /activate, and the device's next poll collects an ordinary
  // session cookie minted for that person. The approving browser session is
  // the whole authority - the flow never touches IdP credentials. Both device
  // routes share the auth rate-limit bucket (poll interval = its refill rate).
  const activateHeaders = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    // strict-origin, not no-referrer: the confirm form posts with the session
    // cookie, and a form post from a no-referrer page carries `Origin: null`,
    // which the dispatch-wide CSRF check refuses (see passwordPageHeaders).
    'referrer-policy': 'strict-origin',
    // Script-free page, same posture as the bearer collection page - except
    // form-action 'self', so the confirm form can submit.
    'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'",
  };
  const loginPathFor = (returnTo: string): string | null => {
    const { loginPath } = authProvider();
    return loginPath ? `${loginPath}?returnTo=${encodeURIComponent(returnTo)}` : null;
  };

  router.add('POST', '/api/v1/auth/device', async (req, res) => {
    const started = await deviceAuth.request(req.headers['x-lolly-client'] as string | undefined, clientIp(req, config.rateLimit.trustedProxyHops));
    if (!started) return sendError(res, 429, 'TOO_MANY_REQUESTS', 'too many pending device codes - try again shortly');
    // No audit row here: an unauthenticated request must not be able to grow
    // the audit log; the approval and denial are the recorded events.
    sendJson(res, 200, {
      deviceCode: started.deviceCode,
      userCode: started.userCode,
      verificationUri: `${config.instance.baseUrl}/activate`,
      interval: started.interval,
      expiresIn: started.expiresIn,
    });
  });

  router.add('POST', '/api/v1/auth/device/token', async (req, res) => {
    const body = (await readJson(req)) as { deviceCode?: unknown } | null;
    if (typeof body?.deviceCode !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'deviceCode required');
    const claim = await deviceAuth.claim(body.deviceCode);
    if (claim.status !== 'approved') return sendJson(res, 200, { status: claim.status });
    // The approval is minutes old at most, but a disable or session-revoke in
    // between must still win - re-read the person before minting anything.
    const user = await effectivePartner(store, await store.getUserBySub(claim.user.sub));
    if (!user || user.disabledAt || user.sessionEpoch > (claim.user.epoch ?? 0)) {
      return sendJson(res, 200, { status: 'denied' });
    }
    // A device session is a sign-in that skips the IdP, so it asks admission
    // again: someone taken off the lists, or whose invitation was revoked,
    // must not renew access by approving codes from a still-live session.
    if (!(await stillAdmitted(user))) {
      await audit('anonymous', 'auth.denied', 'session', { provider: 'device', reason: 'not-admitted', email: user.email.trim().toLowerCase() });
      return sendJson(res, 200, { status: 'denied' });
    }
    // A device session is a new cookie in the approver's own chain (plans/75
    // RENEW), never a new chain: it carries the approving session's `authAt`
    // and ends no later than `authAt + sessionMaxHours`, so approving a code
    // from a browser near its cap cannot extend the person's access without
    // the IdP. An approval without a chain start (none is written that way)
    // is refused.
    const ttl = typeof claim.user.authAt === 'number'
      ? chainTtlSec(claim.user.authAt, { ttlSec: sessionTtlSec, maxSec: sessionMaxSec }) : 0;
    if (ttl <= 0) {
      await audit('anonymous', 'auth.denied', 'session', { provider: 'device', reason: 'session-max', email: user.email.trim().toLowerCase() });
      return sendJson(res, 200, { status: 'denied' });
    }
    await audit(`user:${user.id}`, 'auth.login', 'session', { provider: 'device' });
    const setCookie = mintSessionCookie({ ...claim.user, groups: user.groups }, secrets.session, secure, ttl);
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': setCookie });
    res.end(JSON.stringify({ status: 'approved', cookie: setCookie.split(';')[0] }));
  });

  // The console's refuse-a-surprise surface: pending codes are listable and
  // deniable by an admin, but NEVER approvable there - approval binds the
  // approver's own identity, so it lives only on /activate with the code typed.
  router.add('GET', '/api/v1/auth/device/pending', async (req, res) => {
    if (!(await wiring.requireAction(req, res, 'fleet.view'))) return;
    sendJson(res, 200, { pending: await deviceAuth.pending() });
  });

  router.add('POST', '/api/v1/auth/device/deny', async (req, res) => {
    const actor = await wiring.requireAction(req, res, 'fleet.manage');
    if (!actor) return;
    const body = (await readJson(req)) as { userCode?: unknown } | null;
    if (typeof body?.userCode !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'userCode required');
    if (!(await deviceAuth.deny(body.userCode))) return sendError(res, 404, 'NOT_FOUND', 'no such pending code');
    await audit(`user:${actor.id}`, 'auth.device.deny', 'session', { code: normalizeUserCode(body.userCode) });
    sendJson(res, 200, { ok: true });
  });

  router.add('GET', '/activate', async (req, res, ctx) => {
    const html = await (async () => {
      const code = normalizeUserCode(ctx.url.searchParams.get('code') ?? '');
      const me = await resolveMember(store, req.headers.cookie, sessionVerify);
      if (!me) return activateSignedOutHtml(config.instance.name, loginPathFor(code ? `/activate?code=${encodeURIComponent(code)}` : '/activate') ?? '/');
      const pend = code ? await deviceAuth.describe(code) : null;
      return activateFormHtml(config.instance.name, {
        ...(code ? { code: normalizeUserCode(code) } : {}),
        ...(pend?.clientTag ? { clientTag: pend.clientTag } : {}),
        ...(pend ? { requestedAt: pend.createdAt } : {}),
      });
    })();
    res.writeHead(200, activateHeaders);
    res.end(html);
  });

  router.add('POST', '/activate', async (req, res) => {
    const render = (html: string): void => { res.writeHead(200, activateHeaders); res.end(html); };
    const me = await resolveMember(store, req.headers.cookie, sessionVerify);
    if (!me) return render(activateSignedOutHtml(config.instance.name, loginPathFor('/activate') ?? '/'));
    const form = new URLSearchParams(await readRaw(req, FORM_BODY_BYTES).then((b) => b.toString('utf8')).catch(() => ''));
    const code = form.get('code') ?? '';
    const decision = form.get('decision');
    if (!code || (decision !== 'approve' && decision !== 'deny')) {
      return render(activateFormHtml(config.instance.name, { error: 'Enter the code the device shows.' }));
    }
    if (decision === 'deny') {
      const ok = await deviceAuth.deny(code);
      if (ok) await audit(`user:${me.id}`, 'auth.device.deny', 'session', { code: normalizeUserCode(code) });
      return render(activateDoneHtml(config.instance.name, ok ? 'denied' : 'unknown'));
    }
    // The approval carries the approving session's chain start and sign-in
    // time, read from its own cookie by the rule renewal follows, so the
    // device's session continues that chain instead of starting a new one.
    const held = readMemberSession(req.headers.cookie, sessionVerify);
    if (!held || held.user.sub !== me.sub) return render(activateSignedOutHtml(config.instance.name, loginPathFor('/activate') ?? '/'));
    const approved = await deviceAuth.approve(code, {
      sub: me.sub, email: me.email, groups: me.groups, role: me.role,
      name: displayName(me), epoch: me.sessionEpoch, authAt: sessionChainStart(held, sessionTtlSec),
      ...(held.user.authenticatedAt !== undefined ? { authenticatedAt: held.user.authenticatedAt } : {}),
      ...(held.user.oidc ? { oidc: held.user.oidc } : {}),
      ...(held.user.standingUntil !== undefined ? { standingUntil: held.user.standingUntil } : {}),
    });
    if (approved) await audit(`user:${me.id}`, 'auth.device.approve', 'session', { code: normalizeUserCode(code) });
    render(activateDoneHtml(config.instance.name, approved ? 'approved' : 'unknown'));
  });
  return { invitePages };
}
