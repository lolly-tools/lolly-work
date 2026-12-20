// SPDX-License-Identifier: MPL-2.0
/**
 * Saved versions of a session (plan 76 milestone 4, R2): list, read, save with a
 * name, name or pin an existing version (plan 221), restore, and delete.
 *
 * Every route is for a signed-in PERSON: `memberOf`, a service token refused,
 * then the session read gate (`sessionFor`: 404, 403, 410). Reading needs
 * `session.view`; saving, naming, pinning and restoring need editor access,
 * `session.edit` and a project that is not archived; deleting needs a project
 * manager. Saves, name and pin changes and restores share one per-person rate
 * limit.
 *
 * A name or pin change carries the `annotationRev` the caller read, and applies
 * only while it is current (store `annotateSessionVersion`). The version's
 * content never changes.
 *
 * A restore runs under a per-session lock in this process, through the live
 * room when the host runs one (`rooms`, the gateway's `versions` bridge) and by
 * compare-and-swap otherwise (versions/restore.ts). It writes two rows that share
 * the request id: the 'before' version (the document it replaced, which Undo
 * restores) and the 'restore' version (the document it produced). A repeated
 * request id answers with the first request's result.
 *
 * Names never carry an email address: people are named with
 * `nameWithoutEmail`, agents by their label, and guests as "Guest".
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRouter, readJson, sendError, sendJson } from '../api/router.ts';
import type { AuditEventBody } from '../audit/chain.ts';
import type { InstanceConfig } from '../config/instance.ts';
import { createWindowQuota, nameWithoutEmail } from '../projects/sharing.ts';
import { evaluate, mayJoinCollab, type Role } from '../rbac/evaluate.ts';
import { accessAtLeast, effectiveProjectAccess, type ProjectAccess } from '../rbac/project-access.ts';
import {
  VERSION_LABEL_MAX, VERSION_LIST_DEFAULT, VERSION_LIST_MAX,
  type ProjectRecord, type SessionRecord, type SessionVersion, type SessionVersionAnnotation, type SessionVersionSummary, type Store, type UserRecord,
} from '../store/types.ts';
import { RestoreError, restoreByCas, type RestoreBefore, type RestoreFailure, type RestorePolicy, type VersionRestoreResult, type VersionRoomBridge } from './restore.ts';

interface Dependencies {
  config: InstanceConfig;
  store: Store;
  memberOf(req: IncomingMessage): Promise<UserRecord | null>;
  audit(actor: string, action: string, subject: string, payload?: Record<string, unknown>): Promise<unknown>;
  /** The event `audit` appends, for a restore that commits it with the document. */
  auditBody(actor: string, action: string, subject: string, payload?: Record<string, unknown>): AuditEventBody;
  sessionFor(res: ServerResponse, user: UserRecord, id: string | null): Promise<{ session: SessionRecord; project: ProjectRecord; access: ProjectAccess } | null>;
  /** The live-room restore (AppDeps.versionRooms). Undefined where no room runs. */
  rooms?: VersionRoomBridge;
  /** The declared inputs of a tool in the active pack, or null when unreadable. */
  toolInputs(toolId: string): Promise<Array<{ id: string; type?: unknown }> | null>;
}

/** Saves, name and pin changes and restores together, per person. */
export const VERSION_CHANGES_PER_MINUTE = 10;
export const VERSION_CHANGES_PER_HOUR = 60;
/** How long a restore's answer is kept for a retry with the same request id. */
const RESTORE_REPLAY_MS = 3_600_000;
const RESTORE_REPLAY_MAX = 1_000;
/** Pages read when looking for the restore row of a repeated request. */
const REPEAT_SCAN_PAGES = 10;

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const key = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const PRIVATE = { 'cache-control': 'private, no-store' };
const TOO_MANY_KEPT = 'This document has too many named or pinned versions. Remove a name or pin, or ask a manager to delete a version.';

