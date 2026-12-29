// SPDX-License-Identifier: MPL-2.0
/**
 * The address of an open invite link (access/join-links.ts):
 *
 *   token = linkId + "." + base64url(HMAC-SHA256(secret, "lw/join." + linkId))
 *
 * The token is derived, never stored, so an admin can copy it again later. It
 * names the link and nothing else: the end date, the cap and the groups are
 * read from the link's row on every use, so changing one never changes an
 * address that is already in a chat. A link id on its own, as an audit row or
 * a log line carries it, opens nothing. Pure: no store, no clock.
 */
import { hmac, macEquals } from '../lib/crypto.ts';

const TOKEN = /^(jl_[A-Za-z0-9_-]{8,60})\.([A-Za-z0-9_-]{20,80})$/;

const macFor = (linkId: string, secret: string): string => hmac(`lw/join.${linkId}`, secret);

/** Mint the token of a link. `secret` is the current link secret. */
export const mintJoinToken = (linkId: string, secret: string): string => `${linkId}.${macFor(linkId, secret)}`;

/** The link id a token names, or null for anything this server did not sign
 *  under one of `secrets` (the current one, then the previous one during a
 *  rotation). Whether the link still works is the caller's question. */
export function readJoinToken(token: string, secrets: readonly string[]): string | null {
  const m = typeof token === 'string' ? TOKEN.exec(token) : null;
  if (!m) return null;
  const [, linkId, mac] = m as unknown as [string, string, string];
  return secrets.some((k) => macEquals(mac, macFor(linkId, k))) ? linkId : null;
}

/** The page an open invite link opens. */
export const joinPageUrl = (baseUrl: string, token: string): string => `${baseUrl.replace(/\/+$/, '')}/l/team/${token}`;
