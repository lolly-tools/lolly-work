// SPDX-License-Identifier: MPL-2.0
import { readBlobBody, type BlobStore } from '../blobs/types.ts';
import { normalizeHashtags } from '../delivery/social-common.ts';
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import { parseBoundedJson } from '../lib/safe-json.ts';
import type { DeliveryPacketInput } from '../delivery/types.ts';
import type { RenderRecord } from '../renders/types.ts';
import { cellMatchesSelector } from './slices.ts';
import type {
  CampaignCellEditorial,
  CampaignCellRecord,
  CampaignEditionRecord,
  CampaignRecord,
  CampaignSliceApprovalRecord,
  CmpBriefSnapshot,
  DataBindingSnapshot,
} from './types.ts';

export const RELEASE_PACKET_SCHEMA = 'lolly/release-packet-v1' as const;
export const MAX_PACKET_BYTES = 2 * 1024 * 1024;
export const MAX_EDITORIAL_HEADER_BYTES = 8192;

const SECRET_LIKE_KEY = /(?:secret|password|passwd|token|api[_-]?key|private[_-]?key|authorization|credential|cookie|bearer|webhook)/i;
const ALLOWED_EDITORIAL_HEADER_KEYS = new Set([
  'title',
  'postCopy',
  'altText',
  'ctaLabel',
  'utmUrl',
  'hashtags',
  'firstComment',
  'channel',
  'aiGenerated',
  'contentWarning',
  'publishAt',
  'timezone',
  'embargoUntil',
]);

export interface ParsedEditorialHeader {
  editorial: CampaignCellEditorial;
  publishAt?: string;
  timezone?: string;
  embargoUntil?: string;
}

export class EditorialValidationError extends Error {
  readonly code = 'INVALID_INPUT';
  constructor(message: string) {
    super(message);
    this.name = 'EditorialValidationError';
  }
}

function rejectSecretKeysDeep(value: unknown, depth = 0): void {
  if (depth > 8 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) rejectSecretKeysDeep(item, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_LIKE_KEY.test(k)) {
      throw new EditorialValidationError(`editorial metadata rejects secret-like key "${k}"`);
    }
    rejectSecretKeysDeep(v, depth + 1);
  }
}

