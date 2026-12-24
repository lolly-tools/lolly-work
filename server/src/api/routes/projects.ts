/** Projects and their sessions. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { projectListing, registerShareRoutes } from '../../access/share-routes.ts';
import { createAgentEventsHub } from '../../agents/events-hub.ts';
import { createWorkspacePresenceRegistry, fenceWorkspacePeersForRecipient } from '../../agents/presence-bridge.ts';
import { createProjectRequests } from '../../agents/project-requests.ts';
import { registerAgentRoutes } from '../../agents/routes.ts';
import type { AuditEvent, AuditEventBody } from '../../audit/chain.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { registerSocialRoutes } from '../../comments/social-routes.ts';
import { type InstanceConfig, type Secrets, linkKeys } from '../../config/instance.ts';
import { randomId } from '../../lib/crypto.ts';
import { resolveFeatureFlags } from '../../policy/feature-flags.ts';
import { registerProjectFileRoutes } from '../../projects/file-routes.ts';
import { registerProjectFolderRoutes } from '../../projects/folder-routes.ts';
import { nameWithoutEmail, shareMessageId } from '../../projects/sharing.ts';
import { registerProjectTransferInventoryRoutes } from '../../projects/transfer-inventory.ts';
import { type Grant, type Role, evaluate } from '../../rbac/evaluate.ts';
import { type ProjectAccess, accessAtLeast, effectiveProjectAccess } from '../../rbac/project-access.ts';
import { createRenderFileReader } from '../../render/read-ticket.ts';
import type {
  ApiTokenRecord, ProjectRecord, ProjectSessionStats, SessionRecord, SessionRevisionCommit, SessionSummary,
  SessionVersionContributor, Store, UserRecord,
} from '../../store/types.ts';
import { registerFileRoutes } from '../../uploads/file-routes.ts';
import { registerUploadRoutes } from '../../uploads/routes.ts';
import type { AppDeps } from '../app.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import { sendCollabActive } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface ProjectRoutesWiring {
  readonly store: Store;
  readonly router: ReturnType<typeof createRouter>;
  readonly config: InstanceConfig;
  readonly blobs: BlobStore;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly presentedServiceToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | false | null>;
  readonly agentRequests: ReturnType<typeof createProjectRequests>;
  readonly deps: AppDeps;
  readonly secrets: Secrets;
  readonly revisionActor: (req: IncomingMessage, user: UserRecord) => string;
  readonly saveContributor: (actor: string, user: UserRecord) => SessionVersionContributor;
  readonly auditBody: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => AuditEventBody;
  readonly projectGate: (req: IncomingMessage, res: ServerResponse, projectId: string, min: ProjectAccess) => Promise<{ user: UserRecord; project: ProjectRecord; access: ProjectAccess; grants: Grant[]; } | null>;
  readonly closeMemberInvitations: (project: ProjectRecord, member: UserRecord, principal: string) => Promise<void>;
}

export function registerProjectRoutes(wiring: ProjectRoutesWiring) {
  const { store, router, config, blobs, memberOf, requireAction, audit, linkVerify, serviceAccountOf, presentedServiceToken, agentRequests, deps, secrets, revisionActor, saveContributor, auditBody } = wiring;

  // ── projects + sessions (plans/08: shared workspaces) ─────────────────────
  // Member-only throughout (guests never reach these - memberOf yields null →
  // 401). A project is a folder over sessions; visibility gates WHICH projects a
  // caller sees, RBAC grants gate WHAT they may do.
  // `canSeeProject` now lives in ../rbac/project-access.ts - the collab ws
  // gateway gates a room join on the same function this route gates a read on.

  const normalizeVisibility = (v: unknown): ProjectRecord['visibility'] => {
    if (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray((v as { groups?: unknown }).groups)) {
      const groups = ((v as { groups: unknown[] }).groups)
        .filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
        .map((g) => g.trim());
      if (groups.length) return { groups: [...new Set(groups)] };
    }
    return 'private';
  };

  const labelOf = (s: Pick<SessionRecord, 'meta'>): string | null =>
    typeof s.meta?.label === 'string' ? s.meta.label : null;
  const asObject = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
  // A session body carries a whole tool document (a large Design document runs
  // past the router's 512 KiB default), so the two routes that write one read
  // up to 4 MiB. That stays under the 4.5 MB request limit Vercel functions
  // enforce, so the 413 comes from here with a JSON body rather than from the
  // platform. Every other route keeps the default.
  const SESSION_BODY_MAX_BYTES = 4 * 1024 * 1024;

  // Counts come from `projectSessionStats`, which never reads a session's
  // inputs: with documents up to 4 MiB each, loading every live session in the
  // instance to count them made each listing as heavy as all stored work.
  //
  // Activity (plans/74 "Collaborate tonight"): a row's `updatedAt` is the
  // newest of the project's own last change (rename, visibility, archive) and
  // its newest session save, and `updatedByName` names whoever made it. Names
  // come from one `getUsersByIds` read per listing (`namesFor`), never one
  // read per row.
  const projectActivity = (p: ProjectRecord, stats: ProjectSessionStats[]) => {
    const mine = stats.find((s) => s.projectId === p.id);
    const changed = !!p.updatedAt && p.updatedAt > p.createdAt;
    let updatedAt = changed ? p.updatedAt as string : p.createdAt;
    let updatedBy: string | null = changed ? p.updatedBy ?? null : null;
    if (mine && mine.updatedAt > updatedAt) { updatedAt = mine.updatedAt; updatedBy = mine.updatedBy ?? null; }
    return { mine, updatedAt, updatedBy };
  };
  const namesFor = async (ids: Iterable<string | null | undefined>): Promise<Map<string, string>> => {
    const wanted = [...new Set([...ids].filter((id): id is string => typeof id === 'string' && id.length > 0))];
    if (!wanted.length) return new Map();
    // Any viewer of the project reads these, so never a name that falls back to an email.
    return new Map((await store.getUsersByIds(wanted)).map((u) => [u.id, nameWithoutEmail(u)]));
  };
  const projectRow = (p: ProjectRecord, stats: ProjectSessionStats[], myRole?: ProjectAccess, names = new Map<string, string>()) => {
    const { mine, updatedAt, updatedBy } = projectActivity(p, stats);
    return {
      id: p.id, name: p.name, visibility: p.visibility, ownerId: p.ownerId,
      sessionCount: mine?.count ?? 0, createdAt: p.createdAt, updatedAt,
      updatedByName: updatedBy ? names.get(updatedBy) ?? null : null,
      ...(myRole && myRole !== 'none' ? { myRole } : {}),
      ...(p.archivedAt ? { archivedAt: p.archivedAt } : {}),
    };
  };
  const sessionListRow = (s: SessionSummary, names = new Map<string, string>()) => ({
    id: s.id, toolId: s.toolId, toolVersion: s.toolVersion, label: labelOf(s),
    meta: s.meta, rev: s.rev, updatedBy: s.updatedBy, updatedAt: s.updatedAt,
    updatedByName: names.get(s.updatedBy) ?? null,
  });
  /** The caller's level on a project (rbac/project-access.ts): their
   *  membership row, group visibility, role and the `project.manage` lift.
   *  Every project and session route asks this one function. */
  const projectAccessOf = async (user: UserRecord, project: ProjectRecord, grants?: Grant[]): Promise<ProjectAccess> =>
    effectiveProjectAccess(user, project, await store.getProjectMember(project.id, user.id), grants ?? await store.listGrants());
  /** 403 for a caller below `min`: one message for "cannot see" (no level at
   *  all) and a READ_ONLY code for a viewer asked to write, so the shell can
   *  say which. Returns false having answered. */
  const projectAllows = (res: ServerResponse, access: ProjectAccess, min: ProjectAccess, what: string): boolean => {
    if (accessAtLeast(access, min)) return true;
    if (access === 'none') sendError(res, 403, 'FORBIDDEN', `you cannot see this ${what}`);
    else if (min === 'editor') sendError(res, 403, 'READ_ONLY', `you can view this ${what} but not change it`);
    else sendError(res, 403, 'FORBIDDEN', `you need to manage this project to do that`);
    return false;
  };
  const sessionFull = (s: SessionRecord) => ({
    id: s.id, projectId: s.projectId, toolId: s.toolId, toolVersion: s.toolVersion,
    inputs: s.inputs, meta: s.meta, label: labelOf(s), rev: s.rev,
    createdBy: s.createdBy, updatedBy: s.updatedBy, updatedAt: s.updatedAt,
    ...(s.deletedAt ? { deletedAt: s.deletedAt } : {}),
  });

  registerProjectFileRoutes(router, { config, store, blobs, memberOf, requireAction, projectAccessOf, audit, renderFileReader: createRenderFileReader({ secret: linkVerify, store, projectAccessOf }) });
  registerUploadRoutes(router, { config, store, blobs, memberOf, serviceAccountOf, audit, scopedToken: async (req) => { const token = await presentedServiceToken(req); return !!(token && token.record.scopes); } });
  registerFileRoutes(router, { config, store, blobs, memberOf, serviceAccountOf, delegated: (req) => !!agentRequests.principal(req), audit });
  registerProjectFolderRoutes(router, { store, memberOf, requireAction, projectAccessOf, audit });
  registerProjectTransferInventoryRoutes(router, { store, memberOf, requireAction, projectAccessOf, delegated: req => !!agentRequests.principal(req) });
  registerShareRoutes(router, { config, store, memberOf, requireAction, projectAccessOf, audit });
  const workspacePresence = deps.workspacePresence ?? createWorkspacePresenceRegistry();
  const agentEventsHub = deps.agentEventsHub ?? createAgentEventsHub();
  const socialService = registerSocialRoutes(router, {
    config,
    store,
    secrets,
    presence: workspacePresence,
    eventsHub: agentEventsHub,
    liveCollab: deps.liveCollab,
    projectPresence: deps.projectPresence,
    roomEvents: deps.roomEvents,
    memberOf,
    audit,
  });
  registerAgentRoutes(router, { store, config, secrets, blobs, memberOf, projectAccessOf, audit, origin: config.instance.baseUrl, rooms: deps.agentRooms, projectRequest: agentRequests.run,
    social: socialService, presence: workspacePresence, eventsHub: agentEventsHub,
    delegated: (req) => !!agentRequests.principal(req), routes: () => router.descriptions(),
    accountRequest: agentRequests.answer, durableRenders: !!deps.onRenderRunner,
    flagOn: async (id) => resolveFeatureFlags(await store.listFlagGovernance())[id]?.default === true });

  router.add('GET', '/api/v1/projects/:id/presence', async (req, res, ctx) => {
    const gate = await wiring.projectGate(req, res, ctx.params.id as string, 'viewer');
    if (!gate) return;
    const live = deps.projectPresence?.(gate.project.id) ?? [];
    const sessionsById = new Map<string, import('../../collab/rooms.ts').SessionPresenceSnapshot>();
    const principal = { userId: gate.user.id, groups: gate.user.groups, role: gate.user.role as Role };
    for (let i = 0; i < Math.min(live.length, 500); i += 8) {
      const rows = await Promise.all(live.slice(i, Math.min(i + 8, 500)).map(async row => {
        const session = await store.getSession(row.sessionId);
        if (!session || session.deletedAt || session.projectId !== gate.project.id || !evaluate(principal, 'session.view', [`session:${session.id}`, `project:${gate.project.id}`, '*'], gate.grants)) return null;
        return row;
      }));
      for (const row of rows) {
        if (row) sessionsById.set(row.sessionId, { sessionId: row.sessionId, peers: [...row.peers] });
      }
    }
    const peers = await fenceWorkspacePeersForRecipient({
      store,
      recipient: gate.user,
      presence: workspacePresence,
      projectPresence: deps.projectPresence,
      projectFilter: gate.project.id,
    });
    for (const peer of peers) {
      if (peer.kind !== 'agent' || peer.browse?.open?.kind !== 'session') continue;
      const sid = peer.browse.open.id;
      const entry = sessionsById.get(sid) ?? { sessionId: sid, peers: [] };
      if (!entry.peers.some((p) => p.id === peer.id || `agent:${p.id}` === peer.id)) {
        entry.peers.push({
          id: peer.id,
          name: peer.name,
          color: peer.color,
          away: false,
          role: peer.browse.open.mode === 'edit' ? 'writer' : 'observer',
          kind: 'agent',
        });
      }
      sessionsById.set(sid, entry);
    }
    const sessions = [...sessionsById.values()];
    sendJson(res, 200, { available: !!deps.projectPresence || deps.liveCollab !== false, updatedAt: new Date().toISOString(), sessions, peers, truncated: live.length > 500 }, { 'cache-control': 'private, no-store' });
  });

  // GET /projects - projects visible to the caller (own + team by group; admins all).
  // Archived projects are left out unless `?archived=1`: the shell's team
  // projects list and save picker want live work only, while the console's
  // Projects view asks for everything so an archived project can be found and
  // restored.
  router.add('GET', '/api/v1/projects', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const includeArchived = ctx.url.searchParams.get('archived') === '1';
    const [all, stats, memberships, grants, states] = await Promise.all([
      store.listProjects(), store.projectSessionStats(), store.listUserProjectMemberships(user.id), store.listGrants(),
      store.listProjectUserState(user.id),
    ]);
    const mine = new Map(memberships.map((m) => [m.projectId, m]));
    const own = new Map(states.map((s) => [s.projectId, s]));
    const visible = all
      .map((p) => ({ p, role: effectiveProjectAccess(user, p, mine.get(p.id) ?? null, grants) }))
      .filter(({ p, role }) => role !== 'none' && (includeArchived || !p.archivedAt));
    const names = await namesFor(visible.map(({ p }) => projectActivity(p, stats).updatedBy));
    // `via`, `listed` and `lastOpenedAt` let the shell keep a project shared with
    // everyone out of a person's list until they choose it (lolly plan 299).
    sendJson(res, 200, { projects: visible.map(({ p, role }) => ({
      ...projectRow(p, stats, role, names), ...projectListing(user, p, mine.get(p.id) ?? null, own.get(p.id)),
    })) });
  });

  router.add('POST', '/api/v1/projects', async (req, res) => {
    const user = await requireAction(req, res, 'project.create');
    if (!user) return;
    const body = (await readJson(req)) as { name?: string; visibility?: unknown } | null;
    if (!body?.name || typeof body.name !== 'string' || !body.name.trim()) {
      return sendError(res, 400, 'INVALID_INPUT', 'name required');
    }
    const project: ProjectRecord = {
      id: `prj_${randomId(8)}`,
      name: body.name.slice(0, 200),
      visibility: normalizeVisibility(body.visibility),
      ownerId: user.id,
      createdAt: new Date().toISOString(),
    };
    await store.putProject(project);
    await audit(`user:${user.id}`, 'project.create', `project:${project.id}`, { visibility: project.visibility });
    sendJson(res, 201, projectRow(project, [], 'owner'));
  });

  router.add('PATCH', '/api/v1/projects/:id', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const project = await store.getProject(ctx.params.id as string);
    if (!project) return sendError(res, 404, 'NOT_FOUND', 'no such project');
    const grants = await store.listGrants();
    // A project manager (membership), the owner, or a holder of project.manage.
    // project.manage keeps working on a project its holder cannot see, as it
    // always did here; `effectiveProjectAccess` only lifts visible ones.
    const holdsManage = evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'project.manage', ['*'], grants);
    const mayManage = holdsManage || accessAtLeast(await projectAccessOf(user, project, grants), 'manager');
    if (!mayManage) return sendError(res, 403, 'FORBIDDEN', 'owner, project manager or project.manage required');
    const body = (await readJson(req)) as { name?: string; visibility?: unknown; archived?: boolean; ownerId?: unknown } | null;
    const next: ProjectRecord = { ...project, updatedAt: new Date().toISOString(), updatedBy: user.id };
    if (typeof body?.name === 'string' && body.name.trim()) next.name = body.name.slice(0, 200);
    if (body?.visibility !== undefined) {
      next.visibility = normalizeVisibility(body.visibility);
      // A directory group's grant (lolly plan 299) lives only while the group is
      // in visibility, as PUT .../sharing keeps it. Dropping the group here drops
      // its grant, so adding it back later starts at editor, never at a role it
      // held before (manager, say).
      const kept = next.visibility === 'private' ? [] : next.visibility.groups;
      const grants = project.sharing?.groups;
      const live = grants?.filter((g) => g.kind !== 'directory' || kept.includes(g.name));
      if (project.sharing && grants && live && live.length !== grants.length) {
        const sharing = { ...project.sharing };
        if (live.length) sharing.groups = live; else delete sharing.groups;
        if (Object.keys(sharing).length) next.sharing = sharing; else delete next.sharing;
      }
    }
    if (body?.archived === true) next.archivedAt = new Date().toISOString();
    else if (body?.archived === false) delete next.archivedAt;
    // Ownership transfer (plans/36 §1) - the offboarding answer erasure was
    // missing. The new owner must be a real, enabled member: a disabled
    // account cannot receive work, and a service principal owning a project
    // would put shared work behind an automation credential.
    if (body?.ownerId !== undefined) {
      // Handing the project to someone else is the owner's call (or an
      // operator's, through project.manage), not a member manager's.
      if (project.ownerId !== user.id && !holdsManage) {
        return sendError(res, 403, 'FORBIDDEN', 'only the owner or a holder of project.manage can transfer a project');
      }
      if (typeof body.ownerId !== 'string' || !body.ownerId) return sendError(res, 400, 'INVALID_INPUT', 'ownerId must be a user id');
      const target = await store.getUser(body.ownerId);
      if (!target) return sendError(res, 404, 'NOT_FOUND', 'no such user to transfer to');
      if (target.disabledAt) return sendError(res, 409, 'OWNER_DISABLED', 'transfer to an enabled member - this account is disabled');
      if (target.id !== project.ownerId) {
        next.ownerId = target.id;
        await audit(`user:${user.id}`, 'project.transfer', `project:${next.id}`, { from: project.ownerId, to: target.id });
      }
    }
    await store.putProject(next);
    // The new owner is on the project now, so an invitation to it is done.
    // The previous owner stays on it as a Manager (plans/75 G15): handing a
    // project on is not leaving it, and they can still leave or be removed.
    // A disabled previous owner is not kept, so offboarding (disable, then
    // transfer) does not leave a row a later re-enable would bring back.
    if (next.ownerId !== project.ownerId) {
      const owner = await store.getUser(next.ownerId);
      if (owner) await wiring.closeMemberInvitations(next, owner, `user:${user.id}`);
      const previous = await store.getUser(project.ownerId);
      if (previous && !previous.disabledAt) {
        await store.putProjectMember({ projectId: next.id, userId: previous.id, role: 'manager', addedBy: `user:${user.id}`, addedAt: new Date().toISOString() });
        await audit(`user:${user.id}`, 'project.member.add', `project:${next.id}`, { userId: previous.id, role: 'manager', via: 'transfer' });
      }
    }
    await audit(`user:${user.id}`, 'project.update', `project:${next.id}`, {
      visibility: next.visibility, archived: Boolean(next.archivedAt),
    });
    const stats = await store.projectSessionStats(next.id);
    sendJson(res, 200, projectRow(next, stats, await projectAccessOf(user, next, grants),
      await namesFor([projectActivity(next, stats).updatedBy])));
  });

  // GET a project's sessions - list without inputs (cheap); requires visibility.
  router.add('GET', '/api/v1/projects/:id/sessions', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const project = await store.getProject(ctx.params.id as string);
    if (!project) return sendError(res, 404, 'NOT_FOUND', 'no such project');
    const access = await projectAccessOf(user, project);
    if (!projectAllows(res, access, 'viewer', 'project')) return;
    if (user.id && !user.id.startsWith('svc_') && !agentRequests.principal(req)) {
      await store.ackMessage(shareMessageId(project.id, user.id), user.id);
    }
    const sessions = await store.listSessionSummaries(project.id);
    const names = await namesFor(sessions.map((s) => s.updatedBy));
    sendJson(res, 200, {
      project: {
        id: project.id,
        name: project.name,
        myRole: access,
        ...(project.archivedAt ? { archivedAt: project.archivedAt } : {}),
      },
      sessions: sessions.map((s) => sessionListRow(s, names)),
    });
  });

  router.add('POST', '/api/v1/projects/:id/sessions', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'session.create');
    if (!user) return;
    const project = await store.getProject(ctx.params.id as string);
    if (!project) return sendError(res, 404, 'NOT_FOUND', 'no such project');
    if (!projectAllows(res, await projectAccessOf(user, project), 'editor', 'project')) return;
    const body = (await readJson(req, SESSION_BODY_MAX_BYTES)) as {
      toolId?: string; toolVersion?: string; inputs?: unknown; meta?: unknown;
    } | null;
    if (!body?.toolId || typeof body.toolId !== 'string') return sendError(res, 400, 'INVALID_INPUT', 'toolId required');
    const now = new Date().toISOString();
    const session: SessionRecord = {
      id: agentRequests.principal(req)?.creation?.sessionId ?? `ses_${randomId(8)}`,
      projectId: project.id,
      toolId: body.toolId,
      toolVersion: typeof body.toolVersion === 'string' ? body.toolVersion : '',
      inputs: asObject(body.inputs),
      meta: asObject(body.meta),
      createdBy: user.id,
      updatedBy: user.id,
      rev: 1,
      updatedAt: now,
    };
    const creation = agentRequests.principal(req)?.creation;
    if (creation) {
      const result = await store.createAgentSession(session, creation.agentId, creation.requestId, creation.digest);
      if (result === 'conflict') return sendError(res, 409, 'REQUEST_CONFLICT', 'Use a new requestId when changing creation arguments.');
      if (result === 'refused') return sendError(res, 403, 'AGENT_REVOKED', 'This invitation can no longer create sessions.');
      if (result === 'replayed') return sendJson(res, 200, { id: session.id, rev: 1, replayed: true });
    } else await store.putSession(session);
    await audit(`user:${user.id}`, 'session.create', `session:${session.id}`, { projectId: project.id, toolId: session.toolId });
    sendJson(res, 201, { id: session.id, rev: session.rev });
  });

  // GET a full session (with inputs). 410 if tombstoned; 403 if the project is
  // not visible to the caller.
  router.add('GET', '/api/v1/sessions/:id', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const session = await store.getSession(ctx.params.id as string);
    if (!session) return sendError(res, 404, 'NOT_FOUND', 'no such session');
    const project = await store.getProject(session.projectId);
    if (!project) return sendError(res, 403, 'FORBIDDEN', 'you cannot see this session');
    const myRole = await projectAccessOf(user, project);
    if (!projectAllows(res, myRole, 'viewer', 'session')) return;
    if (session.deletedAt) return sendError(res, 410, 'SESSION_DELETED', 'this session was deleted');
    sendJson(res, 200, { ...sessionFull(session), myRole });
  });

  /** The newer version a 409 hands back, with the name of whoever saved it, so the
   *  shell can say "Bea saved a newer version" instead of "Someone". Never an email.
   *  `updatedByYou` says the newer save is the caller's own (another window or
   *  device): the shell only knows its sign-in subject, not this user id, so it
   *  cannot make that comparison itself. */
  const conflictCurrent = async (s: SessionRecord, callerId: string) => ({
    ...sessionFull(s),
    updatedByName: s.updatedBy ? (await namesFor([s.updatedBy])).get(s.updatedBy) ?? null : null,
    updatedByYou: !!s.updatedBy && s.updatedBy === callerId,
  });
  // PUT a session - optimistic CAS on rev. A stale rev ⇒ 409 with the current
  // server session so the client keeps its loser as a local revision (plans §3).
  // While a live room holds the session no rev can be written, so a refusal then
  // is 409 COLLAB_ACTIVE, not a revision conflict, and is not audited as one.
  router.add('PUT', '/api/v1/sessions/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'session.edit');
    if (!user) return;
    const session = await store.getSession(ctx.params.id as string);
    if (!session) return sendError(res, 404, 'NOT_FOUND', 'no such session');
    const project = await store.getProject(session.projectId);
    if (!project) return sendError(res, 403, 'FORBIDDEN', 'you cannot see this session');
    if (!projectAllows(res, await projectAccessOf(user, project), 'editor', 'session')) return;
    if (session.deletedAt) return sendError(res, 410, 'SESSION_DELETED', 'this session was deleted');
    const body = (await readJson(req, SESSION_BODY_MAX_BYTES)) as { inputs?: unknown; meta?: unknown; rev?: number } | null;
    if (typeof body?.rev !== 'number') return sendError(res, 400, 'INVALID_INPUT', 'rev required for optimistic concurrency');
    if (body.rev !== session.rev) {
      if (await store.collabLeaseActive(session.id)) return sendCollabActive(res);
      // Conflicts are counted, not just refused (plans/23 §3.D): their volume on
      // shared projects is the demand instrument for plans/14 §9's collab gate.
      // Ids and revs only - an audit event never carries input values.
      await audit(`user:${user.id}`, 'session.conflict', `session:${session.id}`, { rev: session.rev, sentRev: body.rev, toolId: session.toolId });
      return sendJson(res, 409, { error: { code: 'CONFLICT', message: `session is at rev ${session.rev}, you sent ${body.rev}` }, current: await conflictCurrent(session, user.id) });
    }
    const now = new Date().toISOString();
    const inputs = body.inputs !== undefined ? asObject(body.inputs) : session.inputs;
    const meta = body.meta !== undefined ? asObject(body.meta) : session.meta;
    const next: SessionRecord = { ...session, inputs, meta, rev: session.rev + 1, updatedBy: user.id, updatedAt: now };
    // The rev check above is a courtesy (cheap, and its 409 carries `current`) - 
    // the WRITE must still be a CAS: `readJson` was awaited between check and
    // here, so two writers can both pass the check at the same rev and the
    // second `putSession` would silently discard the first while
    // `session_revisions` (PK `(session_id, rev)`) kept only one of them - the
    // exact hazard `Store.casSession`'s contract names (plans/23 §3.B).
    //
    // A refused CAS on a session that still exists, undeleted, at the rev the
    // caller sent was refused by a room's lease, never by a revision conflict.
    // If the room let go between the CAS and the re-read, the caller's base is
    // still current, so the save is tried once more. Without that, the answer
    // would be "session is at rev 5, you sent 5".
    //
    // The CAS is `commitSessionRevision` (plan 221): the head, its revision, a
    // save version (plan 76 M4, including the save a shell retries after merging
    // a 409; the store skips one that changed nothing) and the configured audit
    // event are written together or not at all.
    const saver = revisionActor(req, user);
    const commit: SessionRevisionCommit = {
      next, expectedRev: body.rev, actor: saver, version: { kind: 'save', contributors: [saveContributor(saver, user)], createdBy: user.id },
      ...(config.policy.activity.auditSessionUpdates
        ? { audit: auditBody(`user:${user.id}`, 'session.update', `session:${next.id}`, { rev: next.rev, projectId: next.projectId, toolId: next.toolId }) } : {}),
    };
    for (let attempt = 1; !(await store.commitSessionRevision(commit)).committed; attempt++) {
      const fresh = await store.getSession(next.id);
      if (!fresh) return sendError(res, 404, 'NOT_FOUND', 'no such session');
      if (fresh.deletedAt) return sendError(res, 410, 'SESSION_DELETED', 'this session was deleted');
      const live = await store.collabLeaseActive(fresh.id);
      if (fresh.rev === body.rev && !live && attempt === 1) continue;
      if (live || fresh.rev === body.rev) return sendCollabActive(res);
      await audit(`user:${user.id}`, 'session.conflict', `session:${fresh.id}`, { rev: fresh.rev, sentRev: body.rev, toolId: fresh.toolId });
      return sendJson(res, 409, { error: { code: 'CONFLICT', message: `session is at rev ${fresh.rev}, you sent ${body.rev}` }, current: await conflictCurrent(fresh, user.id) });
    }
    sendJson(res, 200, sessionFull(next));
  });

  // DELETE a session - tombstone (never hard-delete) so a stale client can't
  // resurrect it. Idempotent: deleting an already-tombstoned session is a no-op 200.
  // Seeing a team project lets a member edit its sessions, but removing one is
  // narrower: the person who created it, the project's owner, or a holder of
  // project.manage. Without this, anyone in the group could delete a
  // colleague's work. Admins and owners pass through project.manage, which
  // their role grants by default, so a deny grant on it holds here exactly as
  // it does on PATCH project. Checked before the idempotent branch so a
  // refused caller gets the same 403 whether or not the session is gone.
  router.add('DELETE', '/api/v1/sessions/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'session.delete');
    if (!user) return;
    const session = await store.getSession(ctx.params.id as string);
    if (!session) return sendError(res, 404, 'NOT_FOUND', 'no such session');
    const project = await store.getProject(session.projectId);
    if (!project) return sendError(res, 403, 'FORBIDDEN', 'you cannot see this session');
    const access = await projectAccessOf(user, project);
    if (!projectAllows(res, access, 'editor', 'session')) return;
    // Manager covers the project's owner, a manager member and a holder of
    // project.manage (`effectiveProjectAccess`).
    const mayDelete = session.createdBy === user.id || accessAtLeast(access, 'manager');
    if (!mayDelete) {
      return sendError(res, 403, 'FORBIDDEN', 'only the session creator, the project owner or a holder of project.manage can delete this session');
    }
    // Sessions have no undelete, so their versions go in the same request
    // (plan 76 M4). A repeated DELETE finishes the job if the first stopped.
    if (session.deletedAt) {
      await store.deleteSessionVersions(session.id);
      return sendJson(res, 200, { ok: true, alreadyDeleted: true });
    }
    const now = new Date().toISOString();
    await store.putSession({ ...session, deletedAt: now, updatedBy: user.id, updatedAt: now });
    await store.deleteSessionVersions(session.id);
    await audit(`user:${user.id}`, 'session.delete', `session:${session.id}`, { projectId: session.projectId, toolId: session.toolId });
    sendJson(res, 200, { ok: true });
  });

  router.add('GET', '/api/v1/sessions/:id/revisions', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const session = await store.getSession(ctx.params.id as string);
    if (!session) return sendError(res, 404, 'NOT_FOUND', 'no such session');
    const project = await store.getProject(session.projectId);
    if (!project) return sendError(res, 403, 'FORBIDDEN', 'you cannot see this session');
    if (!projectAllows(res, await projectAccessOf(user, project), 'viewer', 'session')) return;
    const revisions = await store.listSessionRevisions(session.id);
    const names = await namesFor(revisions.map(revision => revision.actor));
    sendJson(res, 200, { revisions: revisions.map(revision => ({ ...revision,
      ...(names.has(revision.actor) ? { actorLabel: names.get(revision.actor) } : {}) })) });
  });
  return { projectAccessOf, projectAllows, labelOf, workspacePresence, agentEventsHub };
}
