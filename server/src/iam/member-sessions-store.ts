// SPDX-License-Identifier: MPL-2.0
/** Where member sessions are kept: the memory and PostgreSQL drivers (migrations/0112). */
import type { MemberSessionRecord, MemberSessionStore } from './member-sessions.ts';

export function createMemoryMemberSessions(): MemberSessionStore {
  const rows = new Map<string, MemberSessionRecord>();
  const live = (): void => { const now = new Date().toISOString(); for (const [key, row] of rows) if (row.expiresAt <= now) rows.delete(key); };
  return {
    async noteMemberSession(row) {
      live();
      const old = rows.get(row.key);
      rows.set(row.key, old ? { ...old, lastSeenAt: row.lastSeenAt, expiresAt: row.expiresAt, epoch: row.epoch } : { ...row });
    },
    async listMemberSessions(userId) {
      live();
      return [...rows.values()].filter((row) => row.userId === userId).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.key.localeCompare(b.key)).map((row) => ({ ...row }));
    },
    async deleteMemberSession(key) { rows.delete(key); },
  };
}

interface Database { query(sql: string, args?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

export function createPostgresMemberSessions(pool: Database): MemberSessionStore {
  const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
  return {
    async noteMemberSession(row) {
      await pool.query('delete from member_sessions where expires_at <= now()');
      await pool.query(
        `insert into member_sessions (key, user_id, epoch, device, started_at, last_seen_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (key) do update set epoch = excluded.epoch, last_seen_at = excluded.last_seen_at, expires_at = excluded.expires_at`,
        [row.key, row.userId, row.epoch, row.device, row.startedAt, row.lastSeenAt, row.expiresAt],
      );
    },
    async listMemberSessions(userId) {
      const { rows } = await pool.query('select * from member_sessions where user_id = $1 and expires_at > now() order by last_seen_at desc, key', [userId]);
      return rows.map((r) => ({ key: String(r.key), userId: String(r.user_id), epoch: Number(r.epoch), device: String(r.device),
        startedAt: iso(r.started_at), lastSeenAt: iso(r.last_seen_at), expiresAt: iso(r.expires_at) }));
    },
    async deleteMemberSession(key) { await pool.query('delete from member_sessions where key = $1', [key]); },
  };
}