export function validateUtmUrl(raw: unknown, fieldName = 'utmUrl'): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 2048 || /[\s\u0000-\u001f\u007f]/.test(raw.trim())) {
    throw new EditorialValidationError(`${fieldName} must be an http(s) URL of at most 2048 characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new EditorialValidationError(`${fieldName} must be a valid http(s) URL`);
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    throw new EditorialValidationError(`${fieldName} must use http(s) without embedded credentials`);
  }
  return parsed.toString();
}

export function normalizeCellEditorial(raw: unknown, opts?: { allowEmptyClear?: boolean }): CampaignCellEditorial {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EditorialValidationError('editorial must be an object');
  }
  rejectSecretKeysDeep(raw);
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['title', 'postCopy', 'altText', 'ctaLabel', 'utmUrl', 'hashtags', 'firstComment', 'channel', 'aiGenerated', 'contentWarning']);
  if (obj.aiGenerated !== undefined && obj.aiGenerated !== null && typeof obj.aiGenerated !== 'boolean') {
    throw new EditorialValidationError('editorial.aiGenerated must be true or false');
  }
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new EditorialValidationError(`unknown editorial field "${k}"`);
    }
  }
  const cleanStr = (val: unknown, name: string, maxLen: number): string | undefined => {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== 'string') throw new EditorialValidationError(`editorial.${name} must be a string`);
    if (/[\u0000]/.test(val)) throw new EditorialValidationError(`editorial.${name} contains invalid control characters`);
    const trimmed = val.trim();
    if (trimmed.length > maxLen) {
      throw new EditorialValidationError(`editorial.${name} exceeds ${maxLen} characters`);
    }
    if (!trimmed) return opts?.allowEmptyClear ? '' : undefined;
    return trimmed;
  };

  const title = cleanStr(obj.title, 'title', 300);
  const postCopy = cleanStr(obj.postCopy, 'postCopy', 5000);
  const altText = cleanStr(obj.altText, 'altText', 2000);
  const ctaLabel = cleanStr(obj.ctaLabel, 'ctaLabel', 120);
  const firstComment = cleanStr(obj.firstComment, 'firstComment', 2000);
  const channel = cleanStr(obj.channel, 'channel', 64);
  const contentWarning = cleanStr(obj.contentWarning, 'contentWarning', 200);
  if (channel && !/^[A-Za-z0-9_.-]+$/.test(channel)) {
    throw new EditorialValidationError('editorial.channel must contain only letters, digits, dots, underscores, or hyphens');
  }

  let utmUrl: string | undefined;
  if (obj.utmUrl !== undefined && obj.utmUrl !== null) {
    if (typeof obj.utmUrl !== 'string') throw new EditorialValidationError('editorial.utmUrl must be a string');
    if (!obj.utmUrl.trim()) {
      utmUrl = opts?.allowEmptyClear ? '' : undefined;
    } else {
      utmUrl = validateUtmUrl(obj.utmUrl, 'editorial.utmUrl');
    }
  }

  let hashtags: string[] | undefined;
  if (obj.hashtags !== undefined && obj.hashtags !== null) {
    if (!Array.isArray(obj.hashtags) || obj.hashtags.length > 30) {
      throw new EditorialValidationError('editorial.hashtags must be an array of at most 30 strings');
    }
    for (const item of obj.hashtags) {
      if (typeof item !== 'string' || item.length > 100 || /[\u0000-\u001f\u007f]/.test(item)) {
        throw new EditorialValidationError('each hashtag must be a printable string of at most 100 characters');
      }
    }
    hashtags = normalizeHashtags(obj.hashtags);
  }

  return {
    ...(title !== undefined ? { title } : {}),
    ...(postCopy !== undefined ? { postCopy } : {}),
    ...(altText !== undefined ? { altText } : {}),
    ...(ctaLabel !== undefined ? { ctaLabel } : {}),
    ...(utmUrl !== undefined ? { utmUrl } : {}),
    ...(hashtags !== undefined ? { hashtags } : {}),
    ...(firstComment !== undefined ? { firstComment } : {}),
    ...(channel !== undefined ? { channel: channel.toLowerCase() } : {}),
    ...(typeof obj.aiGenerated === 'boolean' ? { aiGenerated: obj.aiGenerated } : {}),
    ...(contentWarning !== undefined ? { contentWarning } : {}),
  };
}

export function parseEditorialHeader(rawHeader: string | string[] | undefined): ParsedEditorialHeader | undefined {
  if (rawHeader === undefined) return undefined;
  if (Array.isArray(rawHeader)) {
    throw new EditorialValidationError('at most one x-lolly-editorial header may be provided');
  }
  const trimmed = rawHeader.trim();
  if (!trimmed) return undefined;
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_EDITORIAL_HEADER_BYTES) {
    throw new EditorialValidationError(`x-lolly-editorial exceeds ${MAX_EDITORIAL_HEADER_BYTES} bytes`);
  }
  if (!/^[A-Za-z0-9_-]+=*$/.test(trimmed)) {
    throw new EditorialValidationError('x-lolly-editorial must be base64url-encoded UTF-8 JSON');
  }
  const decoded = Buffer.from(trimmed, 'base64url');
  if (!decoded.byteLength || decoded.byteLength > MAX_EDITORIAL_HEADER_BYTES) {
    throw new EditorialValidationError(`x-lolly-editorial decoded payload exceeds ${MAX_EDITORIAL_HEADER_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = parseBoundedJson(decoded.toString('utf8'));
  } catch {
    throw new EditorialValidationError('x-lolly-editorial is not valid UTF-8 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EditorialValidationError('x-lolly-editorial must decode to a JSON object');
  }
  rejectSecretKeysDeep(parsed);
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_EDITORIAL_HEADER_KEYS.has(key)) {
      throw new EditorialValidationError(`x-lolly-editorial carries unsupported field "${key}"`);
    }
  }

  const editorialSub: Record<string, unknown> = {};
  for (const key of ['title', 'postCopy', 'altText', 'ctaLabel', 'utmUrl', 'hashtags', 'firstComment', 'channel', 'aiGenerated', 'contentWarning'] as const) {
    if (obj[key] !== undefined) editorialSub[key] = obj[key];
  }
  const editorial = normalizeCellEditorial(editorialSub);

  let publishAt: string | undefined;
  if (obj.publishAt !== undefined && obj.publishAt !== null && obj.publishAt !== '') {
    if (typeof obj.publishAt !== 'string' || !Number.isFinite(Date.parse(obj.publishAt))) {
      throw new EditorialValidationError('x-lolly-editorial publishAt must be a valid ISO-8601 timestamp');
    }
    publishAt = new Date(Date.parse(obj.publishAt)).toISOString();
  }

  let embargoUntil: string | undefined;
  if (obj.embargoUntil !== undefined && obj.embargoUntil !== null && obj.embargoUntil !== '') {
    if (typeof obj.embargoUntil !== 'string' || !Number.isFinite(Date.parse(obj.embargoUntil))) {
      throw new EditorialValidationError('x-lolly-editorial embargoUntil must be a valid ISO-8601 timestamp');
    }
    embargoUntil = new Date(Date.parse(obj.embargoUntil)).toISOString();
  }

  let timezone: string | undefined;
  if (obj.timezone !== undefined && obj.timezone !== null && obj.timezone !== '') {
    if (typeof obj.timezone !== 'string' || obj.timezone.trim().length > 64 || !/^[A-Za-z0-9_./+-]+$/.test(obj.timezone.trim())) {
      throw new EditorialValidationError('x-lolly-editorial timezone is invalid');
    }
    timezone = obj.timezone.trim();
  }

  return {
    editorial,
    ...(publishAt ? { publishAt } : {}),
    ...(timezone ? { timezone } : {}),
    ...(embargoUntil ? { embargoUntil } : {}),
  };
}

