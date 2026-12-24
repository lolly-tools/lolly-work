// SPDX-License-Identifier: MPL-2.0
/**
 * delivery/upkeep.ts over both stores: a delivery whose server stopped is settled once,
 * a live one never is, and retention removes only the copy a settled delivery staged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { dispatchDueDeliveries } from '../server/src/delivery/scheduler.ts';
import type { DeliveryRecord } from '../server/src/delivery/types.ts';
import { DELIVERY_STALLED_MS, keepDeliveryClaim, settleStalledDeliveries, sweepDeliveryFiles } from '../server/src/delivery/upkeep.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { withFreshPostgres } from './pg-test-schema.ts';
import type { Store } from '../server/src/store/types.ts';

const at = (ms: number) => new Date(Date.parse('2026-06-01T00:00:00.000Z') + ms).toISOString();
const DAY = 86_400_000;
let run = 0;

async function exercise(store: Store, other: Store): Promise<void> {
  const tag = `${process.pid}_${Date.now()}_${run++}`;
  const make = (name: string, extra: Partial<DeliveryRecord>): DeliveryRecord => {
    const id = `del_${name}_${tag}`;
    return { id, principal: 'user:person', destinationId: 'dam', destinationVersion: 'v', name: `${name}.png`, format: 'png', contentType: 'image/png', size: 1,
      sha256: 'a'.repeat(64), requestHash: 'b'.repeat(64), sourceRef: `delivery/${id}/source`, state: 'queued', attempt: 0, createdAt: at(0), updatedAt: at(0), ...extra };
  };
  const read = async (d: DeliveryRecord) => (await store.getDelivery(d.id, d.principal))!;

  // Two are being sent. One server keeps saying so, the other has gone.
  const gone = make('gone', {}), alive = make('alive', {});
  for (const d of [gone, alive]) { await store.putDelivery(d); assert.ok(await store.claimDelivery(d, at(0))); }
  const later = DELIVERY_STALLED_MS + 60_000;
  assert.equal(await store.touchDelivery(alive.id, 1, at(later - 1000)), true);
  assert.equal(await store.touchDelivery(alive.id, 2, at(later)), false, 'another attempt cannot speak for this one');
  const now = () => new Date(at(later));
  assert.deepEqual(await settleStalledDeliveries({ store, now: () => new Date(at(DELIVERY_STALLED_MS - 1000)) }), []);
  const told: string[] = [];
  const onSettled = async (d: DeliveryRecord) => { told.push(d.id); };
  const both = await Promise.all([store, other].map((s) => settleStalledDeliveries({ store: s, now, onSettled })));
  assert.deepEqual(both.flat().map((d) => d.id), [gone.id], 'one server settles it, once');
  assert.deepEqual(told, [gone.id]);
  assert.equal((await read(gone)).state, 'unresolved');
  assert.match((await read(gone)).error ?? '', /may have it/);
  assert.equal((await read(alive)).state, 'delivering');
  assert.equal(await store.claimDelivery(await read(gone), at(later)), null, 'nothing sends it again by itself');
  // The first server was only slow: its receipt still wins.
  await store.putDelivery({ ...gone, attempt: 1, state: 'delivered', remoteId: 'r1', updatedAt: at(later), deliveredAt: at(later) });
  assert.equal((await read(gone)).state, 'delivered');

  // Retention: settled and staged goes, everything else stays.
  const blobs = createMemoryBlobStore();
  const failed = make('failed', { state: 'failed', attempt: 1 });
  const recent = make('recent', { state: 'failed', attempt: 1, updatedAt: at(9.5 * DAY) });
  const waiting = make('waiting', { state: 'queued', deliverNotBefore: at(90 * DAY) });
  const shared = make('shared', { state: 'delivered', sourceRef: `renders/${tag}/out.png` });
  for (const d of [failed, recent, waiting, shared]) await store.putDelivery(d);
  for (const d of [failed, recent, waiting, shared, gone, alive]) await blobs.put(d.sourceRef, new Uint8Array([1]), 'image/png');
  const day10 = () => new Date(at(10 * DAY));
  assert.equal(await sweepDeliveryFiles({ store, blobs, days: 0, now: day10 }), 0, 'off keeps everything');
  assert.equal(await sweepDeliveryFiles({ store, blobs, days: 5, now: day10 }), 2);
  const held = async (d: DeliveryRecord) => !!(await blobs.get(d.sourceRef));
  assert.deepEqual(await Promise.all([failed, gone, recent, waiting, shared, alive].map(held)), [false, false, true, true, true, true]);
  assert.equal((await read(failed)).sourceRemovedAt, day10().toISOString());
  assert.equal(await store.claimDelivery(await read(failed), at(10 * DAY)), null, 'a retry has nothing to send');
  assert.equal(await sweepDeliveryFiles({ store, blobs, days: 5, now: day10 }), 0);

  // A file that could not be removed is tried again.
  const stuck = make('stuck', { state: 'cancelled' });
  await store.putDelivery(stuck); await blobs.put(stuck.sourceRef, new Uint8Array([1]), 'image/png');
  await assert.rejects(sweepDeliveryFiles({ store, blobs: { ...blobs, delete: async () => { throw new Error('storage away'); } }, days: 5, now: day10 }), /storage away/);
  assert.equal((await read(stuck)).sourceRemovedAt, undefined);
  assert.equal(await sweepDeliveryFiles({ store, blobs, days: 5, now: day10 }), 1);
}

test('memory store: stopped sends settle once, and retention takes only staged files', async () => {
  const store = createMemoryStore();
  await exercise(store, store);
});

test('Postgres: stopped sends settle once across two servers, and retention takes only staged files', { skip: !process.env.LW_TEST_DATABASE_URL && 'set LW_TEST_DATABASE_URL' }, async () => {
  const { createPostgresStore } = await import('../server/src/store/postgres.ts');
  await withFreshPostgres(process.env.LW_TEST_DATABASE_URL!, async (a) => {
    const b = await createPostgresStore(process.env.LW_TEST_DATABASE_URL!);
    try { await exercise(a, b); } finally { await b.close(); }
  });
});

test('a send keeps its claim fresh until it ends, and a batch reports what it settled', async () => {
  const beats: string[] = [];
  const stop = keepDeliveryClaim({ touchDelivery: async (id) => { beats.push(id); return true; } }, { id: 'del_1', attempt: 1 } as DeliveryRecord, () => new Date(), 5);
  await new Promise((r) => setTimeout(r, 40)); stop();
  const seen = beats.length; assert.ok(seen >= 2);
  await new Promise((r) => setTimeout(r, 25)); assert.equal(beats.length, seen);
  const summary = await dispatchDueDeliveries({ store: { listDueDeliveries: async () => [] }, runDelivery: async (d) => d, settleStalled: async () => [{ id: 'del_2', state: 'unresolved' } as DeliveryRecord] });
  assert.deepEqual([summary.checked, summary.unresolved, summary.deliveries.length], [1, 1, 1]);
});
