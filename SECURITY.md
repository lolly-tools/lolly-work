# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately — do not open a public issue.

- **Email:** [fitzy+security@suse.com](mailto:fitzy+security@suse.com)
- **GitHub:** private vulnerability reporting on the
  [lolly-tools](https://github.com/lolly-tools) `lolly-work` repository
  (Security → "Report a vulnerability")

Include what you can: affected component (IAM, RBAC, audit, an `api/` endpoint,
a worker), reproduction steps, and impact as you understand it. We will
acknowledge your report, keep you informed while we investigate, and credit you
in the fix notes unless you prefer otherwise. We practise coordinated
disclosure: we ask that you give us the opportunity to remediate before
publishing details.

Findings in the vendored OSS engine (`vendor/@lolly/engine`,
`vendor/@lolly-tools/core`) belong to the open-source
[lolly](https://github.com/lolly-tools/lolly) repository — same contact, and
its own `SECURITY.md` documents the engine's threat model.

## Supported versions

| Version | Supported |
|---|---|
| 0.x (`main`) | ✅ Security fixes land on `main` only |
| anything else | ❌ No other branches or tags are maintained |

The control plane is pre-1.0 and deployed from `main`; there are no maintained
release branches. Operators are expected to track `main`.

## Threat model

The control plane sits between an organisation's identity provider and the
Lolly engine: it authenticates people, decides what they may do, records what
they did, and serves rendered exports. Every claim below cites the file that
enforces it.

### What we enforce

- **Tamper-evident audit trail** — every governance-relevant action is
  appended to a hash-chained log (`server/src/audit/chain.ts`): each event's
  hash covers the previous hash plus the canonical JSON of the event body, and
  each row also carries an HMAC of that hash under a key derived from
  `LW_SESSION_SECRET` that the database never holds. An in-place edit breaks
  the chain at a detectable sequence number; a rewrite that recomputes the
  public chain still fails the MAC. On Postgres a trigger refuses `UPDATE` and
  `DELETE` on `audit_log` (migration 0034); the retention trim is the one
  delete it admits, and it writes its anchor first. Truncating the newest rows
  remains visible only through the externally logged head (`docs/audit.md`).
  Payloads carry digests and field names, never raw input values.
- **Deny-wins authorization** — RBAC evaluation
  (`server/src/rbac/evaluate.ts`) is a pure function over a fixed role set
  plus fine-grained grants, evaluated deny → allow → role default. An explicit
  deny can never be overridden by any allow or role.
- **Sealed credentials** — secrets at rest (IdP client secrets, signing
  material) are sealed with AES-256-GCM under an HKDF-derived key; password
  hashing is scrypt with a per-password salt; MAC comparison is constant-time
  (`server/src/lib/crypto.ts`). node:crypto only — no third-party crypto.
- **Domain-separated tokens** — every HMAC token carries a `typ` domain baked
  into the signed payload (`server/src/iam/tokens.ts`), so a session token can
  never be replayed as a guest token, a link signature, an OAuth state, or an
  API key. Verification checks signature, domain, and expiry, and never throws
  on malformed input.
- **Rate limiting on the unauthenticated surface** — auth endpoints, telemetry
  ingest, and the public link resolver sit behind a per-IP token-bucket
  limiter (`server/src/observability/rate-limit.ts`) with LRU-bounded memory.
- **Catalog key for the same origin only.** `GET /api/v1/catalog/public-key`
  serves the public half of `LW_CATALOG_SIGNING_KEY`, copied field by field so no
  private member can reach the response (`server/src/catalog/signing.ts`,
  `tests/catalog-public-key.test.ts`). The Lolly web app reads the route only from
  the origin that served its own code, and accepts the key only for envelopes
  that carry its keyId; static hosts keep their build-time key. Whoever operates
  that origin already controls the web app's scripts, so for the web app the
  route adds no trust, provided one operator runs the whole origin, `/api/`
  included. From Lolly 1.2.2, a desktop or mobile app reads the same route from
  an instance the person connects to, shows the key ID on connect and accepts
  that key for that instance only. This trusts the instance's TLS certificate
  at the moment of connecting and the person's choice to connect. A key that
  later differs is refused until the person connects again. The app also keeps
  the session the server renews. People who connected with an older app must
  connect once more. A `.lolly` setup pack is still checked against the app's
  build-time key.
- **Engine integrity** — the vendored engine is a pinned snapshot;
  `scripts/verify-engine-pin.ts` recomputes its content hashes against
  `engine-pin.json` before every test run and in CI, so a locally patched
  engine cannot ship unnoticed.

### Accepted limitations

These are documented design choices, not vulnerabilities — please check here
before reporting.

- **Stateless sessions: no per-individual-session revocation.** Session and
  guest cookies are HMAC-signed stateless tokens (`server/src/iam/sessions.ts`,
  `server/src/iam/tokens.ts`); there is no session table naming one token to
  kill early. Per **user**, sign-out-everywhere exists: disabling an account,
  or `POST /api/v1/users/:id/revoke-sessions`, bumps the user's session epoch
  and every prior token fails its next request. The residual is scoped to one
  token vs all of a user's, bounded by `policy.sessionTtlHours` (default 12h)
  while renewal is off. With `policy.sessionMaxHours` set, a cookie in use is
  renewed after half its lifetime, so the bound for one token is
  `sessionMaxHours` after the sign-in that started its chain. Each renewal
  re-checks the account, its epoch and admission, and a person ends all of
  their own sessions with `POST /api/v1/me/revoke-sessions`.
- **CSRF stance is `SameSite=Lax` plus configured origin checks.** All cookies are
  `HttpOnly; SameSite=Lax` (plus `Secure` on https instances). There is no
  per-request CSRF token; a cookie-authenticated mutation is refused before
  routing when its `Origin` differs from the exact origin of `instance.baseUrl` or `instance.appUrl`
  (`server/src/iam/csrf.ts`). Split development must configure its app origin.
  Sign-in routes still mint a session on a GET (`/api/auth/dev`,
  `/api/auth/proxy`, the OIDC callback), so a login-CSRF - being signed in as
  an attacker's account - is not prevented; it grants the attacker nothing.
- **The dev sign-in provider is unthrottled.** `/api/auth/dev` exists for
  local evaluation and the hosted sandbox; it upserts a user and writes an
  audit row per hit and is exempt from the auth rate bucket, so it must be off
  (`dev.enabled: false`) on any instance with a real IdP. The server refuses to
  start with both at an address other than loopback, unless an evaluation
  instance sets `LW_ALLOW_DEV_LOGIN=1`. Production always refuses.
- **In-process hooks are contained, not isolated.** With
  `render.allowHooksInFastPath` on, a pack's `hooks.js` runs in a `node:vm`
  context (`server/src/render/vm-hooks.ts`) that carries the render's DOM and
  the host bridge but no `process`, `require` or working `fetch`. That removes
  ambient authority; it is not a hardened sandbox, because objects from the
  outer realm are reachable through prototypes. Keep the switch off for any
  pack you do not curate and use the Chromium worker tier.
- **Anonymous automation principals are the caller's IP** in open access
  mode, so callers behind one NAT share a job namespace. Gated mode has no
  anonymous principal.
- **Authenticated paths are unthrottled by design.** The rate limiter
  classifies only the unauthenticated surface; console and API traffic from a
  signed-in principal is never throttled. Abuse by an authenticated user is an
  accountability problem (audit log + admin action), not a throttling one.

## Supply chain

`sbom.cdx.json` (CycloneDX 1.5, generated by `pnpm run sbom`) lists every
runtime npm component with its registry SRI hash; `pnpm run sbom --check`
fails CI on drift. Third-party license notices are in
[THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).

## Safe harbour

Good-faith security research against your own lolly-work instance is welcome.
We will not pursue action against researchers who make a good-faith effort to
respect user privacy, avoid data destruction and service disruption, and
report through the channel above. Do not test against other people's instances
or data.