export interface ReleasePacketEditorial {
  title: string | null;
  postCopy: string | null;
  altText: string | null;
  ctaLabel: string | null;
  utmUrl: string | null;
  hashtags: string[];
  firstComment: string | null;
  channel: string | null;
  aiGenerated?: true;
  contentWarning?: string;
}

export interface ReleasePacketV1 {
  schema: typeof RELEASE_PACKET_SCHEMA;
  deliveryId: string;
  createdAt: string;
  campaign: {
    id: string;
    name: string;
    editionId: string;
    editionNumber: number;
    cellKey: string;
    coordinates: Record<string, string>;
  } | null;
  artifact: {
    name: string;
    format: string;
    contentType: string;
    size: number;
    sha256: string;
    renderId: string | null;
    reusedFromEditionId: string | null;
    dependencyHash: string | null;
    evidenceId: string | null;
  };
  inputs: {
    toolId: string | null;
    resolvedInputs: Record<string, unknown>;
    bindingRowDigest: string | null;
    sourceSnapshots: DataBindingSnapshot[];
    cmpBrief: CmpBriefSnapshot | null;
  } | null;
  editorial?: ReleasePacketEditorial;
  approvals: Array<{
    sliceKey: string;
    selector: Record<string, string>;
    state: string;
    cellsDigest: string;
    approvalId: string | null;
    decidedBy: string | null;
    carriedFromEditionId: string | null;
    updatedAt: string;
  }>;
  schedule: {
    targetAt: string | null;
    publishAt: string | null;
    deliverNotBefore: string | null;
    embargoUntil?: string | null;
    expiresAt?: string | null;
    timezone?: string | null;
    destinationId?: string | null;
    scheduleStatus?: string | null;
  };
}

