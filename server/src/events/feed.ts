// SPDX-License-Identifier: MPL-2.0
/**
 * The instance's event feed: what happened, to which record, in the audit log's order.
 *
 * Every event is one audit row, so the feed needs no second write and cannot disagree
 * with the log. An event is thin on purpose. It names the record and gives a few closed
 * facts about it, never a title, a file name, a person or an address: a receiver reads
 * the record itself with a token that may. Sign-ins, tokens, people, grants and policy
 * are not in the feed under any topic. The SIEM forwarder carries those.
 */
import type { AuditEvent } from '../audit/chain.ts';

/** Topic to the audit actions it sends. A trailing dot takes every action under it. */
export const EVENT_TOPICS = {
  deliveries: ['delivery.'],
  renders: ['render.create', 'render.cancel', 'render.retry', 'render.batch.', 'render.output.'],
  approvals: ['approval.submit', 'approval.approve', 'approval.reject', 'approval.revise', 'approval.withdraw'],
  library: ['catalog.submit', 'catalog.version', 'catalog.rollback', 'catalog.publication.accept', 'catalog.edit-submission'],
  brand: ['brand.edit.', 'brand.page.publish'],
  campaigns: ['campaign.'],
  projects: ['project.create', 'project.update', 'project.file-upload', 'project.file-rename', 'project.file-delete'],
  templates: ['programme.template.'],
} as const satisfies Record<string, readonly string[]>;
export type EventTopic = keyof typeof EVENT_TOPICS;
export const EVENT_TOPIC_NAMES = Object.keys(EVENT_TOPICS) as EventTopic[];

/** The only facts that leave, each a closed word, a number, an id or a digest. */
const FACTS = ['state', 'format', 'toolId', 'version', 'size', 'sha256', 'attempt', 'destinationId', 'approvalId', 'campaignId', 'editionId', 'projectId', 'renderId', 'reason'] as const;
const FACT = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export interface FeedEvent { id: string; seq: number; at: string; type: string; topic: EventTopic; subject: string; by: 'person' | 'agent' | 'service' | 'guest' | 'system'; facts: Record<string, string | number | boolean> }

export function topicOf(action: string): EventTopic | null {
  for (const topic of EVENT_TOPIC_NAMES) {
    if ((EVENT_TOPICS[topic] as readonly string[]).some((entry) => entry.endsWith('.') ? action.startsWith(entry) : action === entry)) return topic;
  }
  return null;
}

const KINDS: Record<string, FeedEvent['by']> = { user: 'person', agent: 'agent', service: 'service', guest: 'guest' };

/** The event one audit row makes, or null when no asked-for topic covers it. */
export function feedEvent(row: AuditEvent, topics: readonly EventTopic[]): FeedEvent | null {
  const topic = topicOf(row.action);
  // A subject that is not a plain record name could carry somebody's words.
  if (!topic || !topics.includes(topic) || !FACT.test(row.subject)) return null;
  const facts: FeedEvent['facts'] = {};
  for (const key of FACTS) {
    const value = row.payload?.[key];
    if (typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && FACT.test(value))) facts[key] = value;
  }
  const actor = row.actor.startsWith('user:svc_') ? 'service' : row.actor.split(':')[0]!;
  return { id: `evt_${row.seq}`, seq: row.seq, at: row.at, type: row.action, topic, subject: row.subject, by: KINDS[actor] ?? 'system', facts };
}

export const FEED_SCAN = 1000;

/** Events after `after`, at most `limit`, from at most FEED_SCAN rows. `cursor` is where to go on from. */
export async function readFeed(listAuditAfter: (after: number, limit: number) => Promise<AuditEvent[]>, after: number, topics: readonly EventTopic[], limit: number): Promise<{ events: FeedEvent[]; cursor: number; more: boolean }> {
  const rows = await listAuditAfter(after, FEED_SCAN);
  const events: FeedEvent[] = [];
  let cursor = after;
  for (const row of rows) {
    const event = feedEvent(row, topics);
    if (event && events.length === limit) return { events, cursor, more: true };
    if (event) events.push(event);
    cursor = row.seq;
  }
  return { events, cursor, more: rows.length === FEED_SCAN };
}
