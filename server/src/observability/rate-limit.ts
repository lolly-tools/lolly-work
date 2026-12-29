/**
 * In-memory per-IP token-bucket limiter for request surfaces exposed before or
 * beyond the interactive console: auth, telemetry, public links, and automation.
 * No timers (lazy refill + LRU prune) so it is test-friendly and leaks nothing
 * across the many servers the suite spins up.
 */
import type { IncomingMessage } from 'node:http';
import type { RateLimitConfig, RateLimitSurfaceConfig } from '../config/instance.ts';

/** `token` is the per-token minute bucket (plans/82 M7, iam/token-limits.ts): its
 *  key is a token id and each take passes that token's own capacity and refill. */
export type Surface = 'auth' | 'telemetry' | 'link' | 'automation' | 'brandPage' | 'token';
export interface RateLimiter {
  take(surface: Surface, key: string, limit?: RateLimitSurfaceConfig): { ok: boolean; retryAfterSec: number };
  size(): number;
}

interface Bucket { tokens: number; last: number }

export function createRateLimiter(cfg: RateLimitConfig, now: () => number = Date.now): RateLimiter {
  const buckets = new Map<string, Bucket>(); // insertion-ordered ⇒ oldest-first == LRU (take re-inserts)
  const prune = (): void => {
    const drop = Math.max(1, Math.ceil(cfg.maxBuckets * 0.1));
    let i = 0;
    for (const k of buckets.keys()) {
      buckets.delete(k);
      if (++i >= drop) break;
    }
  };
  return {
    take(surface, ip, limit) {
      if (!cfg.enabled) return { ok: true, retryAfterSec: 0 };
      const lim = limit ?? (surface === 'token' ? null : cfg[surface]);
      if (!lim) return { ok: true, retryAfterSec: 0 };
      const key = `${surface} ${ip}`;
      const t = now();
      let b = buckets.get(key);
      if (b) buckets.delete(key); // move-to-end for LRU
      else {
        if (buckets.size >= cfg.maxBuckets) prune();
        b = { tokens: lim.capacity, last: t };
      }
      const elapsed = Math.max(0, t - b.last) / 1000;
      b.tokens = Math.min(lim.capacity, b.tokens + elapsed * lim.refillPerSec);
      b.last = t;
      buckets.set(key, b);
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return { ok: true, retryAfterSec: 0 };
      }
      const retry = lim.refillPerSec > 0 ? Math.ceil((1 - b.tokens) / lim.refillPerSec) : 3600;
      return { ok: false, retryAfterSec: Math.max(1, retry) };
    },
    size: () => buckets.size,
  };
}

/** Which unauthenticated surface (if any) a request belongs to. Everything else
 *  returns null and is never throttled. The dev provider (/api/auth/dev) is a
 *  local-only convenience gated behind dev.enabled - deliberately NOT throttled
 *  (the demo seeds and the test suites sign in far faster than the auth bucket
 *  refills); main.ts warns at boot whenever it is left on beside a real IdP or
 *  proxy sign-in, because every hit upserts a user and writes an audit row. */
