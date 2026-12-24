/** Retention, erasure, groups and the sign-ins an administrator manages. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createProjectRequests } from '../../agents/project-requests.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import { runRetention } from '../../audit/retention.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { type InstanceConfig, type Secrets, passwordIdpOf, sessionKeys } from '../../config/instance.ts';
import { identityWire, subjectHash, unlinkBlock } from '../../iam/identities.ts';
import { displayName, resolveMember } from '../../iam/member.ts';
import { normaliseEmail } from '../../iam/password.ts';
import {
  GUEST_COOKIE, SESSION_COOKIE, chainTtlSec, clearCookie, mintSessionCookie, readMemberSession,
  sessionChainStart,
} from '../../iam/sessions.ts';
import { linkPath } from '../../links/sign.ts';
import { registerSubjectRoutes } from '../../privacy/routes.ts';
import { reservedGroupName } from '../../programmes/types.ts';
import { removeUploadsBy } from '../../projects/files.ts';
import { createWindowQuota } from '../../projects/sharing.ts';
import { assessLocalGroupsLockout, withPolicyLock } from '../../setup/operator-confidence.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { removeUploadsOwnedBy } from '../../uploads/scoped.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface PeopleAdminRoutesWiring {
  readonly router: ReturnType<typeof createRouter>;
  readonly store: Store;
  readonly secrets: Secrets;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly config: InstanceConfig;
  readonly blobs: BlobStore;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly passwordIdp: ReturnType<typeof passwordIdpOf>;
  readonly agentRequests: ReturnType<typeof createProjectRequests>;
  readonly sessionVerify: ReturnType<typeof sessionKeys>;
  readonly secure: boolean;
  readonly idpLabel: (idp: string) => string;
  readonly sessionTtlSec: number;
  readonly sessionMaxSec: number;
  readonly idpProviders: () => Array<{ id: string; name: string; kind: 'oidc' | 'github' | 'password'; loginPath: string; }>;
  readonly inviteGroupsRefusal: (actor: UserRecord, groups: readonly string[], allowUnregistered?: boolean) => Promise<{ status: number; code: string; message: string; field?: string; } | null>;
}

export function registerPeopleAdminRoutes(wiring: PeopleAdminRoutesWiring) {
  const { router, store, secrets, requireAction, audit, config, blobs, memberOf, passwordIdp, agentRequests, sessionVerify, secure, idpLabel, sessionTtlSec, sessionMaxSec, idpProviders } = wiring;

  // ── retention + erasure (plans/35 wave 3) ─────────────────────────────────
  registerSubjectRoutes({ router, store, secret: secrets.session,
    owner: async (req, res) => {
      const actor = await requireAction(req, res, 'instance.config');
      if (!actor) return null;
      if (actor.role !== 'owner') { sendError(res, 403, 'OWNER_ONLY', 'An owner must authorize account export and offboarding.'); return null; }
      return actor;
    }, audit });
  // The run is a route rather than a CLI-to-database path so a serverless
  // deploy can cron it with a service token - the same reasoning as SIEM's
  // poll-with-a-token fallback. On the long-lived server main.ts also runs it
  // daily; the route stays idempotent either way.
  router.add('POST', '/api/v1/retention/run', async (req, res) => {
    const actor = await requireAction(req, res, 'instance.config');
    if (!actor) return;
    const result = await runRetention({ config, store, blobs });
    if (result.telemetryTrimmed || result.auditTrimmed || result.projectFilesSwept || result.uploadsSwept || result.approvalArtifactsRemoved || result.renderOutputsExpired || result.renderOutputsRemoved || result.documentsPurged) {
      await audit(`user:${actor.id}`, 'retention.run', 'instance', { ...result });
    }
    sendJson(res, 200, result);
  });

  router.add('GET', '/api/v1/users/:id/erasure-preview', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'instance.config');
    if (!actor) return;
    const target = await store.getUser(ctx.params.id!);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    const preview = await store.previewUserErasure(target.id);
    sendJson(res, 200, {
      scope: 'account-identity-and-telemetry-attribution',
      userId: target.id,
      accountDisabled: !!target.disabledAt,
      blocked: target.id === actor.id || Object.values(preview.references).some((count) => count > 0),
      self: target.id === actor.id,
      ...preview,
      completePersonalDataErasure: false,
      reviewRequired: ['shared content and revisions', 'uploads and asset versions', 'render and delivery records',
        'audit, fleet and integration records', 'directory, recipients, device caches and exports', 'holds, retention and backup restoration'],
    }, { 'cache-control': 'no-store' });
  });

  router.add('DELETE', '/api/v1/users/:id', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'instance.config');
    if (!actor) return;
    const target = await store.getUser(ctx.params.id!);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    if (target.id === actor.id) return sendError(res, 409, 'ERASE_SELF', 'erase is for the departed - another owner erases you');
    // Erasure meets tamper evidence the classic way: the audit chain keeps
    // its opaque `user:<id>` actors (rewriting them would break the chain and
    // the point of having one), and erasure deletes the id-to-identity
    // MAPPING - the user row - plus the attribution on stored telemetry.
    const owned = (await store.listProjects()).filter((p) => p.ownerId === target.id && !p.archivedAt);
    if (owned.length) {
      return sendError(res, 409, 'ERASE_HAS_PROJECTS',
        `transfer their ${owned.length} active project(s) and inspect erasure-preview for retained references - erasure never silently destroys shared work`);
    }
    const refused = () => sendError(res, 409, 'ERASE_REFERENCED',
      'retained records still reference this account; inspect erasure-preview and resolve their approved lifecycle first. Archiving does not remove references. No identity or telemetry was changed.');
    if (Object.values((await store.previewUserErasure(target.id)).references).some((count) => count > 0)) return refused();
    // Unfinished uploads are nobody's shared work: they go (parts, then rows)
    // so their users FK does not block the erasure. Ready files block above.
    // Scoped uploads have no FK to block on, so any left behind refuse here.
    await removeUploadsBy(store, blobs, target.id);
    if (!(await removeUploadsOwnedBy(store, blobs, `user:${target.id}`)).complete) {
      return sendError(res, 409, 'ERASE_UPLOADS_REMAIN',
        'some of their uploads are still there, probably because they are still uploading; run the erasure again. No identity or telemetry was changed.');
    }
    const result = await store.eraseUserAccount(target.id);
    if (result.status === 'referenced') return refused();
    if (result.status === 'not-found') return sendError(res, 404, 'NOT_FOUND', 'no such user');
    const { scrubbed } = result;
    await audit(`user:${actor.id}`, 'user.erase', `user:${target.id}`, { scrubbed });
    sendJson(res, 200, { ok: true, scrubbed, scope: 'account-identity-and-telemetry-attribution', completePersonalDataErasure: false });
  });

  router.add('GET', '/api/v1/links', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const wantAll = ctx.url.searchParams.get('all') === '1';
    if (wantAll && !(await requireAction(req, res, 'link.revoke'))) return;
    const links = wantAll ? await store.listAllLinks() : await store.listLinksBy(user.id);
    const now = Math.floor(Date.now() / 1000);
    sendJson(res, 200, {
      links: links.filter(l => l.kind !== 'project-invite').map((l) => ({
        id: l.id, kind: l.kind, target: l.target, createdBy: l.createdBy, createdAt: l.createdAt,
        url: `${config.instance.baseUrl}${linkPath(l, secrets.link)}`,
        expiresAt: new Date(l.exp * 1000).toISOString(), protected: Boolean(l.pwHash),
        status: l.revokedAt ? 'revoked' : l.exp <= now ? 'expired' : 'live',
      })),
    });
  });

  // Wire shape for one user - the People-view row. Splits effective `groups`
  // into its idp/local sources so the console can render the (read-only) mirror
  // distinctly from the editable local set.
  // Telemetry consent is deliberately ABSENT here (plans/09 §2a): opting out
  // must not be conspicuous, so a person's consent state is visible to that
  // person alone (org-config `telemetry.consented`) - never a directory
  // column, a filter, or anything an admin can enumerate.
  const userWire = (u: UserRecord) => ({
    id: u.id, email: u.email, name: displayName(u),
    title: u.title ?? null, groups: u.groups, idpGroups: u.idpGroups, localGroups: u.localGroups, role: u.role,
    lastSeenAt: u.lastSeenAt, disabled: Boolean(u.disabledAt),
  });

  const USER_SORTS = ['name', 'email', 'role', 'lastSeen'] as const;
  const STATUS_FILTERS = ['active', 'disabled'] as const;

  router.add('GET', '/api/v1/users', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    if (!['admin', 'owner'].includes(user.role)) return sendError(res, 403, 'FORBIDDEN', 'admin role required');
    const qp = ctx.url.searchParams;
    const page = Math.max(1, Math.floor(Number(qp.get('page') ?? 1)) || 1);
    const pageSize = Math.min(200, Math.max(1, Math.floor(Number(qp.get('pageSize') ?? 50)) || 50));
    const sortRaw = qp.get('sort');
    const dirRaw = qp.get('dir');
    const statusRaw = qp.get('status');
    const prefixRaw = qp.get('prefix')?.trim().toLowerCase() ?? '';
    const opts: import('../../store/types.ts').ListUsersPageOpts = {
      ...(qp.get('q')?.trim() ? { q: qp.get('q')!.trim() } : {}),
      ...(/^[a-z#]$/.test(prefixRaw) ? { prefix: prefixRaw } : {}),
      ...(qp.get('role')?.trim() ? { role: qp.get('role')!.trim() } : {}),
      ...(qp.get('group')?.trim() ? { group: qp.get('group')!.trim() } : {}),
      ...(STATUS_FILTERS.includes(statusRaw as never) ? { status: statusRaw as 'active' | 'disabled' } : {}),
      ...(USER_SORTS.includes(sortRaw as never) ? { sort: sortRaw as typeof USER_SORTS[number] } : {}),
      ...(dirRaw === 'asc' || dirRaw === 'desc' ? { dir: dirRaw } : {}),
      limit: pageSize,
      offset: (page - 1) * pageSize,
    };
    const { rows, total } = await store.listUsersPage(opts);
    sendJson(res, 200, { users: rows.map(userWire), total, page, pageSize });
  });

  // One user by id - backs the activity feed's "focus this person" deep link
  // (#/users?focus=<id>) so a row can open straight into a user's detail.
  router.add('GET', '/api/v1/users/:id', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    if (!['admin', 'owner'].includes(user.role)) return sendError(res, 403, 'FORBIDDEN', 'admin role required');
    const target = (await store.listUsers()).find((u) => u.id === ctx.params.id);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    sendJson(res, 200, userWire(target));
  });

  // ── groups: IdP mirror (read-only) + local registry (console-editable) ─────
  // Same admin surface as grants (grant.edit). IdP groups are discovered from
  // users' idpGroups; local groups come from the registry. memberCount is
  // effective membership (idp ∪ local), i.e. how many users the group reaches.
  const LOCAL_GROUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

  router.add('GET', '/api/v1/groups', async (req, res) => {
    if (!(await requireAction(req, res, 'grant.edit'))) return;
    const [users, localDefs] = [await store.listUsers(), await store.listLocalGroups()];
    const memberCount = (name: string): number => users.filter((u) => u.groups.includes(name)).length;
    const localNames = new Set(localDefs.map((g) => g.name));
    const idpNames = new Set<string>();
    for (const u of users) for (const g of u.idpGroups) idpNames.add(g);
    const groups: Array<{ name: string; source: 'idp' | 'local'; description?: string; memberCount: number }> = [];
    for (const g of localDefs) {
      groups.push({ name: g.name, source: 'local', ...(g.description ? { description: g.description } : {}), memberCount: memberCount(g.name) });
    }
    for (const name of [...idpNames].sort()) {
      if (!localNames.has(name)) groups.push({ name, source: 'idp', memberCount: memberCount(name) });
    }
    sendJson(res, 200, { groups });
  });

  router.add('POST', '/api/v1/groups', async (req, res) => {
    const user = await requireAction(req, res, 'grant.edit');
    if (!user) return;
    const body = (await readJson(req)) as { name?: string; description?: string } | null;
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!LOCAL_GROUP_NAME.test(name)) return sendError(res, 400, 'INVALID_INPUT', 'name must be a slug (letters, digits, . _ -), ≤64 chars');
    // Partner programme groups and the partner marker are made by the programme
    // routes only, so no other group can be mistaken for one (plans/82 M1).
    if (reservedGroupName(name)) return sendError(res, 400, 'RESERVED_GROUP', 'programme groups and the partner group are made in Partner programmes');
    if ((await store.listLocalGroups()).some((g) => g.name === name)) {
      return sendError(res, 409, 'CONFLICT', 'a local group with this name already exists');
    }
    // A local group must not shadow an IdP group name (the mirror is authoritative).
    if ((await store.listUsers()).some((u) => u.idpGroups.includes(name))) {
      return sendError(res, 409, 'IDP_GROUP_COLLISION', 'an IdP group already carries this name');
    }
    const refusal = await wiring.inviteGroupsRefusal(user, [name], true);
    if (refusal) return sendError(res, refusal.status, refusal.code, refusal.message);
    const group = {
      name,
      ...(typeof body?.description === 'string' && body.description.trim() ? { description: body.description.slice(0, 300) } : {}),
      createdAt: new Date().toISOString(),
    };
    await store.putLocalGroup(group);
    await audit(`user:${user.id}`, 'group.create', `group:${name}`, { source: 'local' });
    sendJson(res, 201, { ...group, source: 'local', memberCount: 0 });
  });

  router.add('DELETE', '/api/v1/groups/:name', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'grant.edit');
    if (!user) return;
    const name = ctx.params.name as string;
    if (!(await store.listLocalGroups()).some((g) => g.name === name)) {
      return sendError(res, 404, 'NOT_FOUND', 'no such local group');
    }
    // A programme group goes with its programme; removing the partner group
    // here would make every former partner an internal account at once.
    if (reservedGroupName(name)) return sendError(res, 400, 'RESERVED_GROUP', 'delete the programme in Partner programmes, or remove the partner group from one person in People');
    const refusal = await wiring.inviteGroupsRefusal(user, [name]);
    if (refusal) return sendError(res, refusal.status, refusal.code, refusal.message);
    await store.deleteLocalGroup(name); // also strips it from every user's localGroups
    await audit(`user:${user.id}`, 'group.delete', `group:${name}`, { source: 'local' });
    sendJson(res, 200, { ok: true });
  });

  // Set a user's LOCAL groups (never idpGroups). Each must exist in the registry;
  // the store recomputes the effective union + role.
  router.add('PUT', '/api/v1/users/:id/local-groups', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'grant.edit');
    if (!actor) return;
    const body = (await readJson(req)) as { groups?: unknown } | null;
    if (!Array.isArray(body?.groups) || !body.groups.every((g): g is string => typeof g === 'string')) {
      return sendError(res, 400, 'INVALID_INPUT', 'groups must be an array of strings');
    }
    const wanted = [...new Set(body.groups.map((g) => g.trim()).filter(Boolean))];
    const registry = new Set((await store.listLocalGroups()).map((g) => g.name));
    const unknown = wanted.filter((g) => !registry.has(g));
    if (unknown.length) return sendError(res, 400, 'UNKNOWN_GROUP', `not local groups: ${unknown.join(', ')}`);
    const target = await store.getUser(ctx.params.id as string);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    if (target.role === 'owner' && actor.role !== 'owner') return sendError(res, 403, 'OWNER_ONLY', 'only an owner can change an owner account');
    const refusal = await wiring.inviteGroupsRefusal(actor, wanted);
    if (refusal) return sendError(res, refusal.status, refusal.code, refusal.message);
    const outcome = await withPolicyLock(store, async () => {
      const [users, grants] = await Promise.all([store.listUsers(), store.listGrants()]);
      const freshTarget = users.find((u) => u.id === target.id) ?? target;
      const lockout = assessLocalGroupsLockout(actor, freshTarget, wanted, users, grants, config.idp.roleGroups);
      if (lockout.selfLockoutRisk) {
        return { error: { code: 'SELF_LOCKOUT_REFUSED', message: lockout.riskReasons[0] ?? 'Refused: this group change would remove your own administrative access.' } };
      }
      if (lockout.lastAdminRisk) {
        return { error: { code: 'LAST_ADMIN_REFUSED', message: lockout.riskReasons[0] ?? 'Refused: this group change would leave zero active administrators.' } };
      }
      const next = await store.setLocalGroups(freshTarget.id, wanted);
      return { updated: next };
    });
    if ('error' in outcome && outcome.error) {
      return sendError(res, 409, outcome.error.code, outcome.error.message);
    }
    const updated = outcome.updated;
    if (!updated) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    await audit(`user:${actor.id}`, 'user.local-groups', `user:${updated.id}`, { localGroups: updated.localGroups });
    sendJson(res, 200, userWire(updated));
  });

  // Instant lockout (plans/02 §5): set/clear disabledAt. An owner can only be
  // disabled by another owner.
  router.add('POST', '/api/v1/users/:id/disabled', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'grant.edit');
    if (!actor) return;
    const body = (await readJson(req)) as { disabled?: unknown } | null;
    if (typeof body?.disabled !== 'boolean') return sendError(res, 400, 'INVALID_INPUT', 'disabled must be a boolean');
    const target = (await store.listUsers()).find((u) => u.id === ctx.params.id);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    if (target.role === 'owner' && actor.role !== 'owner') {
      return sendError(res, 403, 'OWNER_ONLY', 'only an owner can disable an owner');
    }
    const updated = await store.setUserDisabled(target.id, body.disabled ? new Date().toISOString() : null);
    if (!updated) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    // Outstanding password links for the person go too, so re-enabling them
    // later does not bring an old link back to life.
    let linksRevoked = 0;
    if (body.disabled && passwordIdp) {
      for (const email of await passwordEmailsOf(updated)) linksRevoked += await store.revokePasswordLinks(email);
    }
    await audit(`user:${actor.id}`, body.disabled ? 'user.disable' : 'user.enable', `user:${updated.id}`, linksRevoked ? { passwordLinksRevoked: linksRevoked } : undefined);
    sendJson(res, 200, userWire(updated));
  });

  // Pre-expiry revocation ("sign out everywhere"): bump the user's session
  // epoch so every token minted before now is refused on its next request.
  // Same guard as disable - an owner's sessions are owner-only to revoke.
  router.add('POST', '/api/v1/users/:id/revoke-sessions', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'grant.edit');
    if (!actor) return;
    const target = (await store.listUsers()).find((u) => u.id === ctx.params.id);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    if (target.role === 'owner' && actor.role !== 'owner') {
      return sendError(res, 403, 'OWNER_ONLY', "only an owner can revoke an owner's sessions");
    }
    const updated = await store.bumpSessionEpoch(target.id);
    if (!updated) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    await audit(`user:${actor.id}`, 'user.sessions.revoked', `user:${updated.id}`);
    sendJson(res, 200, userWire(updated));
  });

  // "Sign out on all devices" (plans/75 G18): the same epoch bump, for the
  // person's own sessions, from any of them. A lost phone or a shared computer
  // is signed out on its next request, and so is this browser, whose cookie is
  // cleared here as logout clears it. Only a signed-in person's own cookie
  // reaches it: a service token or an agent acting for someone has no session
  // of theirs to end. Five an hour per person, since each one also signs out
  // every app and device the person uses.
  const revokeOwnSessionsQuota = createWindowQuota(5, 3_600_000);
  router.add('POST', '/api/v1/me/revoke-sessions', async (req, res) => {
    const me = agentRequests.principal(req) ? null : await resolveMember(store, req.headers.cookie, sessionVerify);
    if (!me) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    if (!revokeOwnSessionsQuota.take(me.id)) {
      res.setHeader('retry-after', '3600');
      return sendError(res, 429, 'RATE_LIMITED', 'you signed out on all devices several times this hour; try again later');
    }
    const updated = await store.bumpSessionEpoch(me.id);
    if (!updated) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    await audit(`user:${me.id}`, 'user.sessions.revoked', `user:${me.id}`, { self: true });
    res.writeHead(204, { 'cache-control': 'no-store', 'set-cookie': [clearCookie(SESSION_COOKIE, secure), clearCookie(GUEST_COOKIE, secure)] });
    res.end();
  });

  // ── linked sign-ins (plans/74, "One person, many sign-ins") ───────────────
  // A person lists and removes their own; an admin or owner does the same for
  // anyone from the console. A sign-in is addressed by idp plus subjectHash
  // (iam/identities.ts), so a raw IdP subject never leaves the server. The
  // sign-in an account was created with, and the last one, stay.
  /** The addresses a person's password could be under: the account's own,
   *  and those of its password sign-ins. */
  const passwordEmailsOf = async (user: UserRecord, rows?: Array<{ idp: string; email?: string }>): Promise<string[]> => {
    const all = rows ?? await store.listIdentities(user.id);
    return [...new Set([user.email, ...all.filter((r) => r.idp === passwordIdp?.id).map((r) => r.email ?? '')]
      .map((e) => normaliseEmail(e)).filter(Boolean))];
  };
  /** The password this person signs in with (the first address that holds
   *  one), or null. */
  const heldPassword = async (user: UserRecord, rows: Array<{ idp: string; email?: string }>) => {
    for (const e of await passwordEmailsOf(user, rows)) {
      const cred = await store.getPasswordCredential(e);
      if (cred) return cred;
    }
    return null;
  };
  const identitiesOf = async (user: UserRecord) => {
    const all = await store.listIdentities(user.id);
    return { all, wire: all.map((r) => identityWire(r, user, all, idpLabel(r.idp))) };
  };
  /** A fresh session cookie for a person whose own action just ended every
   *  session of theirs, so the browser they acted from stays signed in. It
   *  continues the chain of the cookie the request carried (plans/75 RENEW):
   *  the same `authAt` and sign-in time, cut at `authAt + sessionMaxHours`,
   *  because removing a sign-in is not a sign-in. Null, and the person signs
   *  in again, when the request carried no session cookie of theirs or the
   *  chain has reached its cap. */
  const stayingSignedIn = (req: IncomingMessage, user: UserRecord): string | null => {
    const held = readMemberSession(req.headers.cookie, sessionVerify);
    if (!held || held.user.sub !== user.sub) return null;
    const authAt = sessionChainStart(held, sessionTtlSec);
    const ttl = chainTtlSec(authAt, { ttlSec: sessionTtlSec, maxSec: sessionMaxSec });
    if (ttl <= 0) return null;
    return mintSessionCookie({
      sub: user.sub, email: user.email, groups: user.groups, role: user.role,
      name: displayName(user), epoch: user.sessionEpoch, authAt,
      revocationId: held.user.revocationId,
      ...(held.user.authenticatedAt !== undefined ? { authenticatedAt: held.user.authenticatedAt } : {}),
      ...(held.user.oidc ? { oidc: held.user.oidc } : {}),
      ...(held.user.standingUntil !== undefined ? { standingUntil: held.user.standingUntil } : {}),
    }, secrets.session, secure, ttl);
  };
  /** Removes one sign-in, or answers why not. Returns the account as it
   *  stands after the removal, or null when an error was sent; the caller
   *  sends the 204.
   *
   *  Every session carries the account's own sub, so one minted through the
   *  removed sign-in looks like any other. Removing a sign-in is how a wrong
   *  or compromised one is put out, so the account's session epoch moves
   *  and every session it holds ends; the self route then hands the person
   *  a fresh one. */
  const unlinkFor = async (
    res: ServerResponse, actor: UserRecord, target: UserRecord, idp: string, hash: string, by: 'self' | 'admin',
  ): Promise<UserRecord | null> => {
    const all = await store.listIdentities(target.id);
    const row = all.find((r) => r.idp === idp && subjectHash(r.identitySub) === hash);
    if (!row) { sendError(res, 404, 'NOT_FOUND', 'no such sign-in on this account'); return null; }
    const block = unlinkBlock(row, target, all);
    if (block === 'account') {
      sendError(res, 409, 'ACCOUNT_SIGN_IN', 'this is the sign-in the account was created with, so it stays'); return null;
    }
    if (block === 'last') { sendError(res, 409, 'LAST_SIGN_IN', 'an account keeps at least one sign-in'); return null; }
    if (!(await store.unlinkIdentity(target.id, row.identitySub))) {
      sendError(res, 404, 'NOT_FOUND', 'no such sign-in on this account'); return null;
    }
    const after = (await store.bumpSessionEpoch(target.id)) ?? target;
    await audit(`user:${actor.id}`, 'identity.unlink', `user:${target.id}`, {
      by, idp: row.idp, ...(row.email ? { email: row.email } : {}), sessionsRevoked: true,
    });
    // A password sign-in is its credential: removing the row alone would let
    // the same password link straight back in by email on its next use.
    if (row.identitySub.startsWith('password:')) {
      const removed = await store.deletePasswordCredential(row.identitySub.slice('password:'.length));
      if (removed) await audit(`user:${actor.id}`, 'auth.password.remove', `user:${target.id}`, { by, email: removed.email });
    }
    return after;
  };

  router.add('GET', '/api/v1/me/identities', async (req, res) => {
    const me = await memberOf(req);
    if (!me) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    sendJson(res, 200, {
      identities: (await identitiesOf(me)).wire,
      // The sign-ins this instance offers, so a profile can say "Add GitHub".
      // A password sign-in comes from a link an admin issues, so it is not offered.
      available: idpProviders().filter((p) => p.kind !== 'password')
        .map((p) => ({ id: p.id, name: p.name, kind: p.kind, linkPath: `/api/auth/link?idp=${encodeURIComponent(p.id)}` })),
    }, { 'cache-control': 'no-store' });
  });

  router.add('DELETE', '/api/v1/me/identities/:idp/:subjectHash', async (req, res, ctx) => {
    const me = await memberOf(req);
    if (!me) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const after = await unlinkFor(res, me, me, ctx.params.idp as string, ctx.params.subjectHash as string, 'self');
    if (!after) return;
    const staying = stayingSignedIn(req, after);
    res.writeHead(204, staying ? { 'set-cookie': staying } : {});
    res.end();
  });

  router.add('GET', '/api/v1/users/:id/identities', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    if (!['admin', 'owner'].includes(user.role)) return sendError(res, 403, 'FORBIDDEN', 'admin role required');
    const target = await store.getUser(ctx.params.id as string);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    const { all, wire } = await identitiesOf(target);
    // With email and password sign-in on: whether this person has a password,
    // and the address a new sign-in link would be for (the one holding the
    // password, else the account's own).
    let password: { set: boolean; email: string; lockedUntil?: string } | undefined;
    if (passwordIdp) {
      const held = await heldPassword(target, all);
      const lockedUntil = held?.lockedUntil && Date.parse(held.lockedUntil) > Date.now() ? held.lockedUntil : undefined;
      password = { set: !!held, email: held?.email ?? normaliseEmail(target.email), ...(lockedUntil ? { lockedUntil } : {}) };
    }
    sendJson(res, 200, { identities: wire, ...(password ? { password } : {}) }, { 'cache-control': 'no-store' });
  });

  // Unlock a password that too many wrong guesses locked (plans/74). The
  // same guard as disable: an owner's is owner-only. Anyone can lock an
  // address by guessing at it, so this hands the person their way back
  // without making them choose a new password.
  router.add('POST', '/api/v1/users/:id/password/unlock', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'grant.edit');
    if (!actor) return;
    if (!passwordIdp) return sendError(res, 404, 'NO_PASSWORD_SIGN_IN', 'email and password sign-in is not configured on this instance');
    const target = await store.getUser(ctx.params.id as string);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    if (target.role === 'owner' && actor.role !== 'owner') {
      return sendError(res, 403, 'OWNER_ONLY', "only an owner can unlock an owner's password");
    }
    const held = await heldPassword(target, await store.listIdentities(target.id));
    if (!held) return sendError(res, 404, 'NO_PASSWORD', 'this person has no password');
    await store.clearPasswordFailures(held.email);
    await audit(`user:${actor.id}`, 'auth.password.unlock', `user:${target.id}`, { email: held.email });
    res.writeHead(204); res.end();
  });

  // The same guard as disable: an owner's sign-ins are owner-only to change.
  router.add('DELETE', '/api/v1/users/:id/identities/:idp/:subjectHash', async (req, res, ctx) => {
    const actor = await requireAction(req, res, 'grant.edit');
    if (!actor) return;
    const target = await store.getUser(ctx.params.id as string);
    if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user');
    if (target.role === 'owner' && actor.role !== 'owner') {
      return sendError(res, 403, 'OWNER_ONLY', "only an owner can remove an owner's sign-ins");
    }
    const after = await unlinkFor(res, actor, target, ctx.params.idp as string, ctx.params.subjectHash as string, 'admin');
    if (!after) return;
    const staying = after.id === actor.id ? stayingSignedIn(req, after) : null;
    res.writeHead(204, staying ? { 'set-cookie': staying } : {}); res.end();
  });
  return { LOCAL_GROUP_NAME };
}