function packetEditorialFrom(
  ed: CampaignCellEditorial | undefined,
  fallbackChannel?: string,
): ReleasePacketEditorial | undefined {
  const channel = ed?.channel?.trim() || fallbackChannel?.trim() || null;
  const hashtags = ed?.hashtags?.length ? [...ed.hashtags] : [];
  const hasAny = Boolean(
    ed?.title || ed?.postCopy || ed?.altText || ed?.ctaLabel || ed?.utmUrl || ed?.firstComment || ed?.aiGenerated || ed?.contentWarning || channel || hashtags.length,
  );
  if (!hasAny) return undefined;
  return {
    title: ed?.title ?? null,
    postCopy: ed?.postCopy ?? null,
    altText: ed?.altText ?? null,
    ctaLabel: ed?.ctaLabel ?? null,
    utmUrl: ed?.utmUrl ?? null,
    hashtags,
    firstComment: ed?.firstComment ?? null,
    channel,
    ...(ed?.aiGenerated ? { aiGenerated: true as const } : {}),
    ...(ed?.contentWarning ? { contentWarning: ed.contentWarning } : {}),
  };
}

export function packetBlobKeyFor(deliveryId: string): string {
  return `deliveries/${deliveryId}/packet.json`;
}

export function buildReleasePacket(params: {
  deliveryId: string;
  createdAt: string;
  campaign: CampaignRecord;
  edition: CampaignEditionRecord;
  cell: CampaignCellRecord;
  render: RenderRecord;
  name: string;
  format: string;
  contentType: string;
  size: number;
  sha256: string;
  sliceApprovals: readonly CampaignSliceApprovalRecord[];
  deliverNotBefore?: string;
  destinationId?: string;
}): { packet: ReleasePacketV1; bytes: Uint8Array; sha256: string; blobKey: string } {
  const coveringApprovals = params.sliceApprovals
    .filter((sa) => cellMatchesSelector(params.cell, sa.selector))
    .sort((a, b) => a.sliceKey.localeCompare(b.sliceKey))
    .map((sa) => ({
      sliceKey: sa.sliceKey,
      selector: structuredClone(sa.selector),
      state: sa.state,
      cellsDigest: sa.cellsDigest,
      approvalId: sa.approvalId ?? null,
      decidedBy: sa.decidedBy ?? null,
      carriedFromEditionId: sa.carriedFromEditionId ?? null,
      updatedAt: sa.updatedAt,
    }));

  const editorialBlock = packetEditorialFrom(params.cell.editorial, params.cell.coordinates.channel);

  const packet: ReleasePacketV1 = {
    schema: RELEASE_PACKET_SCHEMA,
    deliveryId: params.deliveryId,
    createdAt: params.createdAt,
    campaign: {
      id: params.campaign.id,
      name: params.campaign.name,
      editionId: params.edition.id,
      editionNumber: params.edition.editionNumber,
      cellKey: params.cell.cellKey,
      coordinates: structuredClone(params.cell.coordinates),
    },
    artifact: {
      name: params.name,
      format: params.format,
      contentType: params.contentType,
      size: params.size,
      sha256: params.sha256,
      renderId: params.render.id,
      reusedFromEditionId: params.cell.reusedFromEditionId ?? null,
      dependencyHash: params.cell.dependencyHash,
      evidenceId: params.render.output?.evidence?.id ?? null,
    },
    inputs: {
      toolId: params.cell.toolId,
      resolvedInputs: structuredClone(params.cell.resolvedInputs),
      bindingRowDigest: params.cell.bindingRowDigest ?? null,
      sourceSnapshots: structuredClone(params.edition.sourceSnapshots),
      cmpBrief: params.edition.cmpBrief ? structuredClone(params.edition.cmpBrief) : null,
    },
    ...(editorialBlock ? { editorial: editorialBlock } : {}),
    approvals: coveringApprovals,
    schedule: {
      targetAt: params.cell.targetAt ?? params.edition.targetAt ?? params.campaign.targetAt ?? null,
      publishAt: params.cell.publishAt ?? params.edition.publishAt ?? params.campaign.publishAt ?? null,
      deliverNotBefore: params.deliverNotBefore ?? null,
      embargoUntil: params.cell.embargoUntil ?? null,
      expiresAt: params.cell.expiresAt ?? null,
      timezone: params.cell.timezone ?? null,
      destinationId: params.destinationId ?? params.cell.destinationId ?? null,
      scheduleStatus: params.cell.scheduleStatus ?? 'planned',
    },
  };

  const jsonText = canonicalJson(packet);
  const bytes = new Uint8Array(Buffer.from(jsonText, 'utf8'));
  const sha256 = sha256Hex(bytes);
  return {
    packet,
    bytes,
    sha256,
    blobKey: packetBlobKeyFor(params.deliveryId),
  };
}

