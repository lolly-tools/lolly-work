// SPDX-License-Identifier: MPL-2.0
/**
 * Reading the event feed, and managing who is sent it.
 *
 *   GET    /api/v1/events?after=&topics=&limit=     read it yourself, from any point
 *   GET    /api/v1/event-subscriptions              every receiver and how it is doing
 *   POST   /api/v1/event-subscriptions              { label, url, topics, from? }
 *   PATCH  /api/v1/event-subscriptions/:id          { label?, url?, topics?, state? }
 *   POST   /api/v1/event-subscriptions/:id/replay   { from } send again from a point
 *   DELETE /api/v1/event-subscriptions/:id
 *
 * The feed is a view of the audit log, so all of it needs the right to export that log,
 * and changing a receiver also needs the right to edit policy.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { JSON_BODY_CONTROL_BYTES } from '../api/body-limits.ts';
import { type createRouter, readJson, sendError, sendJson } from '../api/router.ts';
import { randomId } from '../lib/crypto.ts';
import type { Store, UserRecord } from '../store/types.ts';
import { EVENT_TOPIC_NAMES, type EventTopic, readFeed } from './feed.ts';
import type { EventSubscriptionRecord } from './store.ts';

export const EVENT_SUBSCRIPTION_LIMIT = 20;
const PATH = '/api/v1/event-subscriptions';

export interface EventRoutesDeps {
  store: Store;
  requireAction: (req: IncomingMessage, res: ServerResponse, action: string) => Promise<UserRecord | null>;
  allowed: (url: string) => boolean;
  signed: boolean;
  audit: (principal: string, action: string, subject: string, facts: Record<string, unknown>) => Promise<unknown>;
  now: () => Date;
}

const parseTopics = (value: unknown): EventTopic[] | null => {
  if (!Array.isArray(value) || !value.length || !value.every((t) => EVENT_TOPIC_NAMES.includes(t as EventTopic))) return null;
  return EVENT_TOPIC_NAMES.filter((t) => value.includes(t));
};

export function registerEventRoutes(router: Pick<ReturnType<typeof createRouter>, 'add'>, deps: EventRoutesDeps): void {
  const { store } = deps;
  const headers = { 'cache-control': 'private, no-store' };
  const head = async () => (await store.listAuditBefore(0, 1)).at(-1)?.seq ?? 0;
  const editor = async (req: IncomingMessage, res: ServerResponse) => await deps.requireAction(req, res, 'audit.export') ? deps.requireAction(req, res, 'policy.edit') : null;
  const wire = (r: EventSubscriptionRecord, at: number) => ({ id: r.id, label: r.label, url: r.url, topics: r.topics, state: r.state, cursor: r.cursor, behind: Math.max(0, at - r.cursor),
    failures: r.failures, lastError: r.lastError ?? null, lastSentAt: r.lastSentAt ?? null, createdAt: r.createdAt, updatedAt: r.updatedAt });

  /** The settings a body names, or null once a refusal was sent. */
  const settings = async (req: IncomingMessage, res: ServerResponse, fields: string[]) => {
    const refuse = (message: string, code = 'INVALID_INPUT', status = 400) => { sendError(res, status, code, message); return null; };
    const body = await readJson(req, JSON_BODY_CONTROL_BYTES) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse('JSON object body required');
    const unknown = Object.keys(body).find((key) => !fields.includes(key));
    if (unknown) return refuse(`${unknown} is not a field here. Use ${fields.join(', ')}`);
    const out: Partial<Pick<EventSubscriptionRecord, 'label' | 'url' | 'topics' | 'state' | 'cursor'>> = {};
    if (body.label !== undefined) {
      if (typeof body.label !== 'string' || !body.label.trim() || body.label.length > 120) return refuse('label takes 1 to 120 characters');
      out.label = body.label.trim();
    }
    if (body.url !== undefined) {
      if (typeof body.url !== 'string' || body.url.length > 2048) return refuse('url must be an address');
      if (!deps.allowed(body.url)) return refuse('This instance does not send to that address. An operator adds its origin to automation.callbacks.allowedOrigins.', 'URL_NOT_ALLOWED', 422);
      out.url = body.url;
    }
    if (body.topics !== undefined) {
      const topics = parseTopics(body.topics);
      if (!topics) return refuse(`topics takes one or more of: ${EVENT_TOPIC_NAMES.join(', ')}`);
      out.topics = topics;
    }
    if (body.state !== undefined) {
      if (body.state !== 'active' && body.state !== 'paused') return refuse('state must be active or paused');
      out.state = body.state;
    }
    if (body.from !== undefined) {
      if (!Number.isSafeInteger(body.from) || (body.from as number) < 1 || (body.from as number) > await head() + 1) return refuse('from must be the seq of an event that exists, or the next one');
      out.cursor = (body.from as number) - 1;
    }
    return out;
  };

  router.add('GET', '/api/v1/events', async (req, res, ctx) => {
    if (!await deps.requireAction(req, res, 'audit.export')) return;
    const query = ctx.url.searchParams;
    const after = Number(query.get('after') ?? 0), limit = Number(query.get('limit') ?? 100);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) return sendError(res, 400, 'INVALID_INPUT', 'after must be a seq, and limit from 1 to 500');
    const topics = query.has('topics') ? parseTopics(query.get('topics')!.split(',')) : [...EVENT_TOPIC_NAMES];
    if (!topics) return sendError(res, 400, 'INVALID_INPUT', `topics takes one or more of: ${EVENT_TOPIC_NAMES.join(', ')}`);
    const anchor = await store.getAuditAnchor();
    sendJson(res, 200, { ...await readFeed((from, n) => store.listAuditAfter(from, n), after, topics, limit), ...(anchor && anchor.seq > after ? { removedThroughSeq: anchor.seq } : {}) }, headers);
  }, { delivery: 'person-private' });

  router.add('GET', PATH, async (req, res) => {
    if (!await deps.requireAction(req, res, 'audit.export')) return;
    const at = await head();
    sendJson(res, 200, { subscriptions: (await store.listEventSubscriptions()).map((r) => wire(r, at)), topics: EVENT_TOPIC_NAMES, sending: deps.signed }, headers);
  }, { delivery: 'person-private' });

  router.add('POST', PATH, async (req, res) => {
    const actor = await editor(req, res);
    if (!actor) return;
    const input = await settings(req, res, ['label', 'url', 'topics', 'from']);
    if (!input) return;
    if (!input.label || !input.url || !input.topics) return sendError(res, 400, 'INVALID_INPUT', 'label, url and topics are required');
    if (!deps.signed) return sendError(res, 503, 'WEBHOOK_SECRET_REQUIRED', 'Events are signed with LW_WEBHOOK_SECRET, which this instance does not have');
    if ((await store.listEventSubscriptions()).length >= EVENT_SUBSCRIPTION_LIMIT) return sendError(res, 409, 'SUBSCRIPTION_LIMIT', `an instance has at most ${EVENT_SUBSCRIPTION_LIMIT} event subscriptions`);
    const at = deps.now().toISOString();
    const record: EventSubscriptionRecord = { id: `evs_${randomId(12)}`, label: input.label, url: input.url, topics: input.topics, state: 'active',
      cursor: input.cursor ?? await head(), failures: 0, nextAttemptAt: at, createdBy: actor.id, createdAt: at, updatedAt: at };
    await store.putEventSubscription(record);
    await deps.audit(`user:${actor.id}`, 'event-subscription.create', `event-subscription:${record.id}`, { topics: record.topics, origin: new URL(record.url).origin });
    sendJson(res, 201, { subscription: wire(record, await head()) }, { ...headers, location: `${PATH}/${record.id}` });
  });

  const change = (action: string, fields: string[], required?: string) => async (req: IncomingMessage, res: ServerResponse, ctx: { params: Record<string, string> }) => {
    const actor = await editor(req, res);
    if (!actor) return;
    const input = await settings(req, res, fields);
    if (!input) return;
    if (!Object.keys(input).length) return sendError(res, 400, 'INVALID_INPUT', required ?? `give at least one of ${fields.join(', ')}`);
    const id = ctx.params.id!;
    // A replay also wakes a receiver that was stopped. One a person paused stays paused.
    const current = await store.getEventSubscription(id);
    const updated = current && await store.updateEventSubscription(id, { ...(input.cursor !== undefined && current.state === 'stopped' ? { state: 'active' as const } : {}), ...input }, deps.now().toISOString());
    if (!updated) return sendError(res, 404, 'NOT_FOUND', 'no such event subscription');
    await deps.audit(`user:${actor.id}`, action, `event-subscription:${id}`, { changed: Object.keys(input), topics: updated.topics, state: updated.state, origin: new URL(updated.url).origin });
    sendJson(res, 200, { subscription: wire(updated, await head()) }, headers);
  };
  router.add('PATCH', `${PATH}/:id`, change('event-subscription.edit', ['label', 'url', 'topics', 'state']));
  router.add('POST', `${PATH}/:id/replay`, change('event-subscription.replay', ['from'], 'from is required: the seq of the first event to send again'));

  router.add('DELETE', `${PATH}/:id`, async (req, res, ctx) => {
    const actor = await editor(req, res);
    if (!actor) return;
    if (!await store.deleteEventSubscription(ctx.params.id!)) return sendError(res, 404, 'NOT_FOUND', 'no such event subscription');
    await deps.audit(`user:${actor.id}`, 'event-subscription.delete', `event-subscription:${ctx.params.id}`, {});
    res.writeHead(204, headers); res.end();
  });
}
