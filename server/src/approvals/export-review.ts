// SPDX-License-Identifier: MPL-2.0
/**
 * Export review: an approval of one exact exported file. A person's app makes
 * the export it would have downloaded and sends the bytes by the parts protocol
 * (scope `approval-artifact`); creating the request moves those parts here, under
 * approval-artifact/<id>/<n>, and freezes the facts under one fingerprint. A
 * changed file is a new request, because nothing here can be rewritten.
 *
 * Who gets the bytes (mayReadArtifact): eligible reviewers and people who already
 * acted, at any time. The requester sees the facts and digest, and receives the
 * bytes only once the request is approved. A rejected or withdrawn request never
 * releases them. Work never watermarks the file.
 *
 * approvedArtifactBytes is the one way approved bytes leave. Keep it that way:
 * anything that changes what an approved download holds belongs in that function.
 * The frozen reviewed bytes never change. When the requester chose to, the instance
 * allows it and this server can sign, the approved file is those bytes plus a signed
 * credential update recording the approval (approval-recorder.ts): made once, kept
 * under its own parts and handed out unchanged after that. In every other case the
 * approved file is the reviewed bytes, and the record says why.
 *
 * The inputs digest (render/inputs-digest.ts) comes from values the requesting app
 * states, and those values are discarded. It says "these are the inputs the app
 * reported", never that the file was made from them.
 */
import type { BlobStore } from '../blobs/types.ts';
import { readBlobBody } from '../blobs/types.ts';
import { canonicalJson, deriveKey, hmac, macEquals, sha256Hex } from '../lib/crypto.ts';
import { UNSAFE_TEXT } from '../projects/files.ts';
import { namedMediaFormat, type PreviewKind } from '../catalog/sniff.ts';
import { removeTransferParts, sha256 as sha256Bytes, transferChunks, TRANSFER_MAX_BYTES, TRANSFER_PART_BYTES, type TransferPart, type TransferParts } from '../uploads/parts.ts';
import { uploadPartId, uploadParts, type UploadRecord } from '../uploads/scoped.ts';
import type { Approval } from './engine.ts';
import type { ApprovalRecorder } from './approval-recorder.ts';
import { replaceApproval, type ApprovalWriter } from './revision.ts';

const MIB = 1024 * 1024;

/** `policy.approvalArtifacts` (config/instance.ts validates it). */
export interface ApprovalArtifactPolicy {
  /** Whether a request can carry its file. Off, shells send the older request. */
  enabled: boolean;
  /** The largest file one request can carry. */
  maxFileBytes: number;
  /** Bytes all stored request files may hold. Over it: 413 APPROVAL_ARTIFACT_BUDGET. */
  instanceBudgetBytes: number;
  /** Days a rejected request keeps its file; 0 keeps it for as long as the record. */
  closedRetentionDays: number;
  /** Days an approved request keeps its file; 0 keeps it for as long as the record. */
  approvedRetentionDays: number;
  /** Whether a request may ask for the approval to be recorded in the approved file's
   *  Content Credentials. It also needs a signing identity and an engine that can. */
  recordInCredentials: boolean;
}
/** On by default, unlike general uploads: nothing is stored until an admin binds a
 *  chain to a tool and someone asks for a review, and the budget bounds what a
 *  request can add to the blob store. */
export const APPROVAL_ARTIFACT_DEFAULTS: Readonly<ApprovalArtifactPolicy> = {
  enabled: true, maxFileBytes: 64 * MIB, instanceBudgetBytes: 1024 * MIB, closedRetentionDays: 30, approvedRetentionDays: 0, recordInCredentials: true,
};
/** The largest file an update is written for. Signing holds the whole file in memory. */
export const APPROVAL_RECORD_MAX_BYTES = 128 * MIB;
/** Every part's checksum rides in the approval's jsonb doc, so a file this size is
 *  still a small record. */
export const APPROVAL_ARTIFACT_MAX_FILE_BYTES = Math.min(512 * MIB, TRANSFER_MAX_BYTES);

export function approvalArtifactPolicy(config: { policy?: { approvalArtifacts?: Partial<ApprovalArtifactPolicy> } }): ApprovalArtifactPolicy {
  return { ...APPROVAL_ARTIFACT_DEFAULTS, ...config.policy?.approvalArtifacts };
}

export type ArtifactPreview = 'image' | 'video' | 'audio' | 'pdf' | 'none';

