// SPDX-License-Identifier: MPL-2.0
/**
 * What keeps deliveries honest when a server stops, and small when they finish.
 *
 * A server that sends a file says so every minute (`touchDelivery`). When that stops
 * for ten minutes the server is gone, and any replica settles the delivery as
 * `unresolved`: the platform may have the file, so nothing sends it again by itself.
 * If the first server was only slow, its own receipt still replaces that answer.
 *
 * A file staged for a delivery is there for a retry. `policy.retention.deliveryFileDays`
 * removes it that many days after the delivery settled (0 keeps it, the default). A file
 * a delivery sends by reference belongs to its render or job, and is never touched here.
 */
import type { BlobStore } from '../blobs/types.ts';
import type { Store } from '../store/types.ts';
import type { DeliveryRecord } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_BATCH = 500;
const SWEEP_ROUNDS = 20;
export const DELIVERY_HEARTBEAT_MS = 60_000;
export const DELIVERY_STALLED_MS = 10 * 60_000;
export const STALLED_DELIVERY_ERROR = 'The server stopped while this was being sent, so the destination may have it. Check there before you send it again.';

/** Keep the claim on one attempt fresh while it runs. Call the result to stop. */
export function keepDeliveryClaim(store: Pick<Store, 'touchDelivery'>, delivery: DeliveryRecord, now: () => Date, everyMs = DELIVERY_HEARTBEAT_MS): () => void {
  const timer = setInterval(() => {
    void store.touchDelivery(delivery.id, delivery.attempt, now().toISOString()).catch(() => { /* the next beat tries again */ });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

export interface StalledDeliveryDeps {
  store: Pick<Store, 'settleStalledDeliveries' | 'appendAudit'>;
  now: () => Date;
  onSettled?: (delivery: DeliveryRecord) => Promise<void>;
  limit?: number;
}

/** Settle deliveries whose server went away. Each is taken by one replica only. */
export async function settleStalledDeliveries({ store, now, onSettled, limit = 25 }: StalledDeliveryDeps): Promise<DeliveryRecord[]> {
  const at = now();
  const settled = await store.settleStalledDeliveries(new Date(at.getTime() - DELIVERY_STALLED_MS).toISOString(), at.toISOString(), STALLED_DELIVERY_ERROR, limit);
  for (const delivery of settled) {
    await store.appendAudit({ at: at.toISOString(), actor: 'system', action: 'delivery.unresolved', subject: `delivery:${delivery.id}`,
      payload: { destinationId: delivery.destinationId, name: delivery.name, format: delivery.format, sha256: delivery.sha256, attempt: delivery.attempt, reason: 'server-stopped' } });
    await onSettled?.(delivery);
  }
  return settled;
}

export type DeliveryFileStore = Pick<Store, 'markDeliverySourcesRemoved' | 'unmarkDeliverySource'>;

/** One bounded pass over settled deliveries. Returns how many files went. */
export async function sweepDeliveryFiles({ store, blobs, days, now = () => new Date(), limit = SWEEP_BATCH }: { store: DeliveryFileStore; blobs: BlobStore; days: number; now?: () => Date; limit?: number }): Promise<number> {
  if (!(days > 0)) return 0;
  const at = now().getTime();
  // Marked first: a retry of a marked delivery is refused, so no send can lose its file part-way.
  const marked = await store.markDeliverySourcesRemoved(new Date(at - days * DAY_MS).toISOString(), new Date(at).toISOString(), limit);
  let removed = 0;
  let failure: unknown;
  for (const { id, sourceRef } of marked) {
    try { await blobs.delete(sourceRef); removed++; }
    catch (error) { failure = error; await store.unmarkDeliverySource(id); }
  }
  if (failure) throw failure;
  return removed;
}

/** Boot and daily, on the long-lived server only. Nothing is scheduled while retention is off. */
export function scheduleDeliveryFileSweep(
  store: DeliveryFileStore, blobs: BlobStore, days: number,
  { intervalMs = DAY_MS, log = console }: { intervalMs?: number; log?: Pick<Console, 'log' | 'error'> } = {},
): { first: Promise<void>; stop: () => void } {
  if (!(days > 0)) return { first: Promise.resolve(), stop: () => {} };
  let running = false;
  const pass = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      let removed = 0;
      for (let round = 0; round < SWEEP_ROUNDS; round++) {
        const n = await sweepDeliveryFiles({ store, blobs, days });
        removed += n;
        if (n < SWEEP_BATCH) break;
      }
      if (removed) log.log(`[lolly-work] delivery file retention: ${removed} removed`);
    } catch (error) {
      log.error(`[lolly-work] delivery file retention failed: ${(error as Error).message}`);
    } finally { running = false; }
  };
  const timer = setInterval(() => void pass(), intervalMs);
  timer.unref();
  return { first: pass(), stop: () => clearInterval(timer) };
}
