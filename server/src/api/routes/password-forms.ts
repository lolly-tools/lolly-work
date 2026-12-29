/** The email and password forms. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { InviteRef } from '../../access/invite-routes.ts';
import { maskEmail, maskEmailSpoken } from '../../access/mask.ts';
import { sendOnward } from '../../access/onward.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { type InstanceConfig, type Secrets, passwordIdpOf, sessionKeys } from '../../config/instance.ts';
import { idpChooserHtml, passwordLoginHtml, signInErrorHtml } from '../../iam/activate-page.ts';
import { buildGitHubAuthorizeUrl } from '../../iam/github.ts';
import { buildAuthorizeUrl, discover, pkcePair } from '../../iam/oidc.ts';
import { passkeysEnabled } from '../../iam/passkeys/routes.ts';
import { parseCookies } from '../../iam/sessions.ts';
import { mintToken, verifyToken } from '../../iam/tokens.ts';
import { randomId, sameString } from '../../lib/crypto.ts';
import type { UserRecord } from '../../store/types.ts';
import { createRouter, sendError } from '../router.ts';
import type { ResolvedIdp } from './admission.ts';
import { FORM_COOKIE, STATE_COOKIE } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface PasswordFormRoutesWiring {
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly secrets: Secrets;
  readonly secure: boolean;
  readonly passwordIdp: ReturnType<typeof passwordIdpOf>;
  readonly idpProviders: () => Array<{ id: string; name: string; kind: 'oidc' | 'github' | 'password'; loginPath: string; }>;
  readonly config: InstanceConfig;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly router: ReturnType<typeof createRouter>;
  readonly returnToSafe: (raw: string | null) => string;
  readonly resolveIdp: (raw: string | null) => ResolvedIdp | null;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly providerOf: (idp: ResolvedIdp) => 'oidc' | 'github' | 'password';
}

export function registerPasswordFormRoutes(wiring: PasswordFormRoutesWiring) {
  const { sessionVerify, secrets, secure, passwordIdp, idpProviders, config, fetchImpl, audit, router, returnToSafe, resolveIdp, memberOf } = wiring;

  // ── email and password forms (plans/74) ───────────────────────────────────
  /** A label as it reads after "Sign in with": "Email and password" becomes
   *  "email and password", while a name such as "SUSE ID" is left alone. */
  const inSentence = (label: string): string => (/^[A-Z][a-z]/.test(label) ? `${label[0]!.toLowerCase()}${label.slice(1)}` : label);
  const FORM_TTL_SEC = 3600;
  /**
   * Login CSRF for the password forms, which run before anyone has a
   * session: a signed double submit. The page sets `lw_form`, a token signed
   * with the session key in its own `lw/form` domain that carries a random
   * nonce, and puts the same nonce in a hidden field. A POST must bring both
   * and they must match. A page on another site can neither read the nonce
   * nor mint a cookie this server would accept, and the cookie is
   * SameSite=Strict on top. The dispatch-wide Origin check (iam/csrf.ts) also
   * runs, because the POST carries this cookie. An open form keeps its nonce
   * when the page is loaded again, so two tabs do not invalidate each other.
   */
  const formToken = (req: IncomingMessage): { nonce: string; cookie: string } => {
    const raw = parseCookies(req.headers.cookie)[FORM_COOKIE];
    const box = raw ? verifyToken<{ n?: unknown }>('lw/form', raw, sessionVerify) : null;
    const nonce = box && typeof box.n === 'string' ? box.n : randomId(24);
    const token = mintToken('lw/form', { n: nonce }, secrets.session, FORM_TTL_SEC);
    return { nonce, cookie: `${FORM_COOKIE}=${token}; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=${FORM_TTL_SEC}${secure ? '; Secure' : ''}` };
  };
  const formTokenOk = (req: IncomingMessage, submitted: string | null): boolean => {
    const raw = parseCookies(req.headers.cookie)[FORM_COOKIE];
    const box = raw ? verifyToken<{ n?: unknown }>('lw/form', raw, sessionVerify) : null;
    return !!box && typeof box.n === 'string' && !!submitted && sameString(box.n, submitted);
  };
  const clearFormCookie = `${FORM_COOKIE}=; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=0`;
  /**
   * Script-free like the chooser, but posts a form: form-action 'self'. The
   * set-password page carries a token in its URL, so nothing is cached.
   *
   * Referrer-Policy is `strict-origin`, not `no-referrer`: a browser sends
   * `Origin: null` on a form post from a no-referrer page (Fetch, "append a
   * request Origin header"), and the dispatch-wide CSRF check (iam/csrf.ts)
   * refuses an opaque origin on any post that carries a cookie, as these do.
   * strict-origin keeps the real Origin on the https post and still never
   * puts the page's path, and so a link's token, in a Referer. The answers
   * that carry no form (the dead-link page, the 303) keep no-referrer.
   */
  const passwordPageHeaders = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin',
    'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'",
  };
  const passwordLoginHref = (returnTo: string): string =>
    `/api/auth/login?${passwordIdp && idpProviders().length > 1 ? `idp=${encodeURIComponent(passwordIdp.id)}&` : ''}returnTo=${encodeURIComponent(returnTo)}`;
  const renderPasswordLogin = (
    req: IncomingMessage, res: ServerResponse, status: number,
    opts: { returnTo: string; email?: string; error?: string; invitedEmail?: string },
    extraHeaders: Record<string, string> = {},
  ): void => {
    const { nonce, cookie } = formToken(req);
    res.writeHead(status, { ...passwordPageHeaders, ...extraHeaders, 'set-cookie': cookie });
    res.end(passwordLoginHtml(config.instance.name, {
      returnTo: opts.returnTo, csrf: nonce,
      ...(opts.email ? { email: opts.email } : {}), ...(opts.error ? { error: opts.error } : {}),
      ...(opts.invitedEmail ? { invitedAddress: { masked: maskEmail(opts.invitedEmail), spoken: maskEmailSpoken(opts.invitedEmail) } } : {}),
      ...(idpProviders().length > 1 ? { otherHref: `/api/auth/login?returnTo=${encodeURIComponent(opts.returnTo)}` } : {}),
    }));
  };

  /** The 302 to an IdP's authorize endpoint, with PKCE and the signed state
   *  cookie. `linkTo` (a user id) marks a self-service link (GET
   *  /api/auth/link): the callback then links the identity instead of
   *  signing in. `carry.invite` is the invitation a sign-in started from an
   *  invite page is for (it rides the signed state, never the IdP), and
   *  `carry.loginHint` the invited address, which an OIDC provider uses to
   *  offer the right account first; GitHub takes no hint. */
  const redirectToIdp = async (
    req: IncomingMessage, res: ServerResponse, idp: ResolvedIdp, returnTo: string, askedPrompt: 'select_account' | 'login' | null, linkTo?: string,
    carry: { invite?: InviteRef; loginHint?: string; join?: string } = {},
  ): Promise<void> => {
    // GitHub (iam/github.ts) has fixed endpoints and nothing to discover.
    let disco;
    try { disco = idp.kind === 'github' ? null : await discover(idp.issuer, fetchImpl); }
    catch {
      await audit('anonymous', 'auth.failed', 'session', { provider: wiring.providerOf(idp), idp: idp.id, reason: 'discovery' });
      return signInFailed(req, res, 502, 'IDP_FAILED', 'The identity provider could not start sign-in. Try again or contact your workspace owner.', { retryHref: '/api/auth/login', html: true });
    }
    const { verifier, challenge } = pkcePair();
    const nonce = randomId(12);
    const state = randomId(12);
    const stateToken = mintToken('lw/state', {
      returnTo, verifier, nonce, state, idp: idp.id, ...(linkTo ? { linkTo } : {}), ...(carry.invite ? { invite: carry.invite } : {}), ...(carry.join ? { join: carry.join } : {}),
    }, secrets.session, 600);
    const authorize = !disco
      ? buildGitHubAuthorizeUrl({
        clientId: idp.clientId,
        redirectUri: `${config.instance.baseUrl}/api/auth/callback`,
        state, codeChallenge: challenge, prompt: askedPrompt,
      })
      : buildAuthorizeUrl({
        authorizationEndpoint: disco.authorization_endpoint,
        clientId: idp.clientId,
        redirectUri: `${config.instance.baseUrl}/api/auth/callback`,
        state, nonce, codeChallenge: challenge,
        scope: idp.scope, assurance: idp.oidc.assurance,
        params: {
          ...idp.authParams, ...(askedPrompt ? { prompt: askedPrompt } : {}),
          ...(carry.loginHint && idp.kind === 'oidc' ? { login_hint: carry.loginHint } : {}),
        },
      });
    const cookie = `${STATE_COOKIE}=${stateToken}; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`;
    if (req.method === 'POST') return sendOnward(res, { workspace: config.instance.name, provider: idp.displayName || 'your sign-in', href: authorize, cookie });
    res.writeHead(302, { location: authorize, 'set-cookie': cookie });
    res.end();
  };
  /** The prompt values a sign-in link may ask for; anything else is ignored. */
  const loginPrompt = (raw: string | null): 'select_account' | 'login' | null =>
    raw === 'select_account' || raw === 'login' ? raw : null;
  router.add('GET', '/api/auth/login', async (req, res, ctx) => {
    const providers = idpProviders();
    if (!providers.length) return sendError(res, 404, 'NO_IDP', 'no OIDC issuer configured');
    const wanted = ctx.url.searchParams.get('idp');
    // Several houses, none named: the script-free chooser (plans/36 §3). The
    // returnTo rides each button, so the choice costs nothing downstream.
    if (!wanted && providers.length > 1) {
      const returnTo = ctx.url.searchParams.get('returnTo');
      const askedPrompt = loginPrompt(ctx.url.searchParams.get('prompt'));
      const carry = `${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ''}${askedPrompt ? `&prompt=${askedPrompt}` : ''}`;
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; frame-ancestors 'none'",
      });
      res.end(idpChooserHtml(config.instance.name,
        providers.map((p) => ({ href: `${p.loginPath}${carry}`, provider: p.name, label: `Sign in with ${p.kind === 'password' ? inSentence(p.name) : p.name}` })),
        { inviteOnly: !!config.idp.admission, pending: config.idp.pending, ...(passkeysEnabled(config.instance.baseUrl) ? { passkeyHref: `/api/auth/passkeys/login?returnTo=${encodeURIComponent(returnToSafe(returnTo))}` } : {}) }));
      return;
    }
    // One house: the primary when there is one, else the only entry (email
    // and password standing alone).
    const idp = resolveIdp(wanted ?? (config.idp.issuer ? null : providers[0]!.id));
    if (!idp) return sendError(res, 404, 'NO_IDP', `no IdP named "${wanted}" is configured`);
    if (idp.kind === 'password') {
      return renderPasswordLogin(req, res, 200, { returnTo: returnToSafe(ctx.url.searchParams.get('returnTo')) });
    }
    // A person may ask for the account picker or a fresh login (the refusal
    // page's "use a different account" link does); nothing else from the
    // query string reaches the IdP.
    await redirectToIdp(req, res, idp, returnToSafe(ctx.url.searchParams.get('returnTo')), loginPrompt(ctx.url.searchParams.get('prompt')));
  });

  // Self-service link (plans/74, "One person, many sign-ins"): a signed-in
  // member runs another IdP and the identity it returns joins their account,
  // whatever its email. Session cookie only: a service token has no person
  // to link to. The account picker is asked for by default, since the
  // browser is often still signed in to the account already linked.
  router.add('GET', '/api/auth/link', async (req, res, ctx) => {
    const wanted = ctx.url.searchParams.get('idp');
    // A password sign-in starts from a link an admin issues, never from here.
    // A profile that draws a "Link" button for every provider in
    // /api/auth/config (the OSS shell does) sends people here, so the answer
    // is a page a person can read, with the way back, not JSON.
    if (passwordIdp && wanted === passwordIdp.id) {
      return signInFailed(req, res, 400, 'NOT_LINKABLE',
        `${passwordIdp.displayName} is not added from here. An admin or owner of this workspace issues a one-time sign-in link that sets a password for your address. Ask one of them for a sign-in link.`,
        { retryHref: returnToSafe(ctx.url.searchParams.get('returnTo')), html: true, heading: 'Sign-in not added', retryLabel: 'Back' });
    }
    if (!config.idp.issuer) return sendError(res, 404, 'NO_IDP', 'no OIDC issuer configured');
    const me = await memberOf(req);
    if (!me) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    if (!wanted) return sendError(res, 400, 'INVALID_INPUT', 'idp is required: name the sign-in to add', { field: 'idp' });
    const idp = resolveIdp(wanted);
    if (!idp || idp.kind === 'password') return sendError(res, 404, 'NO_IDP', `no IdP named "${wanted}" is configured`);
    await redirectToIdp(req, res, idp, returnToSafe(ctx.url.searchParams.get('returnTo')),
      loginPrompt(ctx.url.searchParams.get('prompt')) ?? 'select_account', me.id);
  });

  /** A callback that cannot finish. A browser (Accept: text/html) gets the
   *  phone-friendly page with a way to start again; an API caller keeps the
   *  JSON error. `html: true` forces the page (every GitHub failure). The
   *  state cookie is cleared either way, so a retry starts clean. */
  const signInFailed = (
    req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string,
    opts: { retryHref: string; html?: boolean; heading?: string; retryLabel?: string },
  ): void => {
    const clear = `${STATE_COOKIE}=; Path=/api/auth; HttpOnly; Max-Age=0`;
    if (!opts.html && !/\btext\/html\b/.test(String(req.headers.accept ?? ''))) {
      return sendError(res, status, code, message, undefined);
    }
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; frame-ancestors 'none'",
      'set-cookie': clear,
    });
    res.end(signInErrorHtml(config.instance.name, {
      message, retryHref: opts.retryHref,
      ...(opts.heading ? { heading: opts.heading } : {}), ...(opts.retryLabel ? { retryLabel: opts.retryLabel } : {}),
    }));
  };
  return { formToken, passwordPageHeaders, signInFailed, clearFormCookie, renderPasswordLogin, formTokenOk, passwordLoginHref, redirectToIdp };
}