/** What became of the approval record for one approved file. */
export type ApprovalCredentialRecord =
  | { state: 'recorded'; sha256: string; size: number; parts: TransferPart[]; settledAt: string }
  /** The approved file is the reviewed bytes. `reason` is a stable code: `opted-out`,
   *  `not-offered`, `instance-off`, `no-signing-identity`, `engine-unsupported`,
   *  `too-large`, or the engine's own (`no-route`, `no-credential`, `write-failed`,
   *  `readback-failed`, `artwork-changed`). */
  | { state: 'not-recorded'; reason: string; settledAt: string };

export interface ExportReviewSubject {
  apiVersion: 'work/export-review-v1';
  sha256: string;
  size: number;
  name: string;
  format: string;
  /** From this table and the file's own opening bytes, never from the client. */
  mediaType: string;
  preview: ArtifactPreview;
  toolId: string;
  /** The version this instance serves, or null when the tool is not in its pack. */
  toolVersion: string | null;
  /** Digest of the reported inputs under the render path's own normalisation, or null. */
  inputsDigest: string | null;
  /** `template-variants`: the request covers every file made from one version of a
   *  published template (plans/82 M7), so `inputsDigest` is the template's fixed
   *  inputs' and this file is one example. Absent: it covers this file's inputs. */
  covers?: 'template-variants';
  /** The template and version a template-variants request covers, with the
   *  template's name at that version, which the approval card reads out. */
  templateRef?: { id: string; version: number; name?: string };
  inputsGap?: 'values-not-sent' | 'values-unreadable' | 'tool-not-in-pack';
  sessionId?: string;
  /** What the requesting app reports about the file. */
  widthPx?: number;
  heightPx?: number;
  /** The person's choice at the request. Absent when the instance did not offer one. */
  recordInCredentials?: boolean;
  fingerprint: string;
  /** `service-token`: a token holding `approvals.request` asked about one of its own
   *  finished renders (plans/82 M7), and the bytes came from that render, not an upload. */
  origin: 'member-session' | 'agent-delegated' | 'service-token';
  frozenAt: string;
  /** Set once, when the approved file is settled. Outside the fingerprint: it records
   *  what happened after the decision the fingerprint binds. */
  credentialRecord?: ApprovalCredentialRecord;
  removedAt?: string;
  removedBecause?: 'withdrawn' | 'retention';
  /** Set with `removedAt` and cleared once every part is deleted. A removal is
   *  recorded before its parts go, so a deletion that fails is finished by the
   *  next retention sweep rather than left behind. Never sent to clients. */
  removalPending?: boolean;
  /** Unique blob prefix for staged revision parts (`approval-artifact/<id>/rev/<n>/<attempt>`).
   *  Absent on initial rev 1 rows (which use `approval-artifact/<id>/<n>`). Never sent to clients. */
  blobPrefix?: string;
  /** The transfer manifest for reading the stored parts back. Never sent to clients. */
  parts: TransferPart[];
}

export interface ExportReviewRequest {
  uploadId: string;
  checksum: string;
  toolId: string;
  format: string;
  name?: string;
  /** The tool's current inputs as a URL-mode query. Read once, never stored. */
  query?: string;
  sessionId?: string;
  widthPx?: number;
  heightPx?: number;
  recordInCredentials?: boolean;
}

const positiveInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 1_000_000;

/** A request's `exportReview`, or null. A digest or version named by the client is
 *  not read: the server works out both for itself. */
export function parseExportReview(value: unknown): ExportReviewRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.uploadId !== 'string' || !/^upl_[A-Za-z0-9_-]{1,64}$/.test(v.uploadId)) return null;
  if (typeof v.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(v.checksum)) return null;
  if (typeof v.toolId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(v.toolId)) return null;
  if (typeof v.format !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9+.-]{0,23}$/.test(v.format)) return null;
  const lower = v.format.toLowerCase();
  const out: ExportReviewRequest = { uploadId: v.uploadId, checksum: v.checksum, toolId: v.toolId, format: lower === 'jpeg' ? 'jpg' : lower };
  if (v.name !== undefined) {
    if (typeof v.name !== 'string' || !v.name.trim() || v.name.length > 200 || UNSAFE_TEXT.test(v.name)) return null;
    out.name = v.name.trim();
  }
  if (v.query !== undefined) {
    if (typeof v.query !== 'string') return null;
    out.query = v.query;
  }
  if (v.sessionId !== undefined) {
    if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_:.-]{1,200}$/.test(v.sessionId)) return null;
    out.sessionId = v.sessionId;
  }
  for (const key of ['widthPx', 'heightPx'] as const) {
    if (v[key] === undefined) continue;
    if (!positiveInt(v[key])) return null;
    out[key] = v[key];
  }
  if (v.recordInCredentials !== undefined) {
    if (typeof v.recordInCredentials !== 'boolean') return null;
    out.recordInCredentials = v.recordInCredentials;
  }
  return out;
}