/** A PATCH body as a name or pin change, or null when it is not one: a trimmed
 *  label of 1 to VERSION_LABEL_MAX characters or null, a true or false `pinned`,
 *  at least one of the two, and the `annotationRev` the caller read. */
function annotationOf(body: unknown): Omit<SessionVersionAnnotation, 'by'> | null {
  if (!object(body) || !Number.isSafeInteger(body.annotationRev) || (body.annotationRev as number) < 0) return null;
  let label: string | null | undefined;
  if (body.label === null) label = null;
  else if (body.label !== undefined) {
    if (typeof body.label !== 'string') return null;
    label = body.label.trim();
    if (!label || [...label].length > VERSION_LABEL_MAX) return null;
  }
  if (body.pinned !== undefined && typeof body.pinned !== 'boolean') return null;
  if (label === undefined && body.pinned === undefined) return null;
  return { ...(label !== undefined ? { label } : {}), ...(body.pinned !== undefined ? { pinned: body.pinned as boolean } : {}),
    annotationRev: body.annotationRev as number };
}

const FAILURES: Record<RestoreFailure, [number, string]> = {
  FORBIDDEN: [403, 'FORBIDDEN'],
  READ_ONLY: [403, 'READ_ONLY'],
  RESTORE_INCOMPLETE: [409, 'RESTORE_INCOMPLETE'],
  SESSION_CHANGED: [409, 'SESSION_CHANGED'],
  VERSION_SPACE: [409, 'VERSION_SPACE'],
  SESSION_GONE: [410, 'SESSION_DELETED'],
  REPEATED: [409, 'SESSION_CHANGED'],
};
/** Errors the room raises when it closed or lost its lease under a restore. */
const ROOM_GONE = new Set(['collab-storage-unavailable', 'collab-owner-lost', 'collab-seat-missing', 'collab-owner-conflict', 'collab-room-owned']);

/** Names for the creators and contributors of these versions, read once, as a
 *  function that adds them to a version. Built at read time and never an email:
 *  people by `nameWithoutEmail`, agents by their label, guests as "Guest". */
export async function versionNamer(store: Store, versions: SessionVersionSummary[]) {
  const userIds = new Set<string>();
  const agentIds = new Set<string>();
  for (const v of versions) {
    if (v.createdBy) userIds.add(v.createdBy);
    for (const c of v.contributors) {
      if (c.kind === 'user') userIds.add(c.id);
      else if (c.kind === 'agent') agentIds.add(c.id);
    }
  }
  const users = new Map((await store.getUsersByIds([...userIds])).map((u) => [u.id, nameWithoutEmail(u)]));
  const agents = new Map<string, string>();
  for (const id of agentIds) {
    const agent = await store.getDocumentAgent(id) ?? await store.getProjectAgent(id);
    agents.set(id, agent?.label?.trim() || 'Agent');
  }
  return <T extends SessionVersionSummary>(v: T) => ({
    ...v,
    ...(v.createdBy ? { createdByName: users.get(v.createdBy) ?? 'Member' } : {}),
    contributors: v.contributors.map((c) => ({ ...c,
      name: c.kind === 'guest' ? 'Guest' : c.kind === 'agent' ? agents.get(c.id) ?? 'Agent' : users.get(c.id) ?? 'Member' })),
  });
}

