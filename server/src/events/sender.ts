// SPDX-License-Identifier: MPL-2.0
/**
 * Sends each subscription its events, in order, signed like every other callback.
 *
 * A receiver gets batches. Work moves the cursor only after a 2xx answer, so a batch the
 * receiver may not have seen is sent again, and an event can arrive twice: `evt_<seq>` is
 * the same each time. A receiver that fails for about a day is stopped and its owner told.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Store } from '../store/types.ts';
import { readFeed } from './feed.ts';
import type { EventSubscriptionRecord } from './store.ts';

export const EVENT_BATCH = 50;
export const EVENT_POLL_MS = 5_000;
/** The wait after each failure in a row. The last one repeats until MAX_FAILURES. */
export const EVENT_RETRY_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000];
export const EVENT_MAX_FAILURES = 28;

export interface EventSenderDeps {
  store: Pick<Store, 'claimEventSubscription' | 'settleEventSubscription' | 'listAuditAfter' | 'getAuditAnchor'>;
  secret?: string;
  instance: string;
  allowed: (url: string) => boolean;
  now: () => Date;
  fetchImpl?: typeof fetch;
  onStopped?: (subscription: EventSubscriptionRecord) => Promise<void>;
}
export interface EventSender { tick(): Promise<number>; start(intervalMs?: number): () => void }

export function createEventSender(deps: EventSenderDeps): EventSender {
  const owner = randomUUID();
  const { store, now } = deps;
  const after = (ms: number) => new Date(now().getTime() + ms).toISOString();

  /** One batch for one subscription. Returns how many events the receiver took, or null when it is caught up. */
  const send = async (subscription: EventSubscriptionRecord): Promise<number | null> => {
    const anchor = await store.getAuditAnchor();
    // Retention may have removed rows this receiver never got. It is told, not left to guess.
    const lostThrough = anchor && anchor.seq > subscription.cursor ? anchor.seq : null;
    const page = await readFeed((from, limit) => store.listAuditAfter(from, limit), subscription.cursor, subscription.topics, EVENT_BATCH);
    const settle = (result: Partial<EventSubscriptionRecord>) => store.settleEventSubscription(subscription.id, owner, {
      cursor: subscription.cursor, failures: 0, state: 'active', nextAttemptAt: after(EVENT_POLL_MS), ...result });
    if (!page.events.length && !lostThrough) {
      await settle({ cursor: page.cursor, ...(page.more ? { nextAttemptAt: now().toISOString() } : {}) });
      return page.more ? 0 : null;
    }
    let error: string | null = null;
    if (!deps.secret) error = 'No webhook signing secret is configured.';
    else if (!deps.allowed(subscription.url)) error = 'This instance does not approve this address (automation.callbacks.allowedOrigins).';
    else {
      const body = JSON.stringify({ format: 'lolly-work-events', version: 1, instance: deps.instance, subscriptionId: subscription.id,
        events: page.events, cursor: page.cursor, ...(lostThrough ? { removedThroughSeq: lostThrough } : {}) });
      const timestamp = String(Date.now());
      const signature = createHmac('sha256', deps.secret).update(`${timestamp}.${body}`).digest('hex');
      try {
        const response = await (deps.fetchImpl ?? fetch)(subscription.url, {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(10_000),
          headers: { 'content-type': 'application/json', 'x-lolly-timestamp': timestamp, 'x-lolly-signature': `sha256=${signature}`,
            'x-lolly-delivery-id': `${subscription.id}.${page.events[0]?.seq ?? lostThrough}` },
        });
        await response.body?.cancel().catch(() => {});
        if (!response.ok) error = `The receiver answered ${response.status}.`;
      } catch (cause) { error = `The request did not complete (${cause instanceof Error ? cause.message : String(cause)}).`; }
    }
    if (error) {
      const failures = subscription.failures + 1;
      const stopped = failures >= EVENT_MAX_FAILURES;
      const kept = await settle({ failures, lastError: error, state: stopped ? 'stopped' : 'active',
        nextAttemptAt: after(EVENT_RETRY_MS[Math.min(failures, EVENT_RETRY_MS.length) - 1]!) });
      if (kept && stopped) await deps.onStopped?.({ ...subscription, failures, lastError: error, state: 'stopped' });
      return 0;
    }
    await settle({ cursor: page.cursor, lastSentAt: now().toISOString(), nextAttemptAt: page.more ? now().toISOString() : after(EVENT_POLL_MS) });
    return page.events.length;
  };

  let running = false;
  const tick = async (): Promise<number> => {
    if (running) return 0;
    running = true;
    let sent = 0;
    try {
      for (let i = 0; i < 100; i++) {
        const subscription = await store.claimEventSubscription(owner, now().toISOString(), 60_000);
        if (!subscription) break;
        sent += await send(subscription) ?? 0;
      }
    } finally { running = false; }
    return sent;
  };
  return {
    tick,
    start(intervalMs = EVENT_POLL_MS) {
      const timer = setInterval(() => { void tick().catch((error: Error) => console.error(`[lolly-work] sending events failed: ${error.message}`)); }, intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
