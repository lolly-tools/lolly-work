/** Service tokens, the fleet install registry and the release notice. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditEvent } from '../../audit/chain.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import { credentialExpiry } from '../../iam/credential-expiry.ts';
import { displayName } from '../../iam/member.ts';
import { mintServiceSecret, tokenPlacement } from '../../iam/service-tokens.ts';
import { createTokenLimits, parseLimitOverrides, registerTokenLimitRoutes } from '../../iam/token-limits.ts';
import { parseTokenAuthority, tokenScopeVocabulary } from '../../iam/token-scopes.ts';
import { randomId } from '../../lib/crypto.ts';
import type { Logger } from '../../observability/log.ts';
import { registerProgrammeTokenRoutes } from '../../programmes/token-routes.ts';
import { registerUsageRoutes } from '../../programmes/usage-routes.ts';
import type { ApiTokenRecord, Store, UserRecord } from '../../store/types.ts';
import { createUpdateChecker } from '../../updates/checker.ts';
import { registerUpdateRoutes } from '../../updates/routes.ts';
import { resolveUpdateSettings } from '../../updates/settings.ts';
import type { AppDeps } from '../app.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import { packageVersion, pinnedEngineVersion } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface ServiceTokenRoutesWiring {
  readonly router: ReturnType<typeof createRouter>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly store: Store;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly tokenLimits: ReturnType<typeof createTokenLimits>;
  readonly config: InstanceConfig;
  readonly deps: AppDeps;
  readonly log: Logger;
}

export function registerServiceTokenRoutes(wiring: ServiceTokenRoutesWiring) {
  const { router, requireAction, store, audit, tokenLimits, config, deps, log } = wiring;

  // ── service tokens (plans/35 wave 2) ──────────────────────────────────────
  const tokenWire = (t: { id: string; label: string; role: string; scopes?: string[]; tools?: string[]; groups?: string[]; via?: string; createdBy: string; createdAt: string; expiresAt?: string; lastUsedAt?: string; revokedAt?: string }) => {
    const placed = tokenPlacement(t);
    return { id: t.id, label: t.label, role: t.role, scopes: t.scopes ?? null, tools: t.tools ?? null, createdBy: t.createdBy, createdAt: t.createdAt, expiresAt: t.expiresAt ?? null,
      legacyUnbounded: t.expiresAt === undefined, lastUsedAt: t.lastUsedAt ?? null, revokedAt: t.revokedAt ?? null,
      // Where an owner placed it (plans/82 M3); null when it is not a partner token.
      programme: placed.programmeId ?? null, company: placed.companyId ?? null, groups: t.groups ?? null,
      // 'programme' when its manager minted it there (plans/82 M7): it stays in that programme.
      via: t.via ?? null };
  };

  router.add('POST', '/api/v1/tokens', async (req, res) => {
    const actor = await requireAction(req, res, 'token.manage');
    if (!actor) return;
    const body = (await readJson(req)) as { label?: unknown; role?: unknown; scopes?: unknown; tools?: unknown; ttlDays?: unknown; limits?: unknown } | null;
    const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 80) : '';
    if (!label) return sendError(res, 400, 'INVALID_INPUT', 'label required - name the automation, not a person');
    const authority = parseTokenAuthority(body);
    if ('error' in authority) return sendError(res, 400, 'INVALID_INPUT', authority.error);
    // Limits an owner states at mint (plans/82 M7); an internal token has none otherwise.
    const limits = body?.limits === undefined || body.limits === null ? {} : parseLimitOverrides(body.limits);
    if ('error' in limits) return sendError(res, 400, 'INVALID_INPUT', limits.error);
    const { secret, tokenHash } = mintServiceSecret();
    let expiresAt: string;
    try { expiresAt = credentialExpiry(body?.ttlDays); }
    catch { return sendError(res, 400, 'INVALID_INPUT', 'ttlDays must be an integer from 1 to 365'); }
    const rec: ApiTokenRecord = {
      id: `tok_${randomId(8)}`, label, ...authority, ...(Object.keys(limits).length ? { limits } : {}), tokenHash,
      createdBy: `user:${actor.id}`, createdAt: new Date().toISOString(), expiresAt,
    };
    await store.putApiToken(rec);
    await audit(`user:${actor.id}`, 'token.create', `token:${rec.id}`, { label, ...authority, expiresAt, ...(rec.limits ? { limits: rec.limits } : {}) });
    // The one and only time the secret exists in a response.
    const view = (await tokenLimits.adminViews([rec])).get(rec.id)!;
    sendJson(res, 201, { ...tokenWire(rec), ...view, token: secret }, { 'cache-control': 'no-store' });
  });

  router.add('GET', '/api/v1/tokens', async (req, res) => {
    if (!(await requireAction(req, res, 'token.manage'))) return;
    const records = await store.listApiTokens();
    // Each token's limits, where each comes from, and its use against them (plans/82 M7).
    const views = await tokenLimits.adminViews(records);
    const tokens = records.map((rec) => ({ ...tokenWire(rec), ...views.get(rec.id)! }));
    sendJson(res, 200, { tokens, legacyUnboundedCount: tokens.filter(token => token.legacyUnbounded && !token.revokedAt).length, scopeVocabulary: tokenScopeVocabulary(),
      tokenLimitDefaults: tokenLimits.instance });
  });
  registerTokenLimitRoutes(router, { store, limits: tokenLimits, requireAction, audit });
  // Tokens a programme's manager issues for a partner's agent (plans/82 M7).
  registerProgrammeTokenRoutes(router, { store, limits: tokenLimits, requireAction, audit });
  // What a programme's tokens did, counted from records Work already keeps (plans/82 M7).
  registerUsageRoutes(router, { store, requireAction });

  router.add('DELETE', '/api/v1/tokens/:id', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'token.manage');
    if (!actor) return;
    if (!(await store.revokeApiToken(ctx.params.id!, new Date().toISOString()))) {
      return sendError(res, 404, 'NOT_FOUND', 'no such live token');
    }
    await audit(`user:${actor.id}`, 'token.revoke', `token:${ctx.params.id}`);
    sendJson(res, 200, { ok: true });
  });

  router.add('GET', '/api/v1/fleet', async (req, res) => {
    if (!(await requireAction(req, res, 'fleet.view'))) return;
    // engineVersion is what THIS deploy serves (the vendored pin) - beside the
    // field histogram it makes drift readable in one place (plans/34 wave 1d).
    // minEngine is the operator's stated version floor (wave 5) - a statement
    // the console highlights and nudges from, never a gate.
    sendJson(res, 200, {
      clients: await store.fleetSummary(),
      engineVersion: pinnedEngineVersion(),
      minEngine: config.policy.fleet.minEngine ?? null,
    });
  });

  // ── fleet install registry (plans/34 wave 3) ──────────────────────────────
  // Rows exist only because an install spoke `install/<id>` on an authenticated
  // request (see the request wrapper). Everything here is bookkeeping under the
  // enrollment covenant: rename and forget touch the row, never the device.
  router.add('GET', '/api/v1/fleet/installs', async (req, res) => {
    if (!(await requireAction(req, res, 'fleet.view'))) return;
    const [installs, users] = await Promise.all([store.listInstalls(), store.listUsers()]);
    const nameOf = new Map(users.map((u) => [u.id, displayName(u)]));
    sendJson(res, 200, {
      installs: installs.map((i) => ({
        ...i,
        ...(i.userIdLastSeen && nameOf.has(i.userIdLastSeen) ? { userName: nameOf.get(i.userIdLastSeen) } : {}),
      })),
    });
  });

  router.add('PATCH', '/api/v1/fleet/installs/:id', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'fleet.manage');
    if (!actor) return;
    const body = (await readJson(req)) as { name?: unknown } | null;
    if (body?.name !== null && typeof body?.name !== 'string') {
      return sendError(res, 400, 'INVALID_INPUT', 'name must be a string, or null to clear it');
    }
    const trimmed = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
    const updated = await store.renameInstall(ctx.params.id!, trimmed || null);
    if (!updated) return sendError(res, 404, 'NOT_FOUND', 'no such install');
    await audit(`user:${actor.id}`, 'fleet.install.rename', `install:${ctx.params.id}`);
    sendJson(res, 200, updated);
  });

  router.add('DELETE', '/api/v1/fleet/installs/:id', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'fleet.manage');
    if (!actor) return;
    // A row delete and an audit line - the covenant's whole vocabulary. The
    // next signed-in request from the device re-registers it, by design.
    await store.forgetInstall(ctx.params.id!);
    await audit(`user:${actor.id}`, 'fleet.install.forget', `install:${ctx.params.id}`);
    sendJson(res, 200, { ok: true });
  });

  // ── release notice (updates/) ─────────────────────────────────────────────
  // Which newer Lolly Work releases the published chart index lists, with the
  // upgrade steps for how this instance was installed. Information only: the
  // index is not signed, and nothing here changes the deployment.
  const updateChecker = createUpdateChecker({
    settings: resolveUpdateSettings(config, deps.updatesEnv ?? process.env),
    currentVersion: deps.workVersion ?? packageVersion(),
    network: config.network.providers,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.providerResolver ? { resolver: deps.providerResolver } : {}),
    log: (level, message, fields) => log(level, message, fields),
  });
  registerUpdateRoutes(router, { checker: updateChecker, engineVersion: pinnedEngineVersion(), requireAction });
  deps.onUpdateChecker?.(updateChecker);
}