export function registerVersionRoutes(router: ReturnType<typeof createRouter>, d: Dependencies): void {
  // The instance cap on version content (policy.versions.maxBytes), set once at boot.
  d.store.configureVersionLimits({ instanceMaxBytes: d.config.policy.versions?.maxBytes });
  const quotas = { minute: createWindowQuota(VERSION_CHANGES_PER_MINUTE, 60_000), hour: createWindowQuota(VERSION_CHANGES_PER_HOUR, 3_600_000) };
  const locks = new Map<string, Promise<unknown>>();
  const replays = new Map<string, { at: number; body: Record<string, unknown> }>();

  /** Spend one save-or-restore unit, or answer 429 and return false. */
  const allowed = (res: ServerResponse, userId: string): boolean => {
    for (const [quota, retryAfterSec] of [[quotas.minute, 60], [quotas.hour, 3600]] as const) {
      if (quota.take(userId)) continue;
      res.setHeader('retry-after', String(retryAfterSec));
      sendError(res, 429, 'RATE_LIMITED', 'Too many version changes. Try again in a minute.');
      return false;
    }
    return true;
  };

  /** The shared gate: a person, the session, and `session.view`. */
  const gate = async (req: IncomingMessage, res: ServerResponse, id: string) => {
    const user = await d.memberOf(req);
    if (!user || user.id.startsWith('svc_')) { sendError(res, 401, 'UNAUTHORIZED', 'Versions need a signed-in person.'); return null; }
    const found = await d.sessionFor(res, user, id);
    if (!found) return null;
    const grants = await d.store.listGrants();
    const principal = { userId: user.id, groups: user.groups, role: user.role as Role };
    const selectors = ['*', `session:${found.session.id}`, `project:${found.project.id}`];
    if (!evaluate(principal, 'session.view', selectors, grants)) { sendError(res, 403, 'FORBIDDEN', 'you cannot see this session'); return null; }
    return { ...found, user, grants, principal, mayEdit: evaluate(principal, 'session.edit', selectors, grants) };
  };
  type Gate = NonNullable<Awaited<ReturnType<typeof gate>>>;

  /** Saving and restoring: editor access, `session.edit`, a live project. */
  const writable = (res: ServerResponse, g: Gate): boolean => {
    if (!accessAtLeast(g.access, 'editor') || !g.mayEdit) { sendError(res, 403, 'READ_ONLY', 'Only editors can change versions.'); return false; }
    if (g.project.archivedAt) { sendError(res, 409, 'PROJECT_ARCHIVED', 'restore the project before changing its versions'); return false; }
    return true;
  };

  const namer = (versions: SessionVersionSummary[]) => versionNamer(d.store, versions);

  router.add('GET', '/api/v1/sessions/:id/versions', async (req, res, ctx) => {
    const g = await gate(req, res, ctx.params.id as string);
    if (!g) return;
    const rawLimit = ctx.url.searchParams.get('limit');
    const limit = rawLimit === null ? VERSION_LIST_DEFAULT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > VERSION_LIST_MAX) return sendError(res, 400, 'INVALID_INPUT', `limit must be a whole number from 1 to ${VERSION_LIST_MAX}`);
    const before = ctx.url.searchParams.get('before');
    if (before !== null && !key(before)) return sendError(res, 400, 'INVALID_INPUT', 'before must be a version id');
    const versions = await d.store.listSessionVersions(g.session.id, { limit, ...(before ? { before } : {}) });
    const named = await namer(versions);
    sendJson(res, 200, { versions: versions.map(named), ...(versions.length === limit ? { before: versions.at(-1)!.id } : {}) }, PRIVATE);
  });

  router.add('GET', '/api/v1/sessions/:id/versions/:versionId', async (req, res, ctx) => {
    const g = await gate(req, res, ctx.params.id as string);
    if (!g) return;
    const id = ctx.params.versionId as string;
    const version = key(id) ? await d.store.getSessionVersion(g.session.id, id) : null;
    if (!version) return sendError(res, 404, 'NOT_FOUND', 'This version is no longer available.');
    sendJson(res, 200, { version: (await namer([version]))(version) }, PRIVATE);
  });

  router.add('POST', '/api/v1/sessions/:id/versions', async (req, res, ctx) => {
    const g = await gate(req, res, ctx.params.id as string);
    if (!g || !writable(res, g)) return;
    const body = await readJson(req);
    const label = object(body) && typeof body.label === 'string' ? body.label.trim() : '';
    if (!label || [...label].length > VERSION_LABEL_MAX || !object(body) || !key(body.requestId)) {
      return sendError(res, 400, 'INVALID_INPUT', `A name of 1 to ${VERSION_LABEL_MAX} characters and a requestId are required.`);
    }
    if (!allowed(res, g.user.id)) return;
    // The durable row: a live room commits every accepted batch to it.
    const session = await d.store.getSession(g.session.id);
    if (!session || session.deletedAt) return sendError(res, 410, 'SESSION_DELETED', 'this session was deleted');
    let put;
    try {
      put = await d.store.putSessionVersion({ sessionId: session.id, rev: session.rev, kind: 'named', label, inputs: session.inputs,
        meta: session.meta, contributors: [{ id: g.user.id, kind: 'user', edits: 1 }], createdBy: g.user.id, requestId: body.requestId });
    } catch (error) {
      if ((error as Error)?.message === 'session-gone') return sendError(res, 410, 'SESSION_DELETED', 'this session was deleted');
      throw error;
    }
    if (put === 'version-limit') return sendError(res, 409, 'VERSION_LIMIT', TOO_MANY_KEPT);
    if (put === 'version-space') return sendError(res, 409, 'VERSION_SPACE', 'History is full. Ask a manager to delete old versions.');
    if (put.created) await d.audit(`user:${g.user.id}`, 'session.version.save', `session:${session.id}`, { projectId: session.projectId, versionId: put.version.id, labelLength: [...label].length });
    sendJson(res, put.created ? 201 : 200, { version: (await namer([put.version]))(put.version) });
  });

  router.add('PATCH', '/api/v1/sessions/:id/versions/:versionId', async (req, res, ctx) => {
    const g = await gate(req, res, ctx.params.id as string);
    if (!g || !writable(res, g)) return;
    const versionId = ctx.params.versionId as string;
    if (!key(versionId)) return sendError(res, 404, 'NOT_FOUND', 'This version is no longer available.');
    const change = annotationOf(await readJson(req));
    if (!change) {
      return sendError(res, 400, 'INVALID_INPUT',
        `The annotationRev you read and a name of 1 to ${VERSION_LABEL_MAX} characters (or null), pinned true or false, or both are required.`);
    }
    if (!allowed(res, g.user.id)) return;
    let out;
    try {
      out = await d.store.annotateSessionVersion(g.session.id, versionId, { ...change, by: g.user.id });
    } catch (error) {
      const message = (error as Error)?.message;
      if (message === 'session-gone') return sendError(res, 410, 'SESSION_DELETED', 'this session was deleted');
      // The body was checked above, so a refused label here can only be the
      // removal of a name the version was saved with.
      if (error instanceof TypeError && message === 'version-label') return sendError(res, 400, 'INVALID_INPUT', 'A version saved with a name keeps a name.');
      throw error;
    }
    if (out === 'not-found') return sendError(res, 404, 'NOT_FOUND', 'This version is no longer available.');
    if (out === 'version-limit') return sendError(res, 409, 'VERSION_LIMIT', TOO_MANY_KEPT);
    if (out === 'version-changed') {
      // The current name and pin, so the caller can show them and try again.
      const current = await d.store.getSessionVersion(g.session.id, versionId);
      if (!current) return sendError(res, 404, 'NOT_FOUND', 'This version is no longer available.');
      const { inputs: _inputs, meta: _meta, ...summary } = current;
      return sendError(res, 409, 'VERSION_CHANGED', 'Someone else changed the name or pin of this version. Check it and try again.',
        { version: (await namer([summary]))(summary) });
    }
    if (out.changed) {
      await d.audit(`user:${g.user.id}`, 'session.version.annotate', `session:${g.session.id}`, { projectId: g.session.projectId, versionId, kind: out.version.kind,
        annotationRev: out.version.annotationRev, pinned: out.version.pinned, labelLength: out.version.label ? [...out.version.label].length : 0 });
    }
    sendJson(res, 200, { version: (await namer([out.version]))(out.version) }, PRIVATE);
  });

  router.add('POST', '/api/v1/sessions/:id/versions/:versionId/restore', async (req, res, ctx) => {
    const g = await gate(req, res, ctx.params.id as string);
    if (!g || !writable(res, g)) return;
    if (d.rooms && !mayJoinCollab(g.principal, g.grants)) return sendError(res, 403, 'FORBIDDEN', 'Restoring needs access to the live document.');
    const body = await readJson(req);
    if (!object(body) || !key(body.requestId)) return sendError(res, 400, 'INVALID_INPUT', 'A requestId is required.');
    const requestId = body.requestId;
    const versionId = ctx.params.versionId as string;
    if (!key(versionId)) return sendError(res, 404, 'NOT_FOUND', 'This version is no longer available.');
    if (!allowed(res, g.user.id)) return;
    const sessionId = g.session.id;
    // One restore at a time per document in this process; the unique index on
    // (session, person, kind, request id) is the backstop across processes.
    const previous = locks.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => restore(g, versionId, requestId));
    locks.set(sessionId, run);
    try {
      const out = await run;
      if ('error' in out) return sendError(res, out.status, out.error, out.message);
      sendJson(res, 200, out.body);
    } finally {
      if (locks.get(sessionId) === run) locks.delete(sessionId);
    }
  });

  type RestoreAnswer = { body: Record<string, unknown> } | { status: number; error: string; message: string };

  const restore = async (g: Gate, versionId: string, requestId: string): Promise<RestoreAnswer> => {
    const sessionId = g.session.id;
    const replayKey = `${sessionId}\n${g.user.id}\n${requestId}`;
    const now = Date.now();
    for (const [k, entry] of replays) if (now - entry.at > RESTORE_REPLAY_MS) replays.delete(k); else break;
    const replay = replays.get(replayKey);
    if (replay) return { body: replay.body };
    const target = await d.store.getSessionVersion(sessionId, versionId);
    if (!target) return { status: 404, error: 'NOT_FOUND', message: 'This version is no longer available.' };

    for (let attempt = 0; ; attempt++) {
      let createdBefore: { id: string; rev: number } | undefined;
      const beforeCommit = async (before: RestoreBefore): Promise<string> => {
        // `keep`: this write's own retention and space eviction never remove the
        // version being restored, so the restore row can still name it.
        const put = await d.store.putSessionVersion({ sessionId, rev: before.revision, kind: 'before', inputs: before.inputs, meta: before.meta,
          contributors: [], createdBy: g.user.id, requestId, keep: [target.id] });
        if (put === 'version-space' || put === 'version-limit') throw new RestoreError('VERSION_SPACE', 'History is full. Ask a manager to delete old versions.');
        if (!put.created) throw new RestoreError('REPEATED', 'This restore was already asked for.', put.version.id);
        createdBefore = { id: put.version.id, rev: before.revision };
        return put.version.id;
      };
      let result: VersionRestoreResult;
      try {
        result = d.rooms
          ? await d.rooms.restore({ sessionId, user: g.user, target, beforeCommit })
          : await restoreByCas({ store: d.store, policy: restorePolicy }, { sessionId, user: g.user, target, beforeCommit,
            record: { requestId, audit: (r) => d.auditBody(`user:${g.user.id}`, 'session.restore', `session:${sessionId}`, restoreAudit(target.id, r)) } });
      } catch (error) {
        // A 'before' row this attempt wrote goes when the document is still at
        // its revision, which proves nothing was committed. Otherwise a commit
        // may have happened before the failure, and the row is that restore's
        // Undo; it stays, and the retention rules remove it in its turn.
        if (createdBefore && !await committedSince(sessionId, createdBefore.rev)) {
          await d.store.deleteSessionVersion(sessionId, createdBefore.id).catch(() => false);
        }
        if (error instanceof RestoreError && error.code === 'REPEATED' && error.beforeId) {
          const earlier = await restoreRowFor(sessionId, error.beforeId);
          if (earlier) {
            const body = answer(earlier.rev, false, earlier.id, error.beforeId, [], []);
            remember(replayKey, body);
            return { body };
          }
          // An earlier request with this id wrote its 'before' row and no restore
          // row. If the document moved on from that row, that restore may have
          // committed (its restore row failed, or the process stopped), so the
          // row is its Undo: answer with it, never delete it. If the document
          // is still at that revision nothing was committed: remove the orphan
          // and run the restore once more.
          const orphan = await d.store.getSessionVersion(sessionId, error.beforeId);
          if (orphan && await committedSince(sessionId, orphan.rev)) {
            const body = answer(orphan.rev + 1, false, null, orphan.id, [], []);
            remember(replayKey, body);
            return { body };
          }
          if (attempt === 0) {
            if (orphan) await d.store.deleteSessionVersion(sessionId, orphan.id);
            continue;
          }
        }
        return failure(error);
      }
      // A compare-and-swap restore committed its restore row and audit event with
      // the document; a room's restore, or one that changed nothing, writes them now.
      let restored: string | null = result.recorded?.restored ?? null;
      if (!result.recorded) {
        try {
          restored = await restoreRow(sessionId, g.user.id, requestId, target.id, result);
        } catch (error) {
          console.error(`[lolly-work] restore version row failed for ${sessionId}:`, (error as Error)?.message ?? error);
        }
        await d.audit(`user:${g.user.id}`, 'session.restore', `session:${sessionId}`, restoreAudit(target.id, result));
      }
      const body = answer(result.revision, result.live, restored, result.beforeId, result.skipped, result.vetoed);
      remember(replayKey, body);
      return { body };
    }
  };

  const answer = (revision: number, live: boolean, restored: string | null, before: string, skipped: string[], vetoed: string[]) =>
    ({ revision, live, restored, before, skipped, vetoed });

  /** The `session.restore` audit payload: ids and counts, never an input value. */
  const restoreAudit = (versionId: string, result: VersionRestoreResult) => ({
    versionId, beforeVersionId: result.beforeId, revision: result.revision, live: result.live,
    skipped: result.skipped.length, vetoed: result.vetoed.length,
  });

  const remember = (replayKey: string, body: Record<string, unknown>): void => {
    replays.set(replayKey, { at: Date.now(), body });
    if (replays.size > RESTORE_REPLAY_MAX) replays.delete(replays.keys().next().value as string);
  };

  /** Whether the session's revision is no longer `rev`: something was committed
   *  after a 'before' row taken at `rev`. A session that is gone counts as not. */
  const committedSince = async (sessionId: string, rev: number): Promise<boolean> => {
    const current = await d.store.getSession(sessionId).catch(() => null);
    return !!current && !current.deletedAt && current.rev !== rev;
  };

  /**
   * Write the 'restore' row from the stored result and return its id. The
   * document is already restored, so the row is written even when the version
   * restored from, or the 'before' row, went meanwhile (a manager deleted it):
   * then without that reference. Null when it does not fit (VERSION_SPACE); the
   * unpaired 'before' row is then removed by the retention rules in its turn.
   */
  const restoreRow = async (sessionId: string, userId: string, requestId: string, targetId: string, result: VersionRestoreResult): Promise<string | null> => {
    const write = (refs: { restoredFrom?: string; beforeId?: string }) => d.store.putSessionVersion({ sessionId, rev: result.revision, kind: 'restore',
      inputs: result.inputs, meta: result.meta, contributors: [{ id: userId, kind: 'user', edits: 1 }], createdBy: userId, requestId, keep: [targetId], ...refs });
    let put;
    try {
      put = await write({ restoredFrom: targetId, beforeId: result.beforeId });
    } catch (error) {
      if ((error as Error)?.message !== 'version-reference') throw error;
      const [from, before] = await Promise.all([d.store.getSessionVersion(sessionId, targetId), d.store.getSessionVersion(sessionId, result.beforeId)]);
      put = await write({ ...(from ? { restoredFrom: targetId } : {}), ...(before ? { beforeId: result.beforeId } : {}) });
    }
    return typeof put === 'string' ? null : put.version.id;
  };

  /** The restore row an earlier request wrote with this 'before' row, if any. */
  const restoreRowFor = async (sessionId: string, beforeId: string): Promise<SessionVersionSummary | null> => {
    let before: string | undefined;
    for (let page = 0; page < REPEAT_SCAN_PAGES; page++) {
      const rows = await d.store.listSessionVersions(sessionId, { limit: VERSION_LIST_MAX, ...(before ? { before } : {}) });
      const found = rows.find((row) => row.kind === 'restore' && row.beforeId === beforeId);
      if (found) return found;
      if (rows.length < VERSION_LIST_MAX) return null;
      before = rows.at(-1)!.id;
    }
    return null;
  };

  const failure = (error: unknown): RestoreAnswer => {
    if (error instanceof RestoreError) {
      const [status, code] = FAILURES[error.code];
      return { status, error: code, message: error.message };
    }
    const message = (error as Error)?.message ?? '';
    if (message === 'session-gone') return { status: 410, error: 'SESSION_DELETED', message: 'this session was deleted' };
    if (ROOM_GONE.has(message)) return { status: 409, error: 'SESSION_CHANGED', message: 'The document changed while restoring. Try again.' };
    throw error;
  };

  /** The compare-and-swap path's write rights, read fresh per attempt. */
  const restorePolicy = async (user: UserRecord, sessionId: string): Promise<RestorePolicy | null> => {
    const session = await d.store.getSession(sessionId);
    if (!session || session.deletedAt) return null;
    const [person, project, membership, grants, overlays, inputs] = await Promise.all([
      d.store.getUser(user.id), d.store.getProject(session.projectId), d.store.getProjectMember(session.projectId, user.id),
      d.store.listGrants(), d.store.listOverlays(), d.toolInputs(session.toolId),
    ]);
    if (!person || person.disabledAt || !project) return null;
    const access = effectiveProjectAccess(person, project, membership, grants);
    if (access === 'none') return null;
    const principal = { userId: person.id, groups: person.groups, role: person.role as Role };
    const selectors = ['*', `session:${session.id}`, `project:${project.id}`];
    return {
      groups: person.groups, overlay: overlays.get(session.toolId), isGuest: false,
      declared: inputs ? new Set(inputs.map((i) => i.id)) : null,
      types: new Map((inputs ?? []).filter((i): i is { id: string; type: string } => typeof i.type === 'string').map((i) => [i.id, i.type])),
      mayEdit: accessAtLeast(access, 'editor') && evaluate(principal, 'session.edit', selectors, grants) && !project.archivedAt,
    };
  };

  router.add('DELETE', '/api/v1/sessions/:id/versions/:versionId', async (req, res, ctx) => {
    const g = await gate(req, res, ctx.params.id as string);
    if (!g) return;
    if (!accessAtLeast(g.access, 'manager')) return sendError(res, 403, 'FORBIDDEN', 'Only project managers can delete versions.');
    const id = ctx.params.versionId as string;
    const version: SessionVersion | null = key(id) ? await d.store.getSessionVersion(g.session.id, id) : null;
    if (!version || !await d.store.deleteSessionVersion(g.session.id, version.id)) return sendError(res, 404, 'NOT_FOUND', 'This version is no longer available.');
    await d.audit(`user:${g.user.id}`, 'session.version.delete', `session:${g.session.id}`, { versionId: version.id, kind: version.kind });
    sendJson(res, 200, { deleted: true });
  });
}
