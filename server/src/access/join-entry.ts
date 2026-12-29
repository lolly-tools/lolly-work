// SPDX-License-Identifier: MPL-2.0
/** What the app needs around open invite links (access/join-links.ts): the
 *  signed box a guest link's sign-in buttons carry, which sign-ins began on a
 *  link, and the page for a network that opens many links at once. */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { STATE_COOKIE } from '../api/app-support.ts';
import { sendError } from '../api/router.ts';
import { signInErrorHtml } from '../iam/activate-page.ts';
import { parseCookies } from '../iam/sessions.ts';
import { mintToken, verifyToken } from '../iam/tokens.ts';
import { LINK_ACCESS_MAX_SEC } from '../links/sign.ts';
import type { ResolvedIdp } from '../api/routes/admission.ts';
import type { GuestStart, JoinLinksKit } from './join-links.ts';

/** The sign-in half of a join link's kit, from the app's own sign-in parts. */
export function joinSignIn(d: {
  secret: string;
  verify: readonly string[];
  readSignInBody(req: IncomingMessage): Promise<{ json: boolean; get(key: string): string } | null>;
  resolveIdp(raw: string | null): ResolvedIdp | null;
  returnToSafe(raw: string): string;
  redirectToIdp(req: IncomingMessage, res: ServerResponse, idp: ResolvedIdp, returnTo: string, prompt: null, linkTo: undefined, carry: { join: string }): Promise<void>;
}): Pick<JoinLinksKit, 'mintGuestStart' | 'readGuestStart' | 'readForm' | 'startSignIn'> {
  return {
    mintGuestStart: (box) => mintToken('lw/guest-start', box, d.secret, LINK_ACCESS_MAX_SEC),
    readGuestStart: (token) => verifyToken<GuestStart>('lw/guest-start', token, d.verify),
    readForm: async (req) => { const form = await d.readSignInBody(req); return form && !form.json ? form : null; },
    startSignIn: async (req, res, o) => {
      const idp = d.resolveIdp(o.idpId);
      if (!idp) return sendError(res, 404, 'NO_IDP', `no IdP named "${o.idpId}" is configured`);
      await d.redirectToIdp(req, res, idp, d.returnToSafe(o.returnTo), null, undefined, { join: o.joinLinkId });
    },
  };
}

/** Whether a sign-in on its way back began on an open invite link. People who
 *  open one link in the same office share its address, so the way back counts
 *  against the link's larger allowance. */
export function startedFromInviteLink(req: IncomingMessage, pathname: string, verify: readonly string[]): boolean {
  if (pathname !== '/api/auth/callback') return false;
  const state = parseCookies(req.headers.cookie)[STATE_COOKIE];
  return !!state && !!verifyToken<{ join?: string }>('lw/state', state, verify)?.join;
}

/** The page a browser gets when its network opened too many links. False when
 *  the caller is not a browser, which reads the ordinary JSON answer. */
export function sendLinkBusyPage(
  req: IncomingMessage, res: ServerResponse, o: { workspace: string; headers: OutgoingHttpHeaders; retryAfterSec: number; address: string },
): boolean {
  if (!/\btext\/html\b/.test(String(req.headers.accept ?? ''))) return false;
  res.writeHead(429, { ...o.headers, 'cache-control': 'private, no-store', 'retry-after': String(o.retryAfterSec) });
  res.end(signInErrorHtml(o.workspace, {
    message: 'Many people on your network are opening links right now. Wait a few seconds, then try again.',
    // A callback has not been used yet, so opening it again finishes the sign-in.
    retryHref: (req.method ?? 'GET') === 'GET' ? o.address : '', heading: 'One moment',
  }));
  return true;
}