/**
 * The formats an export review recognises. Their media type, preview and
 * opening-bytes check come from the catalog's one table (catalog/sniff.ts),
 * which catalog submit reads too. The list itself is the one export review had
 * before the table was shared, so every request is classified as it was: a
 * format that is not listed is stored as opaque bytes, offers no preview and
 * has no opening bytes to contradict. Adding a format here is a change in what
 * a Lolly app's export is refused for, so each one needs that format's exports
 * checked first.
 */
const EXPORT_REVIEW_FORMATS: ReadonlySet<string> = new Set(['png', 'jpg', 'gif', 'webp', 'avif', 'svg', 'pdf', 'mp4', 'mov', 'webm', 'mp3', 'wav', 'zip']);

/** The table's preview, in the words the approval card and the app's review sheet read. */
function artifactPreview(format: string, preview: PreviewKind): ArtifactPreview {
  if (preview === 'image' || preview === 'video' || preview === 'audio') return preview;
  return preview === 'document' && format === 'pdf' ? 'pdf' : 'none';
}

/** What the file is, or null when its opening bytes contradict the named format. */
export function artifactMedia(format: string, head: Uint8Array): { mediaType: string; preview: ArtifactPreview } | null {
  const known = EXPORT_REVIEW_FORMATS.has(format) ? namedMediaFormat(format) : undefined;
  if (!known) return { mediaType: 'application/octet-stream', preview: 'none' };
  return known.opens(head) ? { mediaType: known.mediaType, preview: artifactPreview(format, known.preview) } : null;
}

export const artifactPartId = (approvalId: string, n: number): string => `approval-artifact/${approvalId}/${n}`;

/** Legacy revision-scoped part path for rows written before per-attempt blobPrefix existed. */
export const artifactRevisionPartId = (approvalId: string, subjectRevision: number, n: number): string =>
  subjectRevision > 1 ? `approval-artifact/${approvalId}/rev/${subjectRevision}/${n}` : artifactPartId(approvalId, n);

/** Resolve the blob path for part `n` of a frozen subject. A revision upload
 *  carries its own unique `blobPrefix` so concurrent revisions never collide
 *  and carried-over proofs always read from their original stored location.
 *  When `blobPrefix` is absent on legacy rev 2+ rows, falls back to rev/<n>/. */
export const artifactSubjectPartId = (
  approvalId: string, subject: Pick<ExportReviewSubject, 'blobPrefix'>, n: number, subjectRevision = 1,
): string => (subject.blobPrefix ? `${subject.blobPrefix}/${n}` : artifactRevisionPartId(approvalId, subjectRevision, n));

type Frozen = Omit<ExportReviewSubject, 'fingerprint' | 'parts' | 'blobPrefix' | 'origin' | 'frozenAt' | 'credentialRecord' | 'removedAt' | 'removedBecause' | 'apiVersion'>;

/** The fingerprint a reviewer's decision is bound to: the file and its stated facts. */
export function exportReviewFingerprint(facts: Frozen): string {
  return sha256Hex(canonicalJson({ apiVersion: 'work/export-review-v1', ...facts }));
}

/** The subject for this upload, with nothing written yet. Null when the file's own
 *  opening bytes contradict the format named for it. */
export async function describeExportReview(
  blobs: BlobStore, upload: UploadRecord, request: ExportReviewRequest,
  inputs: { toolVersion: string | null; inputsDigest: string | null; inputsGap?: ExportReviewSubject['inputsGap']; covers?: 'template-variants'; templateRef?: ExportReviewSubject['templateRef'] },
  origin: ExportReviewSubject['origin'], now: string,
): Promise<ExportReviewSubject | null> {
  const first = await blobs.get(uploadPartId(upload, 0));
  if (!first) return null;
  const head = await readBlobBody(first.body, TRANSFER_PART_BYTES);
  const media = artifactMedia(request.format, head);
  if (!media) return null;
  const facts: Frozen = {
    sha256: upload.checksum, size: upload.size, name: request.name ?? upload.name, format: request.format, ...media,
    toolId: request.toolId, toolVersion: inputs.toolVersion, inputsDigest: inputs.inputsDigest,
    ...(inputs.inputsGap ? { inputsGap: inputs.inputsGap } : {}),
    ...(inputs.covers && inputs.templateRef ? { covers: inputs.covers, templateRef: inputs.templateRef } : {}),
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request.widthPx ? { widthPx: request.widthPx } : {}), ...(request.heightPx ? { heightPx: request.heightPx } : {}),
    ...(request.recordInCredentials !== undefined ? { recordInCredentials: request.recordInCredentials } : {}),
  };
  return { apiVersion: 'work/export-review-v1', ...facts, fingerprint: exportReviewFingerprint(facts), origin, frozenAt: now, parts: upload.parts };
}