export function buildDirectReleasePacket(params: {
  deliveryId: string;
  createdAt: string;
  destinationId: string;
  name: string;
  format: string;
  contentType: string;
  size: number;
  sha256: string;
  parsedEditorial: ParsedEditorialHeader;
  deliverNotBefore?: string;
}): { packet: ReleasePacketV1; bytes: Uint8Array; sha256: string; blobKey: string } {
  const editorialBlock = packetEditorialFrom(params.parsedEditorial.editorial);
  const packet: ReleasePacketV1 = {
    schema: RELEASE_PACKET_SCHEMA,
    deliveryId: params.deliveryId,
    createdAt: params.createdAt,
    campaign: null,
    artifact: {
      name: params.name,
      format: params.format,
      contentType: params.contentType,
      size: params.size,
      sha256: params.sha256,
      renderId: null,
      reusedFromEditionId: null,
      dependencyHash: null,
      evidenceId: null,
    },
    inputs: null,
    ...(editorialBlock ? { editorial: editorialBlock } : {}),
    approvals: [],
    schedule: {
      targetAt: null,
      publishAt: params.parsedEditorial.publishAt ?? null,
      deliverNotBefore: params.deliverNotBefore ?? null,
      embargoUntil: params.parsedEditorial.embargoUntil ?? null,
      expiresAt: null,
      timezone: params.parsedEditorial.timezone ?? null,
      destinationId: params.destinationId,
      scheduleStatus: params.deliverNotBefore ? 'scheduled' : 'ready',
    },
  };
  const jsonText = canonicalJson(packet);
  const bytes = new Uint8Array(Buffer.from(jsonText, 'utf8'));
  const sha256 = sha256Hex(bytes);
  return {
    packet,
    bytes,
    sha256,
    blobKey: packetBlobKeyFor(params.deliveryId),
  };
}

export async function storeReleasePacket(
  blobs: BlobStore,
  built: { bytes: Uint8Array; sha256: string; blobKey: string },
): Promise<void> {
  await blobs.put(built.blobKey, Buffer.from(built.bytes), 'application/json');
}

export async function loadReleasePacket(
  blobs: BlobStore,
  blobKey: string,
  expectedSha256: string,
): Promise<DeliveryPacketInput> {
  const stored = await blobs.get(blobKey);
  if (!stored) throw new Error('release packet sidecar bytes are unavailable');
  const buf = await readBlobBody(stored.body, MAX_PACKET_BYTES);
  const bytes = new Uint8Array(buf);
  const actualSha = sha256Hex(bytes);
  if (actualSha !== expectedSha256.toLowerCase()) {
    throw new Error('release packet sidecar digest mismatch');
  }
  const json = parseBoundedJson(buf.toString('utf8')) as Record<string, unknown>;
  return { bytes, sha256: actualSha, json };
}
