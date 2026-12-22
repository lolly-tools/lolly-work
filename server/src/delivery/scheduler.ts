// SPDX-License-Identifier: MPL-2.0
import type { DeliveryRecord } from './types.ts';
import type { Store } from '../store/types.ts';

export interface DeliverySchedulerDeps {
  store: Pick<Store, 'listDueDeliveries'>;
  runDelivery: (delivery: DeliveryRecord, supplied?: Uint8Array, nowIso?: string) => Promise<DeliveryRecord>;
  now?: () => Date;
  limit?: number;
}

export interface DeliveryDispatchSummary {
  checked: number;
  delivered: number;
  failed: number;
  unresolved: number;
  deliveries: DeliveryRecord[];
}

export interface DeliveryScheduler {
  tick: () => Promise<DeliveryDispatchSummary>;
  stop: () => void;
}

export const DEFAULT_DELIVERY_POLL_MS = 5_000;
export const DEFAULT_DELIVERY_BATCH_LIMIT = 25;
/** Wait between visits to a platform that is still processing the media. */
export const PENDING_RECHECK_MS = 30_000;
/** After this the delivery fails instead of waiting for the platform. */
export const DELIVERY_PENDING_LIMIT_MS = 2 * 3600_000;

export async function dispatchDueDeliveries(deps: DeliverySchedulerDeps): Promise<DeliveryDispatchSummary> {
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const due = (await deps.store.listDueDeliveries(nowIso, deps.limit ?? DEFAULT_DELIVERY_BATCH_LIMIT))
    .filter((item) => !item.providerProgress?.pendingSince || Date.parse(nowIso) - Date.parse(item.updatedAt) >= PENDING_RECHECK_MS);
  const settled: DeliveryRecord[] = [];
  let delivered = 0;
  let failed = 0;
  let unresolved = 0;
  for (const item of due) {
    const out = await deps.runDelivery(item, undefined, nowIso);
    settled.push(out);
    if (out.state === 'delivered') delivered++;
    else if (out.state === 'failed') failed++;
    else if (out.state === 'unresolved') unresolved++;
  }
  return { checked: due.length, delivered, failed, unresolved, deliveries: settled };
}

export function startDeliveryScheduler(
  deps: DeliverySchedulerDeps & { intervalMs?: number; onError?: (err: Error) => void },
): DeliveryScheduler {
  let running = false;
  const tick = async (): Promise<DeliveryDispatchSummary> => {
    if (running) return { checked: 0, delivered: 0, failed: 0, unresolved: 0, deliveries: [] };
    running = true;
    try {
      return await dispatchDueDeliveries(deps);
    } finally {
      running = false;
    }
  };
  const intervalMs = deps.intervalMs ?? DEFAULT_DELIVERY_POLL_MS;
  const timer = intervalMs > 0
    ? setInterval(() => {
        void tick().catch((err: unknown) => {
          deps.onError?.(err instanceof Error ? err : new Error(String(err)));
        });
      }, intervalMs)
    : null;
  timer?.unref();
  return {
    tick,
    stop: () => {
      if (timer) clearInterval(timer);
    },
  };
}