/**
 * A service token's own finished render as the reviewed file (plans/82 M7). The
 * bytes are the render's output, already checked against its receipt, so there
 * is no upload round trip; the inputs digest is the one the render itself took,
 * so no gap is possible. Null when the format and the file's opening bytes
 * disagree.
 */
export function describeRenderReview(
  bytes: Uint8Array,
  facts: { toolId: string; format: string; name: string; toolVersion: string | null; inputsDigest: string | null;
    covers?: 'template-variants'; templateRef?: ExportReviewSubject['templateRef'] },
  now: string,
): ExportReviewSubject | null {
  const media = artifactMedia(facts.format, bytes.subarray(0, TRANSFER_PART_BYTES));
  if (!media) return null;
  const parts: TransferPart[] = [];
  for (let at = 0; at < bytes.length; at += TRANSFER_PART_BYTES) {
    const chunk = bytes.subarray(at, Math.min(bytes.length, at + TRANSFER_PART_BYTES));
    parts.push({ size: chunk.length, checksum: sha256Bytes(chunk) });
  }
  const frozen: Frozen = {
    sha256: sha256Bytes(bytes), size: bytes.length, name: facts.name, format: facts.format, ...media,
    toolId: facts.toolId, toolVersion: facts.toolVersion, inputsDigest: facts.inputsDigest,
    // A render keyed on its template's variants says so, as a person's request does,
    // so the card tells the reviewer the decision covers every variant.
    ...(facts.covers && facts.templateRef ? { covers: facts.covers, templateRef: facts.templateRef } : {}),
  };
  return { apiVersion: 'work/export-review-v1', ...frozen, fingerprint: exportReviewFingerprint(frozen), origin: 'service-token', frozenAt: now, parts };
}

/** Write a render's bytes as the approval's own parts, as an upload's are frozen. */
export async function freezeRenderBytes(blobs: BlobStore, bytes: Uint8Array, approvalId: string, subject: ExportReviewSubject): Promise<void> {
  try {
    for (let n = 0, at = 0; n < subject.parts.length; n++) {
      const part = subject.parts[n]!;
      await blobs.put(artifactPartId(approvalId, n), Buffer.from(bytes.subarray(at, at + part.size)), subject.mediaType, { size: part.size, sha256: part.checksum });
      at += part.size;
    }
  } catch (error) {
    await removeTransferParts({ blobs, partId: part => artifactPartId(approvalId, part) }, subject.parts.length);
    throw error;
  }
}

/** Remove staged parts written under a revision prefix (e.g. after a CAS conflict). */
export async function removeStagedArtifactParts(blobs: BlobStore, blobPrefix: string, partCount: number): Promise<void> {
  await removeTransferParts({ blobs, partId: part => `${blobPrefix}/${part}` }, partCount);
}

/** Copy the verified upload to the approval's own parts. A part that fails its
 *  digest stops the copy and takes back what was written. */
export async function freezeArtifactBytes(
  blobs: BlobStore, upload: UploadRecord, approvalId: string, subject: ExportReviewSubject,
): Promise<void> {
  let n = 0;
  try {
    for await (const chunk of transferChunks(uploadParts(blobs, upload))) {
      await blobs.put(artifactSubjectPartId(approvalId, subject, n), Buffer.from(chunk), subject.mediaType, { size: subject.parts[n]!.size, sha256: subject.parts[n]!.checksum });
      n++;
    }
  } catch (error) {
    await removeTransferParts({ blobs, partId: part => artifactSubjectPartId(approvalId, subject, part) }, subject.parts.length);
    throw error;
  }
}

function artifactTransfer(
  blobs: BlobStore, approval: Approval, subject = approval.exportReview!, subjectRevision = approval.subjectRevision ?? 1,
): TransferParts {
  return { blobs, partId: n => artifactSubjectPartId(approval.id, subject, n, subjectRevision), manifest: { size: subject.size, checksum: subject.sha256, parts: subject.parts } };
}

