// SPDX-License-Identifier: MPL-2.0
/** Where event subscriptions are kept: the memory and PostgreSQL drivers (migrations/0114). */
import type { EventTopic } from './feed.ts';

export type EventSubscriptionState = 'active' | 'paused' | 'stopped';
export interface EventSubscriptionRecord {
  id: string; label: string; url: string; topics: EventTopic[];
  /** `paused` is a person's choice. `stopped` is ours, after the receiver failed for too long. */
  state: EventSubscriptionState;
  cursor: number; failures: number; lastError?: string; lastSentAt?: string; nextAttemptAt: string;
  createdBy: string; createdAt: string; updatedAt: string;
}
export interface EventSubscriptionResult { cursor: number; failures: number; state: EventSubscriptionState; nextAttemptAt: string; lastError?: string; lastSentAt?: string }

export interface EventSubscriptionStore {
  putEventSubscription(record: EventSubscriptionRecord): Promise<void>;
  /** Change settings or move the cursor. It drops any send in flight, whose result is then ignored. */
  updateEventSubscription(id: string, change: Partial<Pick<EventSubscriptionRecord, 'label' | 'url' | 'topics' | 'state' | 'cursor'>>, now: string): Promise<EventSubscriptionRecord | null>;
  getEventSubscription(id: string): Promise<EventSubscriptionRecord | null>;
  listEventSubscriptions(): Promise<EventSubscriptionRecord[]>;
  deleteEventSubscription(id: string): Promise<boolean>;
  /** Take one due subscription for `leaseMs`, for one server. */
  claimEventSubscription(owner: string, now: string, leaseMs: number): Promise<EventSubscriptionRecord | null>;
  /** Record a send. False when the lease was lost or the settings changed meanwhile. */
  settleEventSubscription(id: string, owner: string, result: EventSubscriptionResult): Promise<boolean>;
}

export function createMemoryEventSubscriptions(): EventSubscriptionStore {
  const rows = new Map<string, EventSubscriptionRecord>();
  const leases = new Map<string, { owner: string; until: number }>();
  const copy = (r: EventSubscriptionRecord | undefined) => r ? structuredClone(r) : null;
  return {
    async putEventSubscription(record) { rows.set(record.id, structuredClone(record)); },
    async updateEventSubscription(id, change, now) {
      const row = rows.get(id);
      if (!row) return null;
      leases.delete(id);
      const { lastError: _error, ...rest } = row;
      rows.set(id, structuredClone({ ...rest, ...change, failures: 0, nextAttemptAt: now, updatedAt: now }));
      return copy(rows.get(id));
    },
    async getEventSubscription(id) { return copy(rows.get(id)); },
    async listEventSubscriptions() { return [...rows.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map((r) => structuredClone(r)); },
    async deleteEventSubscription(id) { leases.delete(id); return rows.delete(id); },
    async claimEventSubscription(owner, now, leaseMs) {
      const at = Date.parse(now);
      const row = [...rows.values()].filter((r) => r.state === 'active' && Date.parse(r.nextAttemptAt) <= at && (leases.get(r.id)?.until ?? 0) <= at)
        .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt))[0];
      if (!row) return null;
      leases.set(row.id, { owner, until: at + leaseMs });
      return copy(row);
    },
    async settleEventSubscription(id, owner, result) {
      const row = rows.get(id);
      if (!row || leases.get(id)?.owner !== owner) return false;
      leases.delete(id);
      const { lastError: _error, ...rest } = row;
      rows.set(id, { ...rest, ...result });
      return true;
    },
  };
}

interface Database { query(sql: string, args?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> }

export function createPostgresEventSubscriptions(pool: Database): EventSubscriptionStore {
  const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
  const read = (r: Record<string, unknown> | undefined): EventSubscriptionRecord | null => r ? {
    id: String(r.id), label: String(r.label), url: String(r.url), topics: r.topics as EventTopic[], state: r.state as EventSubscriptionState,
    cursor: Number(r.cursor_seq), failures: Number(r.failures),
    ...(r.last_error ? { lastError: String(r.last_error) } : {}), ...(r.last_sent_at ? { lastSentAt: iso(r.last_sent_at) } : {}),
    nextAttemptAt: iso(r.next_attempt_at), createdBy: String(r.created_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  } : null;
  return {
    async putEventSubscription(r) {
      await pool.query(
        `insert into event_subscriptions (id, label, url, topics, state, cursor_seq, failures, next_attempt_at, created_by, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [r.id, r.label, r.url, JSON.stringify(r.topics), r.state, r.cursor, r.failures, r.nextAttemptAt, r.createdBy, r.createdAt, r.updatedAt]);
    },
    async updateEventSubscription(id, change, now) {
      const { rows } = await pool.query(
        `update event_subscriptions set label=coalesce($2,label), url=coalesce($3,url), topics=coalesce($4::jsonb,topics), state=coalesce($5,state),
           cursor_seq=coalesce($6::bigint,cursor_seq), failures=0, last_error=null, next_attempt_at=$7, updated_at=$7, lease_owner=null, lease_until=null
         where id=$1 returning *`,
        [id, change.label ?? null, change.url ?? null, change.topics ? JSON.stringify(change.topics) : null, change.state ?? null, change.cursor ?? null, now]);
      return read(rows[0]);
    },
    async getEventSubscription(id) { return read((await pool.query('select * from event_subscriptions where id=$1', [id])).rows[0]); },
    async listEventSubscriptions() { return (await pool.query('select * from event_subscriptions order by created_at, id')).rows.map((r) => read(r)!); },
    async deleteEventSubscription(id) { return !!(await pool.query('delete from event_subscriptions where id=$1', [id])).rowCount; },
    async claimEventSubscription(owner, now, leaseMs) {
      const { rows } = await pool.query(
        `update event_subscriptions set lease_owner=$1, lease_until=$2::timestamptz + $3 * interval '1 millisecond'
         where id = (select id from event_subscriptions where state='active' and next_attempt_at <= $2::timestamptz and (lease_until is null or lease_until <= $2::timestamptz)
                     order by next_attempt_at limit 1 for update skip locked)
         returning *`,
        [owner, now, leaseMs]);
      return read(rows[0]);
    },
    async settleEventSubscription(id, owner, r) {
      const { rowCount } = await pool.query(
        `update event_subscriptions set cursor_seq=$3, failures=$4, state=$5, next_attempt_at=$6, last_error=$7, last_sent_at=coalesce($8::timestamptz,last_sent_at), lease_owner=null, lease_until=null
         where id=$1 and lease_owner=$2`,
        [id, owner, r.cursor, r.failures, r.state, r.nextAttemptAt, r.lastError ?? null, r.lastSentAt ?? null]);
      return !!rowCount;
    },
  };
}
