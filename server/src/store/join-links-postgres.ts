// SPDX-License-Identifier: MPL-2.0
/** Open invite links in the Postgres driver (store/join-links.ts, migration
 *  0115). claimJoinLink holds the link's row for the whole step, so places are
 *  handed out one at a time. */
import type { JoinLinkRecord, JoinLinkStore } from './join-links.ts';
import type { InvitationRecord } from './types.ts';

/** One join_links row -> record (migration 0115). */
function joinLinkFromRow(r: Record<string, unknown>): JoinLinkRecord {
  const iso = (v: unknown): string => new Date(v as string).toISOString();
  return {
    id: r.id as string,
    ...(r.name ? { name: r.name as string } : {}),
    groups: (r.groups as string[]) ?? [],
    ...(r.opens ? { opens: r.opens as JoinLinkRecord['opens'] & object } : {}),
    ...(r.max_people !== null && r.max_people !== undefined ? { maxPeople: Number(r.max_people) } : {}),
    joined: Number(r.joined ?? 0),
    expiresAt: iso(r.expires_at),
    createdBy: r.created_by as string,
    createdAt: iso(r.created_at),
    ...(r.revoked_at ? { revokedAt: iso(r.revoked_at) } : {}),
  };
}

interface Queries {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export function postgresJoinLinks(pool: Queries & { connect(): Promise<Queries & { release(): void }> }, invitationFromRow: (r: Record<string, unknown>) => InvitationRecord): JoinLinkStore {
  return {
    async createJoinLink(rec) {
      const { rows } = await pool.query(
        `insert into join_links (id, name, groups, opens, max_people, expires_at, created_by, created_at)
         values ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8) returning *`,
        [rec.id, rec.name ?? null, JSON.stringify([...new Set(rec.groups)]), rec.opens ? JSON.stringify(rec.opens) : null,
          rec.maxPeople ?? null, rec.expiresAt, rec.createdBy, rec.createdAt],
      );
      return joinLinkFromRow(rows[0]!);
    },
    async listJoinLinks() {
      const { rows } = await pool.query('select * from join_links order by created_at desc, id desc');
      return rows.map(joinLinkFromRow);
    },
    async getJoinLink(id) {
      const { rows } = await pool.query('select * from join_links where id = $1', [id]);
      return rows[0] ? joinLinkFromRow(rows[0]) : null;
    },
    async updateJoinLink(id, change) {
      const { rows } = await pool.query(
        `update join_links set
           name = case when $2::boolean then $3 else name end,
           max_people = case when $4::boolean then $5::integer else max_people end,
           expires_at = coalesce($6::timestamptz, expires_at)
         where id = $1 and revoked_at is null returning *`,
        [id, change.name !== undefined, change.name ?? null, change.maxPeople !== undefined, change.maxPeople ?? null, change.expiresAt ?? null],
      );
      return rows[0] ? joinLinkFromRow(rows[0]) : null;
    },
    async revokeJoinLink(id, at) {
      const { rows } = await pool.query('update join_links set revoked_at = $2 where id = $1 and revoked_at is null returning *', [id, at]);
      return rows[0] ? joinLinkFromRow(rows[0]) : null;
    },
    async claimJoinLink(linkId, person) {
      const email = person.email.trim().toLowerCase();
      const at = Date.parse(person.at);
      const client = await pool.connect();
      try {
        await client.query('begin');
        // The table's lock comes before the row's, as offboarding takes them
        // (privacy/postgres.ts). The other way round, the two deadlock.
        await client.query('lock table join_links in row exclusive mode');
        const no = async (reason: 'gone' | 'ended' | 'full' | 'invited') => { await client.query('rollback'); return { ok: false as const, reason }; };
        const { rows: found } = await client.query('select * from join_links where id = $1 for update', [linkId]);
        const link = found[0] ? joinLinkFromRow(found[0]) : null;
        if (!link || link.revokedAt) return await no('gone');
        if (Date.parse(link.expiresAt) <= at) return await no('ended');
        const { rows: active } = await client.query('select * from invitations where email = $1 and revoked_at is null for update', [email]);
        const existing = active[0] ? invitationFromRow(active[0]) : null;
        if (existing && (existing.acceptedAt || !existing.expiresAt || Date.parse(existing.expiresAt) > at)) return await no('invited');
        if (link.maxPeople !== undefined && link.joined >= link.maxPeople) return await no('full');
        if (existing) await client.query('update invitations set revoked_at = $2 where id = $1', [existing.id, person.at]);
        const { rows: written } = await client.query(
          `insert into invitations (id, email, groups, invited_by, created_at, expires_at, join_link_id)
           values ($1, $2, $3::jsonb, $4, $5, $6, $7)
           on conflict (email) where revoked_at is null do nothing returning *`,
          [person.invitationId, email, JSON.stringify(link.groups), link.createdBy, person.at, person.until, link.id],
        );
        if (!written[0]) return await no('invited');
        const { rows: taken } = await client.query('update join_links set joined = joined + 1 where id = $1 returning *', [link.id]);
        await client.query('commit');
        return { ok: true, link: joinLinkFromRow(taken[0]!), invitation: invitationFromRow(written[0]) };
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async invitationsEverFor(emails) {
      const { rows } = await pool.query('select * from invitations where email = any($1::text[]) order by created_at, id', [emails.map((e) => e.trim().toLowerCase())]);
      return rows.map(invitationFromRow);
    },
  };
}