export function rateLimitSurface(method: string, pathname: string): Surface | null {
  if (pathname === '/render' || pathname.startsWith('/render/')) return 'automation';
  if (pathname === '/api/workspace/mcp' || pathname === '/api/v1/mcp') return 'automation';
  // A result URL is read like a public link, the rest of the migration API like automation.
  if (pathname.startsWith('/compat/files/')) return 'link';
  if (pathname.startsWith('/compat/')) return 'automation';
  // A brand page is public. Its MCP endpoint is read like automation, and its files
  // like a public page. Only an address in the form of a page counts: the shell's
  // own /brand page and the files beside it are not this feature.
  if (/^\/brand\/[a-z0-9-]+\/mcp$/.test(pathname)) return 'automation';
  if (/^\/brand\/[a-z0-9-]+(?:\/|$)/.test(pathname) || pathname === '/.well-known/lolly-brand.json' || pathname === '/api/v1/brand-pages/public') return 'brandPage';
  // A placement is a picture on someone's web page, read like a brand page's files.
  if (pathname.startsWith('/p/') || pathname === '/api/oembed') return 'brandPage';
  if (pathname.startsWith('/api/auth/passkeys/')) return 'auth';
  if (pathname === '/api/auth/login' || pathname === '/api/auth/callback') return 'auth';
  // Linking a sign-in (plans/74) starts the same IdP round trip and may cost
  // a discovery fetch, so it shares the bucket too.
  if (pathname === '/api/auth/link') return 'auth';
  if (pathname === '/api/auth/logout-provider' || pathname.startsWith('/api/auth/backchannel-logout/')) return 'auth';
  // Proxy sign-in is unauthenticated at this layer and may cost a directory
  // round trip, so it rides the auth bucket like the OIDC pair.
  if (pathname === '/api/auth/proxy') return 'auth';
  // Email and password sign-in (plans/74): every guess and every use of a
  // sign-in link costs a token, on top of the per-account lockout.
  if (pathname === '/api/auth/password/login' || pathname === '/api/auth/password/set') return 'auth';
  // Starting a sign-in from an invite page, and asking to join or to use
  // another account (plans/74 invite spec R2, R3): unauthenticated form
  // posts, so they share the bucket too. The invite page itself is under
  // /l/ and rides the link bucket below.
  if (pathname === '/api/auth/invite' || pathname === '/api/auth/request') return 'auth';
  // Starting a sign-in from an open invite link: a team opens one together, so
  // it counts with the link's page, whose allowance is made for that.
  if (pathname === '/api/auth/join') return 'link';
  // The instance manifest is unauthenticated by design (plans/34 wave 1a) - a
  // first-run shell probes it before anyone signs in - so it shares the auth
  // bucket rather than being free to hammer.
  if (pathname === '/api/v1/instance') return 'auth';
  // Device sign-in (plans/34 wave 4): request + poll are unauthenticated, so
  // they ride the auth bucket. Its refill (0.2/s by default) is exactly the
  // advertised 5s poll interval - a polite client never sees 429.
  if (pathname === '/api/v1/auth/device' || pathname === '/api/v1/auth/device/token') return 'auth';
  if (method === 'POST' && pathname === '/api/v1/telemetry') return 'telemetry';
  if (pathname === '/l' || pathname.startsWith('/l/')) return 'link';
  // The instance-pack download (plans/34 wave 2) is public on an open instance,
  // so it rides the link bucket like the other bearer-ish byte surface.
  if (pathname === '/connect/pack.lolly') return 'link';
  // Each of these POSTs can spend an organization-owned provider credential.
  // Reuse the automation budget rather than inventing a second egress limiter.
  if (method === 'POST' && (
    /^\/api\/v1\/destinations\/[^/]+\/deliveries$/.test(pathname) ||
    /^\/api\/v1\/deliveries\/[^/]+\/retry$/.test(pathname)
  )) return 'automation';
  // The automation API, discovery included: a page of tools loads each tool, and
  // the public deployment record is unauthenticated, so neither is free to hammer.
  // The record rides this bucket rather than auth so reading it never costs a
  // sign-in attempt.
  if (/^\/api\/v1\/(?:context(?:\/|$)|discovery(?:\/me|\/tools)?$|schema\/|intents\/resolve$|compile$|validate$|inspect$|diff$|measure$|optimize$|package$|render$|renders(?:\/|$)|render-batches(?:\/|$)|batch$|jobs(?:\/|$))/.test(pathname)) return 'automation';
  return null;
}

const norm = (ip: string): string => ip.replace(/^::ffff:/, '');

/** Conservative client IP. Default (hops=0) trusts only the socket peer. Only when
 *  the operator declares N trusted proxy hops do we read X-Forwarded-For, taking
 *  the entry N places from the right - so a spoofed XFF can't evade the limiter. */
export function clientIp(req: IncomingMessage, trustedProxyHops: number): string {
  const socket = req.socket.remoteAddress ?? 'unknown';
  if (!trustedProxyHops || trustedProxyHops < 1) return norm(socket);
  const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!xff.length) return norm(socket);
  const idx = xff.length - trustedProxyHops;
  return norm(idx >= 0 ? xff[idx]! : xff[0]!);
}