export interface ArtifactFile { chunks: AsyncGenerator<Uint8Array>; size: number; sha256: string; mediaType: string; name: string }

/** The frozen bytes as reviewed, verified as they stream: a part or a whole file
 *  that fails its declared digest cuts the body short. */
export function reviewedArtifactBytes(blobs: BlobStore, approval: Approval): ArtifactFile {
  const subject = approval.exportReview!;
  const rev = approval.subjectRevision ?? 1;
  return { chunks: transferChunks(artifactTransfer(blobs, approval, subject, rev)), size: subject.size, sha256: subject.sha256, mediaType: subject.mediaType, name: subject.name };
}

/** Stream frozen bytes for a specific revision snapshot (for Previous vs Current comparison). */
export function reviewedArtifactBytesForRevision(
  blobs: BlobStore, approval: Approval, subject: ExportReviewSubject, subjectRevision = 1,
): ArtifactFile {
  return { chunks: transferChunks(artifactTransfer(blobs, approval, subject, subjectRevision)), size: subject.size, sha256: subject.sha256, mediaType: subject.mediaType, name: subject.name };
}

export interface ApprovedFileDeps {
  blobs: BlobStore;
  store: { getApproval(id: string): Promise<Approval | null> } & ApprovalWriter;
  policy: ApprovalArtifactPolicy;
  recorder: ApprovalRecorder;
  /** Told once when a request's approved file is settled. */
  onSettled?(approval: Approval): void | Promise<void>;
}

const approvedPartId = (approvalId: string, sha256: string, n: number): string => `approval-artifact/${approvalId}/approved/${sha256.slice(0, 16)}/${n}`;

async function readReviewedBytes(blobs: BlobStore, approval: Approval): Promise<Buffer> {
  const out: Uint8Array[] = [];
  for await (const chunk of reviewedArtifactBytes(blobs, approval).chunks) out.push(chunk);
  return Buffer.concat(out);
}

/** Write an update's bytes as parts under a path of their own. Every part is verified
 *  as it is read back, the same as the reviewed file. */
async function storeApprovedParts(blobs: BlobStore, approvalId: string, bytes: Uint8Array, sha256: string): Promise<TransferPart[]> {
  const parts: TransferPart[] = [];
  for (let at = 0, n = 0; at < bytes.length; at += TRANSFER_PART_BYTES, n++) {
    const chunk = bytes.subarray(at, at + TRANSFER_PART_BYTES);
    const part = { size: chunk.length, checksum: sha256Bytes(chunk) };
    await blobs.put(approvedPartId(approvalId, sha256, n), Buffer.from(chunk), 'application/octet-stream', { size: part.size, sha256: part.checksum });
    parts.push(part);
  }
  return parts;
}

/** What the approved file should be, before anything is stored. */
async function settleRecord(deps: ApprovedFileDeps, approval: Approval): Promise<ApprovalCredentialRecord> {
  const subject = approval.exportReview!;
  const settledAt = new Date().toISOString();
  const skip = (reason: string): ApprovalCredentialRecord => ({ state: 'not-recorded', reason, settledAt });
  if (subject.recordInCredentials === false) return skip('opted-out');
  if (subject.recordInCredentials !== true) return skip('not-offered');
  if (!deps.policy.recordInCredentials) return skip('instance-off');
  const unavailable = await deps.recorder.unavailable();
  if (unavailable) return skip(unavailable);
  if (subject.size > APPROVAL_RECORD_MAX_BYTES) return skip('too-large');
  const reviewed = await readReviewedBytes(deps.blobs, approval);
  // The last action is the one that took the request to approved.
  const decidedAt = approval.actions.at(-1)?.at ?? settledAt;
  const outcome = await deps.recorder.record(reviewed, subject.format, { approvalId: approval.id, decidedAt });
  if (outcome.status !== 'recorded') {
    if (outcome.detail) console.error(`[approvals] the record for ${approval.id} was not written: ${outcome.reason}: ${outcome.detail}`);
    return skip(outcome.reason);
  }
  const parts = await storeApprovedParts(deps.blobs, approval.id, outcome.bytes, outcome.sha256);
  return { state: 'recorded', sha256: outcome.sha256, size: outcome.bytes.length, parts, settledAt };
}

const settling = new Map<string, Promise<Approval>>();

