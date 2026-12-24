// SPDX-License-Identifier: MPL-2.0
/**
 * The browsers and apps a person is signed in with, and ending one of them.
 *
 * A session cookie is stateless, so the server lists only what it has seen: each signed-in
 * request notes its session, at most once in five minutes. Ending one records its key as
 * refused (iam/local-logout.ts), so its next request is signed out and no other device is.
 *
 * What is kept is what a person needs to recognise a device: a name such as "Firefox on
 * Windows", when it signed in and when it was last used. No address or location.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendError, sendJson, type createRouter } from '../api/router.ts';
import type { Store, UserRecord } from '../store/types.ts';
import { localSessionKey } from './local-logout.ts';
import { readMemberSession } from './sessions.ts';

export interface MemberSessionRecord {
  /** The hash the session is refused by. It cannot be used to sign in. */
  key: string;
  userId: string;
  /** The person's session epoch when it signed in; "sign out everywhere" passes it by. */
  epoch: number;
  device: string;
  startedAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export interface MemberSessionStore {
  /** Add a session or note that it was used. Expired rows are pruned on the way. */
  noteMemberSession(row: MemberSessionRecord): Promise<void>;
  /** The person's sessions that have not expired, the last used first. */
  listMemberSessions(userId: string): Promise<MemberSessionRecord[]>;
  deleteMemberSession(key: string): Promise<void>;
}

const NOTE_EVERY_MS = 5 * 60_000;
const NOTED_MAX = 10_000;

const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEdgA?\//, 'Edge'], [/\bOPR\//, 'Opera'], [/\bFirefox\/|\bFxiOS\//, 'Firefox'],
  [/\bChrome\/|\bCriOS\//, 'Chrome'], [/\bVersion\/[\d.]+.*Safari\//, 'Safari'],
];
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\biPhone\b/, 'iPhone'], [/\biPad\b/, 'iPad'], [/\bAndroid\b/, 'Android'], [/\bWindows\b/, 'Windows'],
  [/\bMacintosh\b|\bMac OS X\b/, 'Mac'], [/\bCrOS\b/, 'ChromeOS'], [/\bLinux\b/, 'Linux'],
];

/** A short name for a device, made only from the words above, so nothing a client sends is stored or shown. */
export function deviceName(userAgent: string | undefined): string {
  const ua = (userAgent ?? '').slice(0, 512);
  const app = /\bTauri\b|\bLolly\//i.test(ua) ? 'Lolly app' : BROWSERS.find(([re]) => re.test(ua))?.[1];
  const system = SYSTEMS.find(([re]) => re.test(ua))?.[1];
  return app && system ? `${app} on ${system}` : app ?? system ?? 'Another device';
}

export function createMemberSessions(deps: { store: Store; verify: string | readonly string[]; ttlSec: number; now?: () => number }) {
  const now = deps.now ?? Date.now;
  const noted = new Map<string, number>();

  const read = (req: IncomingMessage) => {
    const session = readMemberSession(req.headers.cookie, deps.verify, now());
    const key = session ? localSessionKey({ kind: 'member', user: session.user }) : null;
    return session && key ? { session, key } : null;
  };

  /** Note the session behind a request that `user` was just resolved from. It never throws, so a caller need not wait. */
  const seen = async (req: IncomingMessage, user: UserRecord): Promise<void> => {
    const found = read(req);
    if (!found) return;
    const at = now(), last = noted.get(found.key);
    if (last !== undefined && at - last < NOTE_EVERY_MS) return;
    if (noted.size >= NOTED_MAX) noted.clear();
    noted.set(found.key, at);
    const { user: member, exp } = found.session;
    const iso = (ms: number): string => new Date(ms).toISOString();
    await deps.store.noteMemberSession({
      key: found.key, userId: user.id, epoch: member.epoch ?? 0, device: deviceName(req.headers['user-agent']),
      startedAt: iso(member.authAt ?? member.authenticatedAt ?? exp * 1000 - deps.ttlSec * 1000), lastSeenAt: iso(at), expiresAt: iso(exp * 1000),
    }).catch((error: Error) => { noted.delete(found.key); console.error(`sessions: one was not noted: ${error.message}`); });
  };

  /** The person's live sessions. `req` marks the one asking. */
  const list = async (user: UserRecord, req?: IncomingMessage) => {
    const own = req ? read(req)?.key : undefined;
    const rows = (await deps.store.listMemberSessions(user.id)).filter((row) => row.epoch >= user.sessionEpoch);
    return rows.map((row) => ({ id: row.key, device: row.device, startedAt: row.startedAt, lastSeenAt: row.lastSeenAt, expiresAt: row.expiresAt, current: row.key === own }));
  };

  /** End one of `user`'s sessions. False when it is not theirs or has already ended. */
  const end = async (user: UserRecord, id: string): Promise<string | null> => {
    const row = (await deps.store.listMemberSessions(user.id)).find((r) => r.key === id);
    if (!row) return null;
    // Refuse it first: a row removed before that would hide a session that still works.
    await deps.store.recordOidcLogout({ replayKey: row.key, targetKey: row.key, iat: Math.floor(now() / 1000) });
    await deps.store.deleteMemberSession(row.key);
    noted.delete(row.key);
    return row.device;
  };

  return { seen, list, end };
}

