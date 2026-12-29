/**
 * HMAC-signed, domain-separated tokens.
 *
 * Every token carries a `typ` domain baked into the signed payload, so a
 * session token can never be replayed as a guest token, a link signature, or
 * an OAuth state - the same domain-separation rule services/ca established
 * and plans/02-identity-sso.md carries forward.
 */
import { b64u, b64uDecode, hmac, macEquals } from '../lib/crypto.ts';

/** `lw/form` is the signed half of the double-submit token on the server-rendered
 *  password forms (api/app.ts), which run before anyone has a session.
 *  `lw/ask` carries the identity a sign-in just verified to the "ask to join"
 *  and "use this account instead" forms, in a hidden field only, so a person
 *  who is not admitted can file a request without typing an address
 *  (access/types.ts `AskTokenPayload`). `lw/link-access` is the cookie a
 *  password link sets once its password is known, scoped to that link's path,
 *  so the password never has to ride in the link's URL.
 *  `lw/delivery-media` lets a publishing platform fetch the bytes of one running
 *  delivery, for at most an hour.
 *  `lw/guest-start` starts a sign-in from the landing of a guest link that also
 *  makes accounts, once that link's own checks have passed. */
export type TokenDomain = 'lw/logout' | 'lw/session' | 'lw/guest' | 'lw/state' | 'lw/link' | 'lw/job' | 'lw/render' | 'lw/api-key' | 'lw/form' | 'lw/ask' | 'lw/render-read' | 'lw/passkey' | 'lw/link-access' | 'lw/campaign-cal' | 'lw/delivery-media' | 'lw/guest-start';

export interface TokenBox<T> {
  typ: TokenDomain;
  exp: number; // unix seconds
  p: T;
}

export function mintToken<T>(typ: TokenDomain, payload: T, secret: string, ttlSec: number, now = Date.now()): string {
  const box: TokenBox<T> = { typ, exp: Math.floor(now / 1000) + ttlSec, p: payload };
  const body = b64u(JSON.stringify(box));
  return `${body}.${hmac(`${typ}.${body}`, secret)}`;
}

/** Verify signature + domain + expiry. Returns the payload or null - never throws on bad input. */
export function verifyToken<T>(typ: TokenDomain, token: string, secret: string | readonly string[], now = Date.now()): T | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  // Dual-key rotation (plans/35 wave 4): verification accepts current-then-
  // previous; minting always uses current. A list of one is the ordinary case.
  const keys = typeof secret === 'string' ? [secret] : secret;
  if (!keys.some((k) => macEquals(sig, hmac(`${typ}.${body}`, k)))) return null;
  let box: TokenBox<T>;
  try {
    box = JSON.parse(b64uDecode(body).toString('utf8')) as TokenBox<T>;
  } catch {
    return null;
  }
  if (box.typ !== typ) return null;
  if (typeof box.exp !== 'number' || box.exp * 1000 <= now) return null;
  return box.p;
}