/**
 * Settle an approved request's file once, and return the request as stored. Called
 * when the decision is made and again by a download that finds it unsettled, which is
 * how a restart between the two recovers. One writer per process; a second replica
 * that lost the same narrow race reads the first record back and drops its own parts.
 */
export function settleApprovedFile(deps: ApprovedFileDeps, approval: Approval): Promise<Approval> {
  if (approval.state !== 'approved') throw new Error('only an approved request releases its file');
  if (approval.exportReview?.credentialRecord) return Promise.resolve(approval);
  const running = settling.get(approval.id);
  if (running) return running;
  const work = (async () => {
    const record = await settleRecord(deps, approval);
    const dropOwnParts = async (winner: ApprovalCredentialRecord | undefined): Promise<void> => {
      if (record.state === 'recorded' && (winner?.state !== 'recorded' || winner.sha256 !== record.sha256)) {
        await removeTransferParts({ blobs: deps.blobs, partId: n => approvedPartId(approval.id, record.sha256, n) }, record.parts.length);
      }
    };
    // Written against the request as read. Another write in between (the other
    // replica's record, or the retention sweep) makes this one read again; a
    // record found there wins and this one's parts go.
    for (let attempt = 0; attempt < 3; attempt++) {
      const fresh = await deps.store.getApproval(approval.id);
      if (!fresh) break;
      const winner = fresh.exportReview?.credentialRecord;
      if (winner || fresh.exportReview?.removedAt) {
        await dropOwnParts(winner);
        return fresh;
      }
      const next = await replaceApproval(deps.store, fresh, { ...fresh, exportReview: { ...fresh.exportReview!, credentialRecord: record } });
      if (next) {
        await deps.onSettled?.(next);
        return next;
      }
    }
    await dropOwnParts(undefined);
    return (await deps.store.getApproval(approval.id)) ?? approval;
  })().finally(() => settling.delete(approval.id));
  settling.set(approval.id, work);
  return work;
}

/** The bytes an approved request releases, and the only way they leave: the signed
 *  update once one is recorded, otherwise exactly the reviewed bytes. */
export async function approvedArtifactBytes(deps: ApprovedFileDeps, approval: Approval): Promise<ArtifactFile> {
  const settled = await settleApprovedFile(deps, approval);
  const subject = settled.exportReview!;
  const record = subject.credentialRecord;
  if (record?.state !== 'recorded') return reviewedArtifactBytes(deps.blobs, settled);
  const transfer: TransferParts = {
    blobs: deps.blobs, partId: n => approvedPartId(settled.id, record.sha256, n),
    manifest: { size: record.size, checksum: record.sha256, parts: record.parts },
  };
  return { chunks: transferChunks(transfer), size: record.size, sha256: record.sha256, mediaType: subject.mediaType, name: subject.name };
}

/** Who this person is to the file. `null` is the 404 that says nothing to anyone else.
 *  Current authorization (`mayAct` + chain group eligibility) is checked before
 *  granting artifact access so a revoked reviewer who previously acted cannot
 *  download replacement or historical files. */
export function artifactRelation(
  approval: Approval, viewer: { id: string; groups: string[] }, mayAct: boolean,
): 'requester' | 'actor' | 'reviewer' | null {
  if (approval.createdBy === viewer.id) return 'requester';
  if (!mayAct) return null;
  if (!approval.chain.steps.some(step => step.approvers.groups.some(group => viewer.groups.includes(group)))) return null;
  if (approval.actions.some(action => action.actor === viewer.id)) return 'actor';
  return 'reviewer';
}

/** The refusal a relation meets, or null. The requester waits for approval. */
export function artifactRefusal(approval: Approval, relation: 'requester' | 'actor' | 'reviewer'): { code: string; status: number; message: string } | null {
  if (approval.exportReview?.removedAt) return { code: 'ARTIFACT_REMOVED', status: 410, message: 'This request no longer holds its file.' };
  if (relation === 'requester' && approval.state !== 'approved') {
    return { code: 'ARTIFACT_NOT_RELEASED', status: 403, message: 'The file is released to you once this request is approved.' };
  }
  return null;
}

const reviewTokenKey = (secret: string): string => deriveKey(secret, 'lw/approval-artifact-review');
const reviewTokenBody = (approval: Approval, userId: string): string => {
  const rev = approval.subjectRevision ?? 1;
  return rev > 1
    ? `${approval.id}\n${approval.exportReview!.fingerprint}\n${userId}\nrev:${rev}`
    : `${approval.id}\n${approval.exportReview!.fingerprint}\n${userId}`;
};

