/** SCIM provisioning. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditEvent } from '../../audit/chain.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import { displayName } from '../../iam/member.ts';
import { randomId } from '../../lib/crypto.ts';
import { roleFromGroups } from '../../rbac/evaluate.ts';
import { ownerPowerGroups } from '../../rbac/owner-power.ts';
import {
  applyMemberOps, groupToScim, parseGroupPatch, parseScimFilter, parseUserCreate, parseUserPatch, scimErrorBody,
  scimList, userToScim,
} from '../../scim/resources.ts';
import {
  SCIM_TOKEN_DEFAULT_DAYS, SCIM_TOKEN_MAX_DAYS, bearerFromHeader, hashScimSecret, mintScimSecret,
} from '../../scim/tokens.ts';
import type { ScimTokenRecord, Store, UserRecord } from '../../store/types.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import type { ResolvedIdp } from './admission.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface ScimRoutesWiring {
  readonly config: InstanceConfig;
  readonly store: Store;
  readonly router: ReturnType<typeof createRouter>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly resolveIdp: (raw: string | null) => ResolvedIdp | null;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
}

export function registerScimRoutes(wiring: ScimRoutesWiring) {
  const { config, store, router, requireAction, resolveIdp, audit } = wiring;

  // ── SCIM provisioning (plans/31 §8) ───────────────────────────────────────
  // Two surfaces. The ADMIN half (/api/v1/scim/tokens) mints and revokes the
  // bearer an IdP holds - owner-only, cookie-authed like the rest of the console
  // API. The PROTOCOL half (/scim/v2/*) is what the IdP calls, authed by that
  // bearer and speaking SCIM 2.0. The users it manages are the SAME rows OIDC
  // upserts (sub is the externalId, so provisioning and sign-in resolve to one
  // row), and Group membership is the SAME localGroups the console edits - SCIM
  // is another writer of the one identity model, never a second one.
  const SCIM_PAGE_MAX = 200;
  const scimBase = config.instance.baseUrl.replace(/\/+$/, '');
  const scimJson = (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void => {
    res.writeHead(status, { 'content-type': 'application/scim+json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const scimErr = (res: ServerResponse, status: number, detail: string, scimType?: string): void => {
    scimJson(res, status, scimErrorBody(status, detail, scimType), status === 401 ? { 'www-authenticate': 'Bearer' } : undefined);
  };
  /** Resolve the SCIM bearer to the connector it authorizes, or answer 401. */
  const scimAuth = async (req: IncomingMessage, res: ServerResponse): Promise<{ idp: string; tokenId: string } | null> => {
    const secret = bearerFromHeader(req.headers.authorization as string | undefined);
    if (!secret) { scimErr(res, 401, 'a Bearer provisioning token is required'); return null; }
    const rec = await store.findScimTokenByHash(hashScimSecret(secret));
    if (!rec || rec.revokedAt || !rec.expiresAt || !Number.isFinite(Date.parse(rec.expiresAt)) || Date.parse(rec.expiresAt) <= Date.now()) { scimErr(res, 401, 'invalid, expired or revoked provisioning token'); return null; }
    void store.touchScimToken(rec.id, new Date().toISOString());
    return { idp: rec.idp, tokenId: rec.id };
  };

  // Admin: mint / list / revoke provisioning tokens (owner-only).
  router.add('POST', '/api/v1/scim/tokens', async (req, res) => {
    const user = await requireAction(req, res, 'scim.manage');
    if (!user) return;
    const body = (await readJson(req)) as { idp?: unknown; ttlDays?: unknown } | null;
    const idp = typeof body?.idp === 'string' ? body.idp.trim().slice(0, 80) : '';
    if (!idp || !resolveIdp(idp) || resolveIdp(idp)?.kind !== 'oidc') return sendError(res, 400, 'INVALID_INPUT', 'idp must name a configured OIDC connector');
    const ttlDays = body?.ttlDays ?? SCIM_TOKEN_DEFAULT_DAYS;
    if (typeof ttlDays !== 'number' || !Number.isFinite(ttlDays) || ttlDays <= 0 || ttlDays > SCIM_TOKEN_MAX_DAYS) return sendError(res, 400, 'INVALID_INPUT', `ttlDays must be greater than zero and at most ${SCIM_TOKEN_MAX_DAYS}`);
    const { secret, tokenHash } = mintScimSecret();
    const rec: ScimTokenRecord = {
      id: `sct_${randomId(8)}`, idp, tokenHash, createdBy: `user:${user.id}`, createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + ttlDays * 86_400_000).toISOString(),
    };
    await store.putScimToken(rec);
    await audit(`user:${user.id}`, 'scim.token.create', `scim:${rec.id}`, { idp });
    // The secret is returned ONCE, here, and never again: it is not recoverable
    // from the stored hash.
    sendJson(res, 201, { id: rec.id, idp, token: secret, createdAt: rec.createdAt, expiresAt: rec.expiresAt }, { 'cache-control': 'no-store' });
  });
  router.add('GET', '/api/v1/scim/tokens', async (req, res) => {
    const user = await requireAction(req, res, 'scim.manage');
    if (!user) return;
    // Metadata only - never the hash, never the secret.
    const tokens = (await store.listScimTokens()).map((t) => ({
      id: t.id, idp: t.idp, createdBy: t.createdBy, createdAt: t.createdAt, ...(t.expiresAt ? { expiresAt: t.expiresAt } : {}),
      ...(t.lastUsedAt ? { lastUsedAt: t.lastUsedAt } : {}),
      ...(t.revokedAt ? { revokedAt: t.revokedAt } : {}),
    }));
    sendJson(res, 200, { tokens }, { 'cache-control': 'no-store' });
  });
  router.add('DELETE', '/api/v1/scim/tokens/*', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'scim.manage');
    if (!user) return;
    const id = (ctx.params['*'] ?? '').trim();
    if (!(await store.revokeScimToken(id, new Date().toISOString()))) {
      return sendError(res, 404, 'NOT_FOUND', 'no such live token');
    }
    await audit(`user:${user.id}`, 'scim.token.revoke', `scim:${id}`);
    sendJson(res, 200, { ok: true, id }, { 'cache-control': 'no-store' });
  });

  // Protocol: ServiceProviderConfig - the capability discovery many IdPs probe.
  router.add('GET', '/scim/v2/ServiceProviderConfig', async (req, res) => {
    if (!(await scimAuth(req, res))) return;
    scimJson(res, 200, {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: SCIM_PAGE_MAX },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [{
        type: 'oauthbearertoken', name: 'OAuth Bearer Token',
        description: 'A provisioning token minted by an instance owner.',
      }],
      meta: { resourceType: 'ServiceProviderConfig', location: `${scimBase}/scim/v2/ServiceProviderConfig` },
    });
  });

  const scimOwnsUser = (u: UserRecord, idp: string): boolean => u.scimIdp === idp && u.role !== 'owner' && u.role !== 'admin';
  const scimOwnsGroup = (g: { scimIdp?: string }, idp: string): boolean => g.scimIdp === idp;
  const scimSubject = (idp: string, raw: string): string => (resolveIdp(idp)?.subPrefix ?? `${idp}:`) + raw;
  const scimUserView = async (u: UserRecord, idp: string) => {
    const identity = (await store.listIdentities(u.id)).find(row => row.idp === idp);
    return { ...userToScim(u, scimBase), externalId: (identity?.identitySub ?? u.sub).slice((resolveIdp(idp)?.subPrefix ?? `${idp}:`).length) };
  };
  const scimGroupAllowed = async (name: string): Promise<boolean> => {
    const role = roleFromGroups([name], config.idp.roleGroups);
    return role !== 'owner' && role !== 'admin'
      && !ownerPowerGroups([name], { grants: await store.listGrants(), roleGroups: config.idp.roleGroups }).granted.length;
  };
  router.add('PUT', '/api/v1/scim/ownership', async (req, res) => {
    const actor = await requireAction(req, res, 'scim.manage'); if (!actor) return;
    const body = await readJson(req) as { idp?: unknown; userIds?: unknown; groups?: unknown } | null;
    const idp = typeof body?.idp === 'string' ? body.idp : '';
    if (!idp || resolveIdp(idp)?.kind !== 'oidc' || !Array.isArray(body?.userIds) || !Array.isArray(body?.groups)
      || !body.userIds.every((id): id is string => typeof id === 'string') || !body.groups.every((g): g is string => typeof g === 'string')) {
      return sendError(res, 400, 'INVALID_INPUT', 'a configured OIDC idp, userIds and groups are required');
    }
    const users = await Promise.all(body.userIds.map(id => store.getUser(id)));
    const defs = await store.listLocalGroups();
    const groups = body.groups.map(name => defs.find(g => g.name === name));
    if (users.some(u => !u || u.role === 'owner' || u.role === 'admin' || (u.scimIdp && u.scimIdp !== idp))
      || groups.some(g => !g || (g.scimIdp && g.scimIdp !== idp))) return sendError(res, 400, 'INVALID_INPUT', 'only unassigned resources or this connector resources may be assigned');
    for (const group of groups) {
      if (!await scimGroupAllowed(group!.name)) return sendError(res, 403, 'OWNER_ONLY', 'this group is managed by an instance owner');
      const members = (await store.listUsers()).filter(u => u.localGroups.includes(group!.name));
      if (members.some(u => !scimOwnsUser(u, idp) && !users.some(target => target!.id === u.id))) return sendError(res, 400, 'INVALID_INPUT', 'every group member must belong to this connector');
    }
    for (const user of users) await store.setUserScimIdp(user!.id, idp);
    for (const group of groups) await store.putLocalGroup({ ...group!, scimIdp: idp });
    await audit(`user:${actor.id}`, 'scim.ownership', `scim:${idp}`, { users: users.length, groups: groups.length });
    sendJson(res, 200, { ok: true });
  });

  // Users --------------------------------------------------------------------
  router.add('GET', '/scim/v2/Users', async (req, res, ctx) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const filter = parseScimFilter(ctx.url.searchParams.get('filter'));
    const all = (await store.listUsers()).filter(u => scimOwnsUser(u, connector.idp));
    let rows = filter
      ? all.filter((u) => (filter.attr === 'userName' ? u.email : u.sub) === (filter.attr === 'userName' ? filter.value : scimSubject(connector.idp, filter.value)))
      : all;
    // The IdP's subject may reach an account through a linked sign-in
    // (plans/74, "One person, many sign-ins") rather than users.sub, when the
    // account was created by another IdP. That account is the person.
    if (filter && filter.attr !== 'userName' && rows.length === 0) {
      const linked = await store.getUserByIdentity(scimSubject(connector.idp, filter.value));
      if (linked && scimOwnsUser(linked, connector.idp)) rows = [linked];
    }
    // Bounded page: the IdP reconciles against this, it does not mirror it.
    scimJson(res, 200, scimList(await Promise.all(rows.slice(0, SCIM_PAGE_MAX).map((u) => scimUserView(u, connector.idp))), rows.length));
  });
  router.add('POST', '/scim/v2/Users', async (req, res) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const parsed = parseUserCreate(await readJson(req));
    if ('error' in parsed) return scimErr(res, 400, parsed.error, 'invalidValue');
    parsed.sub = scimSubject(connector.idp, parsed.sub);
    // A subject linked to an existing account is that person already: a
    // second row would take the IdP's group pushes while they sign in as
    // the first.
    if (await store.getUserBySub(parsed.sub) || await store.getUserByIdentity(parsed.sub)) {
      return scimErr(res, 409, `a user with this ${parsed.sub === parsed.email ? 'userName' : 'externalId'} already exists`, 'uniqueness');
    }
    const provisioned = await store.upsertUserBySub({
      sub: parsed.sub, email: parsed.email,
      ...(parsed.firstname ? { firstname: parsed.firstname } : {}),
      ...(parsed.lastname ? { lastname: parsed.lastname } : {}),
      groups: [], role: 'member',
    });
    const created = (await store.setUserScimIdp(provisioned.id, connector.idp))!;
    // active:false at creation is a provisioned-but-suspended account: disable it
    // at once (which also sets the epoch, so no session ever mints for it live).
    const final = parsed.active ? created : (await store.setUserDisabled(created.id, new Date().toISOString())) ?? created;
    await audit('scim', 'scim.user.create', `user:${created.id}`, { sub: parsed.sub, active: parsed.active });
    scimJson(res, 201, await scimUserView(final, connector.idp), { location: `${scimBase}/scim/v2/Users/${encodeURIComponent(created.id)}` });
  });
  router.add('GET', '/scim/v2/Users/:id', async (req, res, ctx) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const u = await store.getUser(ctx.params.id as string);
    if (!u || !scimOwnsUser(u, connector.idp)) return scimErr(res, 404, 'no such user');
    scimJson(res, 200, await scimUserView(u, connector.idp));
  });
  router.add('PATCH', '/scim/v2/Users/:id', async (req, res, ctx) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const u = await store.getUser(ctx.params.id as string);
    if (!u || !scimOwnsUser(u, connector.idp)) return scimErr(res, 404, 'no such user');
    const patch = parseUserPatch(await readJson(req));
    if ('error' in patch) return scimErr(res, 400, patch.error, 'invalidValue');
    let next = u;
    // Attribute changes ride the same upsert OIDC login uses, passing the
    // EXISTING idpGroups so membership is untouched (that is Groups' job) and
    // omitting disabledAt so it is preserved (that is `active`'s job, below).
    if (patch.firstname !== undefined || patch.lastname !== undefined || patch.email !== undefined) {
      const firstname = patch.firstname ?? u.firstname;
      const lastname = patch.lastname ?? u.lastname;
      next = await store.upsertUserBySub({
        sub: u.sub, email: patch.email ?? u.email,
        ...(firstname !== undefined ? { firstname } : {}),
        ...(lastname !== undefined ? { lastname } : {}),
        ...(u.title ? { title: u.title } : {}),
        groups: u.idpGroups, role: u.role,
      });
    }
    if (patch.active !== undefined) {
      next = (await store.setUserDisabled(u.id, patch.active ? null : new Date().toISOString())) ?? next;
      await audit('scim', patch.active ? 'scim.user.enable' : 'scim.user.disable', `user:${u.id}`);
    }
    scimJson(res, 200, await scimUserView(next, connector.idp));
  });
  router.add('DELETE', '/scim/v2/Users/:id', async (req, res, ctx) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const u = await store.getUser(ctx.params.id as string);
    if (!u || !scimOwnsUser(u, connector.idp)) return scimErr(res, 404, 'no such user');
    // A SCIM delete is a DEPROVISION, not a hard erase: the row and its audit
    // trail stay, disabled with the epoch bumped, so off-boarding never rewrites
    // history. The same soft-delete enterprise IdPs expect.
    await store.setUserDisabled(u.id, new Date().toISOString());
    await audit('scim', 'scim.user.disable', `user:${u.id}`, { via: 'delete' });
    res.writeHead(204); res.end();
  });

  // Groups -------------------------------------------------------------------
  // A SCIM Group IS a local group; membership is stored per-USER (localGroups),
  // so the members of G are the users carrying G, and a membership PATCH becomes
  // a set of per-user localGroups edits. idpGroups (the OIDC-authoritative set,
  // re-synced on login) are never touched here - localGroups are the durable,
  // admin-and-SCIM-managed lane the model already draws.
  const groupMembers = (users: UserRecord[], name: string): UserRecord[] =>
    users.filter((u) => u.localGroups.includes(name));
  const memberViews = (users: UserRecord[]): Array<{ id: string; display: string }> =>
    users.map((u) => ({ id: u.id, display: displayName(u) }));
  router.add('GET', '/scim/v2/Groups', async (req, res) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const [defs, users] = await Promise.all([store.listLocalGroups(), store.listUsers()]);
    scimJson(res, 200, scimList(defs.filter(g => scimOwnsGroup(g, connector.idp)).map((g) => groupToScim(g.name, memberViews(groupMembers(users.filter(u => scimOwnsUser(u, connector.idp)), g.name)), scimBase))));
  });
  router.add('POST', '/scim/v2/Groups', async (req, res) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const body = (await readJson(req)) as { displayName?: unknown; members?: unknown } | null;
    const name = typeof body?.displayName === 'string' ? body.displayName.trim() : '';
    if (!name || name.length > 128 || /[\u0000-\u001f\u007f]/.test(name)) return scimErr(res, 400, 'displayName must be a group name of at most 128 characters', 'invalidValue');
    if (!await scimGroupAllowed(name)) return scimErr(res, 403, 'this group is managed by an instance owner');
    if ((await store.listLocalGroups()).some((g) => g.name === name)) {
      return scimErr(res, 409, 'a group with this displayName already exists', 'uniqueness');
    }
    const memberIds = Array.isArray(body?.members)
      ? body.members.map((m) => (m && typeof m === 'object' ? String((m as { value?: unknown }).value ?? '') : '')).filter(Boolean)
      : [];
    const targets = await Promise.all(memberIds.map(id => store.getUser(id)));
    if (targets.some(u => !u || !scimOwnsUser(u, connector.idp))) return scimErr(res, 404, 'no such member');
    await store.putLocalGroup({ name, scimIdp: connector.idp, createdAt: new Date().toISOString() });
    for (const id of memberIds) {
      const u = await store.getUser(id);
      if (u && !u.localGroups.includes(name)) await store.setLocalGroups(u.id, [...u.localGroups, name]);
    }
    await audit('scim', 'scim.group.create', `group:${name}`, { members: memberIds.length });
    scimJson(res, 201, groupToScim(name, memberViews(groupMembers((await store.listUsers()).filter(u => scimOwnsUser(u, connector.idp)), name)), scimBase),
      { location: `${scimBase}/scim/v2/Groups/${encodeURIComponent(name)}` });
  });
  router.add('GET', '/scim/v2/Groups/:name', async (req, res, ctx) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const name = decodeURIComponent(ctx.params.name as string);
    if (!(await store.listLocalGroups()).some(g => g.name === name && scimOwnsGroup(g, connector.idp))) return scimErr(res, 404, 'no such group');
    if (!await scimGroupAllowed(name)) return scimErr(res, 403, 'this group is managed by an instance owner');
    scimJson(res, 200, groupToScim(name, memberViews(groupMembers((await store.listUsers()).filter(u => scimOwnsUser(u, connector.idp)), name)), scimBase));
  });
  router.add('PATCH', '/scim/v2/Groups/:name', async (req, res, ctx) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const name = decodeURIComponent(ctx.params.name as string);
    if (!(await store.listLocalGroups()).some(g => g.name === name && scimOwnsGroup(g, connector.idp))) return scimErr(res, 404, 'no such group');
    if (!await scimGroupAllowed(name)) return scimErr(res, 403, 'this group is managed by an instance owner');
    const parsed = parseGroupPatch(await readJson(req));
    if ('error' in parsed) return scimErr(res, 400, parsed.error, 'invalidValue');
    const users = (await store.listUsers()).filter(u => scimOwnsUser(u, connector.idp));
    const current = groupMembers(users, name).map((u) => u.id);
    const target = new Set(applyMemberOps(current, parsed.ops));
    if ([...target].some(id => !users.some(u => u.id === id))) return scimErr(res, 404, 'no such member');
    const currentSet = new Set(current);
    // Write only the users whose membership actually moved; a member id naming
    // no user is ignored, never invented.
    for (const u of users) {
      const want = target.has(u.id);
      if (currentSet.has(u.id) === want) continue;
      await store.setLocalGroups(u.id, want ? [...u.localGroups, name] : u.localGroups.filter((g) => g !== name));
    }
    await audit('scim', 'scim.group.patch', `group:${name}`, { before: current.length, after: target.size });
    scimJson(res, 200, groupToScim(name, memberViews(groupMembers((await store.listUsers()).filter(u => scimOwnsUser(u, connector.idp)), name)), scimBase));
  });
  router.add('DELETE', '/scim/v2/Groups/:name', async (req, res, ctx) => {
    const connector = await scimAuth(req, res); if (!connector) return;
    const name = decodeURIComponent(ctx.params.name as string);
    if (!(await store.listLocalGroups()).some(g => g.name === name && scimOwnsGroup(g, connector.idp))) return scimErr(res, 404, 'no such group');
    if (!await scimGroupAllowed(name)) return scimErr(res, 403, 'this group is managed by an instance owner');
    const allMembers = groupMembers(await store.listUsers(), name);
    if (allMembers.some(u => !scimOwnsUser(u, connector.idp))) return scimErr(res, 403, 'group has members outside this connector');
    await store.deleteLocalGroup(name);
    await audit('scim', 'scim.group.delete', `group:${name}`);
    res.writeHead(204); res.end();
  });
}
