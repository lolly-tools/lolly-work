// SPDX-License-Identifier: MPL-2.0
/** What a reviewer decides about when a delivery waits for approval: the file, where
 * it goes and the words posted with it. It is read from the delivery record each
 * time, never from the request, so the reviewer reads what the provider will get. */
import { type Approval, isTerminal } from '../approvals/engine.ts';
import { type BlobStore, readBlobBody } from '../blobs/types.ts';
import { loadReleasePacket } from '../campaigns/packet.ts';
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { Store } from '../store/types.ts';
import { type SocialEditorial, extractDeliveryEditorial } from './social-common.ts';
import type { ConfigDeliveryDestination, DeliveryRecord } from './types.ts';

export interface DeliveryReviewSubject {
  deliveryId: string;
  destinationId: string;
  destinationLabel: string;
  name: string;
  format: string;
  contentType: string;
  size: number;
  sha256: string;
  deliverNotBefore?: string;
  /** The words the destination gets, as its adapter reads them. */
  post?: SocialEditorial;
  /** The stored words could not be read, so nobody can approve them yet. */
  postUnreadable?: true;
  /** Over everything above plus the destination version and the packet digest. */
  digest: string;
}

export const deliveryFileUrl = (approvalId: string): string => `/api/v1/approvals/${encodeURIComponent(approvalId)}/delivery-file`;

export interface DeliveryReviews {
  /** The approval with its delivery on it. A decided one keeps what was decided. */
  withSubject(approval: Approval): Promise<Approval>;
  /** The exact bytes that would be sent, or null once they are gone or changed. */
  file(approval: Approval): Promise<{ delivery: DeliveryRecord; bytes: Uint8Array } | null>;
}

export function createDeliveryReviews(deps: {
  store: Store; blobs: BlobStore; destinations: ReadonlyMap<string, ConfigDeliveryDestination>;
}): DeliveryReviews {
  const { store, blobs, destinations } = deps;
  const deliveryOf = async (approval: Approval): Promise<DeliveryRecord | null> => {
    if (approval.subjectType !== 'delivery') return null;
    const delivery = await store.findDelivery(approval.subjectRef);
    return delivery?.approvalId === approval.id ? delivery : null;
  };
  const wordsOf = async (delivery: DeliveryRecord): Promise<Pick<DeliveryReviewSubject, 'post' | 'postUnreadable'>> => {
    if (!delivery.packetBlobKey || !delivery.packetSha256) return {};
    try {
      const packet = await loadReleasePacket(blobs, delivery.packetBlobKey, delivery.packetSha256);
      const post = extractDeliveryEditorial({ packet });
      return post && Object.keys(post).length ? { post } : {};
    } catch { return { postUnreadable: true }; }
  };
  return {
    async withSubject(approval) {
      if (approval.subjectType !== 'delivery' || isTerminal(approval.state)) return approval;
      const delivery = await deliveryOf(approval);
      if (!delivery) return approval;
      const facts = {
        deliveryId: delivery.id, destinationId: delivery.destinationId,
        destinationLabel: destinations.get(delivery.destinationId)?.label ?? delivery.destinationId,
        name: delivery.name, format: delivery.format, contentType: delivery.contentType,
        size: delivery.size, sha256: delivery.sha256,
        ...(delivery.deliverNotBefore ? { deliverNotBefore: delivery.deliverNotBefore } : {}),
        ...await wordsOf(delivery),
      };
      const digest = sha256Hex(canonicalJson({
        ...facts, destinationVersion: delivery.destinationVersion, packetSha256: delivery.packetSha256 ?? null,
      }));
      return { ...approval, deliveryReview: { ...facts, digest } };
    },
    async file(approval) {
      const delivery = await deliveryOf(approval);
      if (!delivery) return null;
      if (delivery.sourceRenderId) {
        const output = (await store.getRender(delivery.sourceRenderId, delivery.principal))?.output;
        if (!output || output.revokedAt || output.expiredAt) return null;
      }
      const stored = await blobs.get(delivery.sourceRef);
      if (!stored) return null;
      const bytes = new Uint8Array(await readBlobBody(stored.body, delivery.size + 1));
      return bytes.byteLength === delivery.size && sha256Hex(bytes) === delivery.sha256 ? { delivery, bytes } : null;
    },
  };
}
