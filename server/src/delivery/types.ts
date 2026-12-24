// SPDX-License-Identifier: MPL-2.0
/**
 * Organization-owned outbound delivery. Deliberately separate from catalog
 * providers (remote assets coming IN) and personal send targets (device-owned
 * credentials): a destination is a fixed place the instance is allowed to
 * write, and a delivery is one immutable request to put one permitted file there.
 */

export const DELIVERY_DESTINATION_KINDS = [
  's3',
  'webdav',
  'https',
  'brandfolder',
  'cloudinary',
  'optimizely-cmp',
  'git-pr',
  'bluesky',
  'mastodon',
  'linkedin',
  'discord',
  'facebook',
  'instagram',
  'threads',
  'tiktok',
  'youtube',
  'peertube',
  'misskey',
  'lemmy',
] as const;
export type DeliveryDestinationKind = (typeof DELIVERY_DESTINATION_KINDS)[number];

export interface ConfigDeliveryDestination {
  id: string;
  kind: DeliveryDestinationKind;
  label: string;
  /** The environment variable holding this destination's write credential. */
  credentialRef: string;
  enabled?: boolean;
  /** Absent or '*' exposes the destination to every otherwise-authorized member. */
  groups?: string[] | '*';
  /** Explicit allowlist; delivery never guesses whether a target accepts a format. */
  formats: string[];
  /** Per-destination ceiling, additionally bounded by delivery.maxBytes. */
  maxBytes?: number;
  /** Optional human review chain. Bytes stage first; provider egress waits for
   *  the terminal approved decision on the immutable delivery record. */
  approvalChain?: string;
  /** Explicit opt-in for verified shared-project originals. */
  projectFiles?: boolean;
  options: Record<string, unknown>;
}

/** The safe, pre-filtered descriptor sent to a connected shell. */
export interface DeliveryDestinationDescriptor {
  id: string;
  kind: DeliveryDestinationKind;
  label: string;
  formats: string[];
  maxBytes: number;
  visibility: 'private' | 'public';
  projectFiles?: true;
}

export type DeliveryState =
  | 'awaiting-approval'
  | 'queued'
  | 'delivering'
  | 'unresolved'
  | 'delivered'
  | 'failed'
  | 'rejected'
  | 'cancelled';

export interface DeliveryProgress {
  phase?:
    | 'creating'
    | 'created'
    | 'uploaded'
    | 'attached'
    | 'packet-creating'
    | 'packet-created'
    | 'committed'
    | 'pr-creating'
    | 'session'
    | 'blob-uploaded'
    | 'media-uploaded'
    | 'completed';
  remoteId?: string;
  taskAttached?: boolean;
  packetAssetId?: string;
  packetTaskAttached?: boolean;
  commitSha?: string;
  branch?: string;
  prUrl?: string;
  did?: string;
  handle?: string;
  blob?: Record<string, unknown>;
  uri?: string;
  cid?: string;
  mediaId?: string;
  statusId?: string;
  url?: string;
  assetUrn?: string;
  postUrn?: string;
  messageId?: string;
  /** Meta media container, reused while it is still being processed. */
  containerId?: string;
  /** TikTok publish request. Its bytes are already accepted. */
  publishId?: string;
  /** When the platform first answered that it was still processing. */
  pendingSince?: string;
}

/** Public totals for one published piece. Never a person, handle or follower list.
 *  An absent count means the platform does not report it, which is not zero. */
export interface DeliveryResultCounts {
  views?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  clicks?: number;
}

/** Latest totals read back for one delivery. */
export interface DeliveryResultRecord {
  deliveryId: string;
  counts: DeliveryResultCounts;
  /** Absent until a read has succeeded. */
  checkedAt?: string;
  nextCheckAt: string;
  failures: number;
}

/** Durable history for one immutable file and destination request. */
export interface DeliveryRecord {
  id: string;
  principal: string;
  destinationId: string;
  destinationVersion: string;
  name: string;
  format: string;
  contentType: string;
  size: number;
  sha256: string;
  /** Hash of destination/version and immutable source facts; used to police idempotency-key reuse. */
  requestHash: string;
  /** Private BlobStore reference for retry. Never serialized to a client. */
  sourceRef: string;
  /** Durable automation output this delivery consumes directly. Absent for a
   * manual shell upload. The referenced job cannot be deleted while retained. */
  sourceJobId?: string;
  /** Durable render this delivery consumes directly. Output retention keeps its
   * bytes while any delivery names the render. */
  sourceRenderId?: string;
  /** Private, immutable source identity, rechecked before every project-file egress. */
  projectSource?: { projectId: string; fileId: string; checksum: string };
  /** Private progress, never signed storage URLs or credentials. */
  providerProgress?: DeliveryProgress;
  state: DeliveryState;
  attempt: number;
  approvalId?: string;
  idempotencyKey?: string;
  remoteId?: string;
  url?: string;
  deliveredSha256?: string;
  transformation?: 'none' | 'provider-managed' | 'unknown';
  error?: string;
  createdAt: string;
  updatedAt: string;
  deliveredAt?: string;
  deliverNotBefore?: string;
  /** When retention removed this delivery's own copy of the file (delivery/upkeep.ts). */
  sourceRemovedAt?: string;
  packetBlobKey?: string;
  packetSha256?: string;
  campaignId?: string;
  editionId?: string;
}

export interface DeliveryPacketInput {
  bytes: Uint8Array;
  sha256: string;
  json?: Record<string, unknown>;
}

export interface DeliveryInput {
  deliveryId: string;
  progress?: DeliveryProgress;
  providerProgress?: DeliveryProgress;
  checkpoint?(progress: DeliveryProgress): Promise<void> | void;
  onProgress?(progress: DeliveryProgress): Promise<void> | void;
  /** Recheck current authority immediately before a remote write. */
  authorize?(): Promise<void>;
  bytes: Uint8Array;
  name: string;
  format: string;
  contentType: string;
  sha256: string;
  packet?: DeliveryPacketInput;
  /** A short-lived public HTTPS address for these exact bytes, for platforms
   *  that fetch media themselves. It answers only while this delivery runs. */
  mediaUrl?(): string;
}

export interface DeliveryReceipt {
  remoteId: string;
  url?: string;
  deliveredSha256?: string;
  transformation: 'none' | 'provider-managed' | 'unknown';
}

/** Server-only adapter. Credentials and provider options never cross this seam. */
export interface DeliveryProvider {
  readonly kind: DeliveryDestinationKind;
  deliver(input: DeliveryInput): Promise<DeliveryReceipt>;
  /** Read public totals for a post this adapter published. Null when the
   *  account or platform reports none. */
  readResults?(remoteId: string): Promise<DeliveryResultCounts | null>;
  /** Internal exact-object cleanup; no public delete-by-remote-id API exists. */
  revoke?(remoteId: string): Promise<void>;
}