/** Returned only with the bytes, so an approval shows this person fetched this
 *  file through this route. It records no state and proves nothing about anyone's
 *  attention: it stops a decision made from the JSON alone. */
export function artifactReviewToken(secret: string, approval: Approval, userId: string): string {
  return hmac(reviewTokenBody(approval, userId), reviewTokenKey(secret));
}
export function checkArtifactReviewToken(token: unknown, secrets: Array<string | undefined>, approval: Approval, userId: string): boolean {
  if (typeof token !== 'string' || !token || token.length > 128) return false;
  return secrets.some(secret => !!secret && macEquals(token, artifactReviewToken(secret, approval, userId)));
}

/** Shape one ExportReviewSubject for wire responses without part tables or internal blob prefixes. */
export function exportReviewSubjectWire(subject: ExportReviewSubject, artifactUrl: string) {
  const { parts: _parts, blobPrefix: _prefix, credentialRecord, removalPending: _pending, ...rest } = subject;
  let record: Record<string, unknown> | undefined;
  if (credentialRecord?.state === 'recorded') {
    const { parts: _recordParts, ...facts } = credentialRecord;
    record = facts;
  } else if (credentialRecord) record = credentialRecord;
  return { ...rest, ...(record ? { credentialRecord: record } : {}), artifactUrl };
}

/** What a client sees of the subject: everything but the part table. */
export function exportReviewWire(approval: Approval) {
  return exportReviewSubjectWire(approval.exportReview!, `/api/v1/approvals/${encodeURIComponent(approval.id)}/artifact`);
}

/** Bytes every request still holding its file holds, including a removal whose
 *  parts are not deleted yet: those bytes are still stored. Deduplicates by
 *  blob prefix so carrying an unchanged proof across revisions never double-counts. */
export function heldArtifactBytes(approvals: Approval[]): number {
  return approvals.reduce((sum, a) => {
    let total = 0;
    const seenKeys = new Set<string>();
    const storageKey = (s: ExportReviewSubject, rev: number) => s.blobPrefix ?? (rev > 1 ? `__rev_${rev}__` : '__legacy__');
    const currentRev = a.subjectRevision ?? 1;
    if (a.exportReview && (!a.exportReview.removedAt || a.exportReview.removalPending)) {
      const record = a.exportReview.credentialRecord;
      total += a.exportReview.size + (record?.state === 'recorded' ? record.size : 0);
      seenKeys.add(storageKey(a.exportReview, currentRev));
    }
    for (const snap of a.revisions ?? []) {
      if (!snap.exportReview) continue;
      const key = storageKey(snap.exportReview, snap.revision);
      if (seenKeys.has(key)) continue;
      if (snap.exportReview.removedAt && !snap.exportReview.removalPending) continue;
      seenKeys.add(key);
      total += snap.exportReview.size;
    }
    return sum + total;
  }, 0);
}

/** The request with its file recorded as removed, before any part is deleted:
 *  downloads answer 410 from this write on. The id, facts and digest stay as
 *  evidence of what was reviewed. `removalPending` holds until the parts are gone. */
export function markArtifactRemoved(approval: Approval, because: NonNullable<ExportReviewSubject['removedBecause']>, now: string): Approval {
  const revisions = approval.revisions?.map((snap) => snap.exportReview
    ? { ...snap, exportReview: { ...snap.exportReview, removedAt: snap.exportReview.removedAt ?? now, removedBecause: snap.exportReview.removedBecause ?? because, removalPending: true } }
    : snap);
  return {
    ...approval,
    ...(revisions ? { revisions } : {}),
    exportReview: { ...approval.exportReview!, removedAt: now, removedBecause: because, removalPending: true },
  };
}

/** Delete a marked request's parts, the reviewed file's and any signed update's,
 *  then clear its pending mark. Deleting a part that is already gone is not an
 *  error, so a second run finishes what a failed one left. Returns the request
 *  as stored. */