export interface MemberSessionRouteDeps {
  sessions: ReturnType<typeof createMemberSessions>;
  store: Pick<Store, 'getUser'>;
  /** The signed-in person by their own cookie; null for a token, an agent or a view-as read. */
  selfOf(req: IncomingMessage): Promise<UserRecord | null>;
  requireAction(req: IncomingMessage, res: ServerResponse, action: string): Promise<UserRecord | null>;
  audit(actor: string, action: string, subject: string, payload?: Record<string, unknown>): Promise<unknown>;
}

export function registerMemberSessionRoutes(router: ReturnType<typeof createRouter>, deps: MemberSessionRouteDeps): void {
  const { sessions, store, audit } = deps;
  const noStore = { 'cache-control': 'no-store' };
  const gone = (res: ServerResponse): void => sendError(res, 404, 'NOT_FOUND', 'no such session, or it has already ended');

  router.add('GET', '/api/v1/me/sessions', async (req, res) => {
    const me = await deps.selfOf(req);
    if (!me) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    await sessions.seen(req, me);
    sendJson(res, 200, { sessions: await sessions.list(me, req) }, noStore);
  }, { delivery: 'person-private' });
  router.add('POST', '/api/v1/me/sessions/:id/end', async (req, res, ctx) => {
    const me = await deps.selfOf(req);
    if (!me) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const device = await sessions.end(me, String(ctx.params.id));
    if (!device) return gone(res);
    await audit(`user:${me.id}`, 'user.session.ended', `user:${me.id}`, { device, self: true });
    sendJson(res, 200, { ended: true }, noStore);
  });

  /** The person an administrator named, or null once the refusal is sent. Same guard as signing someone out everywhere. */
  const targetOf = async (req: IncomingMessage, res: ServerResponse, id: string) => {
    const actor = await deps.requireAction(req, res, 'grant.edit');
    if (!actor) return null;
    const target = await store.getUser(id);
    if (!target) { sendError(res, 404, 'NOT_FOUND', 'no such user'); return null; }
    if (target.role === 'owner' && actor.role !== 'owner') { sendError(res, 403, 'OWNER_ONLY', "only an owner can see or end an owner's sessions"); return null; }
    return { actor, target };
  };
  router.add('GET', '/api/v1/users/:id/sessions', async (req, res, ctx) => {
    const found = await targetOf(req, res, String(ctx.params.id));
    if (found) sendJson(res, 200, { sessions: await sessions.list(found.target, req) }, noStore);
  }, { delivery: 'person-private' });
  router.add('POST', '/api/v1/users/:id/sessions/:sessionId/end', async (req, res, ctx) => {
    const found = await targetOf(req, res, String(ctx.params.id));
    if (!found) return;
    const device = await sessions.end(found.target, String(ctx.params.sessionId));
    if (!device) return gone(res);
    await audit(`user:${found.actor.id}`, 'user.session.ended', `user:${found.target.id}`, { device });
    sendJson(res, 200, { ended: true }, noStore);
  });
}
