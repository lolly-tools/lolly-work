// SPDX-License-Identifier: MPL-2.0
/**
 * Read public totals back for published deliveries. Frequent on the first day,
 * then slower, and finished after thirty days. A failed read backs off and never
 * changes the delivery. Only totals are kept: no names, handles or audiences.
 */
import { destinationVersion } from './destinations.ts';
import { SOCIAL_DELIVERY_KINDS } from './social-common.ts';
import type { ConfigDeliveryDestination, DeliveryProvider, DeliveryRecord, DeliveryResultCounts, DeliveryResultRecord } from './types.ts';
import type { Store } from '../store/types.ts';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const RESULTS_FIRST_CHECK_MS = 15 * 60_000;
export const RESULTS_WINDOW_MS = 30 * DAY;
export const RESULTS_POLL_MS = 60_000;

export function nextResultCheck(deliveredAt: string, now: number, failures: number): string {
  const age = now - Date.parse(deliveredAt);
  const usual = age < DAY ? HOUR : age < 7 * DAY ? 6 * HOUR : DAY;
  const wait = failures ? Math.max(usual, Math.min(DAY, HOUR * 2 ** Math.min(failures, 5))) : usual;
  return new Date(now + wait).toISOString();
}

export type DeliveryResultWire = DeliveryResultCounts & { checkedAt: string | null };
export const deliveryResultWire = (result: DeliveryResultRecord): DeliveryResultWire => ({ ...result.counts, checkedAt: result.checkedAt ?? null });

export interface ResultCollector { sweep(): Promise<{ checked: number; failed: number }> }

export function createResultCollector(deps: {
  store: Pick<Store, 'listDueDeliveryResults' | 'putDeliveryResult'>;
  destinations: ReadonlyMap<string, ConfigDeliveryDestination>;
  providerFor(destination: ConfigDeliveryDestination): DeliveryProvider;
  now(): Date;
  limit?: number;
}): ResultCollector {
  let running = false;
  const read = async (delivery: DeliveryRecord, previous: DeliveryResultRecord | null): Promise<boolean> => {
    const destination = deps.destinations.get(delivery.destinationId);
    const at = deps.now();
    const failures = previous?.failures ?? 0;
    let counts: DeliveryResultCounts | null = null;
    let failed = false;
    // A changed destination may be another server, where this id is someone else's post.
    if (destination && destinationVersion(destination) === delivery.destinationVersion) {
      try { counts = await deps.providerFor(destination).readResults?.(delivery.remoteId!) ?? null; } catch { failed = true; }
    }
    const nextFailures = failed ? failures + 1 : 0;
    await deps.store.putDeliveryResult({
      deliveryId: delivery.id,
      counts: counts ?? previous?.counts ?? {},
      ...(counts ? { checkedAt: at.toISOString() } : previous?.checkedAt ? { checkedAt: previous.checkedAt } : {}),
      nextCheckAt: nextResultCheck(delivery.deliveredAt!, at.getTime(), nextFailures),
      failures: nextFailures,
    });
    return !failed;
  };
  return {
    async sweep() {
      if (running) return { checked: 0, failed: 0 };
      running = true;
      try {
        const now = deps.now().getTime();
        const ids = [...deps.destinations.values()].filter((d) => d.enabled === true && SOCIAL_DELIVERY_KINDS.has(d.kind)).map((d) => d.id);
        if (!ids.length) return { checked: 0, failed: 0 };
        const due = await deps.store.listDueDeliveryResults({
          destinationIds: ids, now: new Date(now).toISOString(),
          deliveredAfter: new Date(now - RESULTS_WINDOW_MS).toISOString(),
          deliveredBefore: new Date(now - RESULTS_FIRST_CHECK_MS).toISOString(),
          limit: deps.limit ?? 25,
        });
        let failed = 0;
        for (const item of due) if (!await read(item.delivery, item.result)) failed++;
        return { checked: due.length, failed };
      } finally { running = false; }
    },
  };
}