export async function finishArtifactRemoval(store: ApprovalWriter, blobs: BlobStore, approval: Approval): Promise<Approval> {
  const subject = approval.exportReview!;
  const currentRev = approval.subjectRevision ?? 1;
  const removedKeys = new Set<string>();
  const deleteSubjectParts = async (s: ExportReviewSubject, rev: number) => {
    const key = s.blobPrefix ?? (rev > 1 ? `__rev_${rev}__` : '__legacy__');
    if (removedKeys.has(key)) return;
    removedKeys.add(key);
    await removeTransferParts({ blobs, partId: n => artifactSubjectPartId(approval.id, s, n, rev) }, s.parts.length);
  };
  await deleteSubjectParts(subject, currentRev);
  for (const snap of approval.revisions ?? []) {
    if (snap.exportReview) await deleteSubjectParts(snap.exportReview, snap.revision);
  }
  const record = subject.credentialRecord;
  if (record?.state === 'recorded') await removeTransferParts({ blobs, partId: n => approvedPartId(approval.id, record.sha256, n) }, record.parts.length);
  const { removalPending: _done, ...rest } = subject;
  const revisions = approval.revisions?.map((snap) => {
    if (!snap.exportReview) return snap;
    const { removalPending: _p, ...clean } = snap.exportReview;
    return { ...snap, exportReview: clean };
  });
  // Lost to another write, the mark stays and the next sweep deletes again.
  return (await replaceApproval(store, approval, { ...approval, ...(revisions ? { revisions } : {}), exportReview: rest })) ?? approval;
}

/** Record the removal, then delete the parts. Null when another write got there
 *  first: then nothing was deleted, and the next sweep reads the request again. */
export async function retireArtifact(
  store: ApprovalWriter, blobs: BlobStore, approval: Approval, because: NonNullable<ExportReviewSubject['removedBecause']>, now: string,
): Promise<Approval | null> {
  const marked = await replaceApproval(store, approval, markArtifactRemoved(approval, because, now));
  return marked ? finishArtifactRemoval(store, blobs, marked) : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** When this request last changed state, for retention. A later edit never moves it. */
const decidedAt = (approval: Approval): number => Date.parse(approval.actions.at(-1)?.at ?? approval.createdAt);

/** Remove files past their retention, at most `limit` per call. A request still in
 *  review is never touched. A withdrawn request that still holds its file, and a
 *  removal whose deletion did not finish, are completed whatever their age. */
export async function sweepApprovalArtifacts(
  store: { listApprovals(): Promise<Approval[]> } & ApprovalWriter, blobs: BlobStore, policy: ApprovalArtifactPolicy,
  { now = Date.now(), limit = 100 }: { now?: number; limit?: number } = {},
): Promise<number> {
  let removed = 0;
  for (const approval of await store.listApprovals()) {
    if (removed >= limit) break;
    const subject = approval.exportReview;
    if (!subject || (subject.removedAt && !subject.removalPending)) continue;
    try {
      if (subject.removalPending) {
        await finishArtifactRemoval(store, blobs, approval);
        removed++;
        continue;
      }
      if (approval.state !== 'withdrawn') {
        const days = approval.state === 'rejected' ? policy.closedRetentionDays : approval.state === 'approved' ? policy.approvedRetentionDays : 0;
        if (days <= 0 || now - decidedAt(approval) < days * DAY_MS) continue;
      }
      // The removal is recorded before any part is deleted. A request that
      // changed after the list was read (its approved file was settled
      // meanwhile) loses that write, keeps every byte, and is read again by
      // the next sweep.
      if (!await retireArtifact(store, blobs, approval, approval.state === 'withdrawn' ? 'withdrawn' : 'retention', new Date(now).toISOString())) continue;
      removed++;
    } catch (error) {
      console.error(`[approvals] could not remove the file of ${approval.id}; the next sweep tries again: ${(error as Error).message}`);
    }
  }
  return removed;
}

/** Run the sweep at boot and then daily, whatever the retention settings: with
 *  both periods at 0 it still finishes removals whose deletion failed and
 *  removes the files of withdrawn requests. */
export function scheduleApprovalArtifactSweep(
  store: { listApprovals(): Promise<Approval[]> } & ApprovalWriter, blobs: BlobStore, policy: ApprovalArtifactPolicy,
  { intervalMs = DAY_MS, log = console }: { intervalMs?: number; log?: Pick<Console, 'log' | 'error'> } = {},
): { first: Promise<void>; stop: () => void } {
  let running = false;
  const pass = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const removed = await sweepApprovalArtifacts(store, blobs, policy);
      if (removed) log.log(`[lolly-work] approval files removed: ${removed}`);
    } catch (error) {
      log.error(`[lolly-work] approval file sweep failed: ${(error as Error).message}`);
    } finally { running = false; }
  };
  const timer = setInterval(() => void pass(), intervalMs);
  timer.unref();
  return { first: pass(), stop: () => clearInterval(timer) };
}
