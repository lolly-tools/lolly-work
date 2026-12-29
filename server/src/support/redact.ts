// SPDX-License-Identifier: MPL-2.0
/**
 * Redaction and safe-reply sanitisation for support diagnostics.
 *
 * Strips signed URLs, bearer tokens, JWTs, bare invite tokens, service/SCIM/
 * agent keys, query secrets and hidden internal identifiers before anything
 * reaches an agent response, audit log, handoff note or copyable reply preview.
 */
import { maskEmail, maskEmailSpoken } from '../access/mask.ts';
import { b64uDecode } from '../lib/crypto.ts';

/** Query parameter names that may carry signed URL tokens or credentials. */
const SECRET_QUERY_KEYS = new Set([
  'token',
  'sig',
  'signature',
  'auth',
  'key',
  'apikey',
  'api_key',
  'secret',
  'code',
  'password',
  'passwd',
  'pwd',
  'jwt',
  'session',
  'ticket',
  'invite',
  'access_token',
  'refresh_token',
  'id_token',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'x-goog-credential',
  'awsaccesskeyid',
  'expires',
  'sv',
  'se',
  'sp',
  'sr',
  'st',
]);

/** URL path segments that embed bearer tokens directly in the path. */
const SECRET_PATH_PATTERNS: readonly RegExp[] = [
  /\/l\/(?:invite|join|team)\/[^/?#\s]+/i,
  /\/l\/[A-Za-z0-9._-]{12,}/,
  /\/api\/auth\/password\/set\b/i,
  /\/api\/v1\/renders\/[^/?#\s]+\/output\/[^/?#\s]+/i,
  /\/api\/v1\/downloads\/[^/?#\s]+/i,
];

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;
const RELATIVE_SECRET_LINK_PATTERN = /(?:^|[\s([{"'])(\/(?:l\/(?:invite|join|team)\/[^\s<>"'`)\]]+|l\/[A-Za-z0-9._-]{12,}[^\s<>"'`)\]]*|api\/auth\/password\/set[^\s<>"'`)\]]*|api\/v1\/renders\/[^\s<>"'`)\]]+\/output\/[^\s<>"'`)\]]*))/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
/** Matches bare two-part signed tokens like invite tokens (`<b64u body>.<43-char sha256 hmac>`). */
const SIGNED_PAIR_PATTERN = /\b([A-Za-z0-9_-]{12,350})\.([A-Za-z0-9_-]{43})\b/g;
const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const PREFIXED_TOKEN_PATTERN = /\b(?:lw|lws|lwa|lwt|scim|ghp|gho|ghu|ghs|glpat|sk|pk)_[A-Za-z0-9_-]{12,}\b/gi;
const HYPHEN_KEY_PATTERN = /\b(?:sk|pk|rk)-(?:live|test|proj|ant)?-?[A-Za-z0-9_-]{16,}\b/gi;
const AWS_KEY_PATTERN = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const KV_SECRET_PATTERN = /\b(password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|set-cookie)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi;

const INVITE_BODY_ID = /^[A-Za-z0-9_-]{1,100}$/;
const INVITE_BODY_VERSION = /^[1-9][0-9]{0,8}$/;

/** An open invite link's token starts with the link's id, also inside an encoded address. */
const JOIN_TOKEN_BODY = /(?:^|2F)jl_/i;

function isBareSignedToken(body: string): boolean {
  if (JOIN_TOKEN_BODY.test(body)) return true;
  try {
    const decoded = b64uDecode(body).toString('utf8');
    // Invite token shape: "<invitationId>\n<projectId?>\n<version>[\n<sessionId>]"
    const lines = decoded.split('\n');
    if (
      (lines.length === 3 || lines.length === 4)
      && INVITE_BODY_ID.test(lines[0] ?? '')
      && ((lines[1] ?? '') === '' || INVITE_BODY_ID.test(lines[1] ?? ''))
      && INVITE_BODY_VERSION.test(lines[2] ?? '')
    ) {
      return true;
    }
    // View-as / signed JSON claim shape (`{"v":1,...}.<mac>`).
    if (decoded.startsWith('{') && decoded.endsWith('}')) {
      const parsed = JSON.parse(decoded) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && ('exp' in parsed || 'v' in parsed || 'u' in parsed)) {
        return true;
      }
    }
  } catch {
    // Not a decodable signed payload.
  }
  return false;
}

function scrubUrl(rawUrl: string): string {
  // Trim trailing sentence punctuation so it is preserved after redaction.
  const trailing = rawUrl.match(/[.,;:!?]+$/)?.[0] ?? '';
  const candidate = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return `[redacted link]${trailing}`;
  }
  const hasSecretPath = SECRET_PATH_PATTERNS.some((re) => re.test(parsed.pathname));
  let hasSecretQuery = false;
  for (const key of parsed.searchParams.keys()) {
    if (SECRET_QUERY_KEYS.has(key.toLowerCase())) {
      hasSecretQuery = true;
      break;
    }
  }
  const hasUserInfo = Boolean(parsed.username || parsed.password);
  const hasSecretHash = /(?:token|sig|secret|auth|code|key)=/i.test(parsed.hash);
  if (hasSecretPath || hasSecretQuery || hasUserInfo || hasSecretHash) {
    return `[redacted link]${trailing}`;
  }
  return rawUrl;
}

/** Strip signed URLs, bearer tokens, JWTs, bare invite tokens and inline credentials from text. */
export function redactText(input: string): string {
  if (!input) return '';
  let out = String(input);
  out = out.replace(URL_PATTERN, (match) => scrubUrl(match));
  out = out.replace(RELATIVE_SECRET_LINK_PATTERN, (match, link: string) => match.slice(0, match.length - link.length) + '[redacted link]');
  out = out.replace(JWT_PATTERN, '[redacted token]');
  out = out.replace(SIGNED_PAIR_PATTERN, (match, body: string) => (isBareSignedToken(body) ? '[redacted token]' : match));
  out = out.replace(BEARER_PATTERN, '$1 [redacted]');
  out = out.replace(PREFIXED_TOKEN_PATTERN, '[redacted token]');
  out = out.replace(HYPHEN_KEY_PATTERN, '[redacted token]');
  out = out.replace(AWS_KEY_PATTERN, '[redacted key]');
  out = out.replace(KV_SECRET_PATTERN, '$1=[redacted]');
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Scrub text intended for a copyable reply preview or handoff record.
 * Removes signed URLs, tokens, secrets and any forbidden hidden values
 * (such as hidden project titles, hidden emails or internal group slugs).
 */
export function sanitizeSafeReply(
  text: string,
  options: { forbiddenValues?: ReadonlyArray<string | null | undefined>; maskFullEmails?: boolean } = {},
): string {
  let out = redactText(text);
  const forbidden = [...new Set(
    (options.forbiddenValues ?? [])
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter((v) => v.length >= 3),
  )].sort((a, b) => b.length - a.length);

  for (const value of forbidden) {
    out = out.replace(new RegExp(escapeRegExp(value), 'gi'), '[redacted]');
  }

  if (options.maskFullEmails !== false) {
    out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, (email) => maskEmail(email));
  }

  return out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Format a masked identity pair (visual mask and spoken accessible description). */
export function maskedIdentity(email: string | null | undefined): {
  masked: string | null;
  spoken: string | null;
} {
  const clean = typeof email === 'string' ? email.trim() : '';
  if (!clean) return { masked: null, spoken: null };
  return {
    masked: maskEmail(clean),
    spoken: maskEmailSpoken(clean),
  };
}
