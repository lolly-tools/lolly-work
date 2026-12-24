/**
 * Retention (plans/35 wave 3) - bounded history, without giving up the two
 * things that make the history trustworthy.
 *
 * Telemetry is a dated delete and nothing more. Audit is where the design
 * work sits, because two invariants must hold through any trim:
 *
 *   1. TAMPER EVIDENCE. The chain verifies from genesis, so deleting old
 *      rows would break it - unless the boundary row's seq + hash are
 *      recorded first (the audit_anchor, migration 0025). The anchor is
 *      written BEFORE the delete; verifyChain starts from it; a trim
 *      interrupted between the two writes leaves a chain that still
 *      verifies. That ordering carries the correctness, not performance.
 *   2. DELIVERY. A trim never passes the SIEM cursor when forwarding is
 *      configured - nothing is deleted before the receiver confirmed it.
 *      An unreachable receiver therefore pauses audit retention rather
 *      than losing events, and the lw_siem_lag gauge says why.
 *
 * Deleted documents are tombstones until `deletedDocumentsDays` passes; the
 * purge then deletes each row and everything that hangs off it, in bounded
 * batches. A deleted document has no undelete, so nothing the product can
 * still reach is lost.
 *
 * `retentionDays: 0` (the default, versionKeep's idiom) keeps everything -
 * an org states its policy; the product never assumes one.
 */
import type { BlobStore } from '../blobs/types.ts';
import type { InstanceConfig } from '../config/instance.ts';
import { sweepExpiredProjectFiles } from '../projects/files.ts';
import { sweepExpiredUploads } from '../uploads/scoped.ts';
import { approvalArtifactPolicy, sweepApprovalArtifacts } from '../approvals/export-review.ts';
import { sweepDeliveryFiles } from '../delivery/upkeep.ts';
import { sweepRenderOutputs } from '../renders/retention.ts';
import type { Store } from '../store/types.ts';
import type { AuditEvent } from './chain.ts';

export interface RetentionResult {
  telemetryTrimmed: number;
  auditTrimmed: number;
  /** Expired unfinished project-file uploads removed (plans/74). Present only
   *  when the run was given the BlobStore their parts live in. */
  projectFilesSwept?: number;
  /** Expired scoped uploads removed (uploads/scoped.ts), on the same condition. */
  uploadsSwept?: number;
  /** Files removed from decided approval requests past their retention, on the same condition. */
  approvalArtifactsRemoved?: number;
  /** Durable render outputs marked expired and removed. Present only when the
   *  policy states a retention and the run was given the BlobStore. */
  renderOutputsExpired?: number;
  renderOutputsRemoved?: number;
  /** Files settled deliveries kept for a retry. Present on the same condition. */
  deliveryFilesRemoved?: number;
  /** Deleted documents purged. Present only when `deletedDocumentsDays` is set. */
  documentsPurged?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SCAN_BATCH = 500;
const PURGE_BATCH = 100;

export async function runRetention(
  { config, store, blobs, now = () => new Date() }: { config: InstanceConfig; store: Store; blobs?: BlobStore; now?: () => Date },
): Promise<RetentionResult> {
  const { telemetryDays, auditDays, renderOutputDays, deletedDocumentsDays, deliveryFileDays } = config.policy.retention;
  const result: RetentionResult = { telemetryTrimmed: 0, auditTrimmed: 0 };

  // Not a policy choice: an expired upload is litter whatever the org keeps,
  // so this runs on every pass (a new reservation also sweeps a batch).
  if (blobs) result.projectFilesSwept = await sweepExpiredProjectFiles(store, blobs, { now: now().getTime(), limit: 500 });
  if (blobs) result.uploadsSwept = await sweepExpiredUploads(store, blobs, { now: now().getTime(), limit: 500 });
  if (blobs) result.approvalArtifactsRemoved = await sweepApprovalArtifacts(store, blobs, approvalArtifactPolicy(config), { now: now().getTime() });

  if (blobs && renderOutputDays > 0) {
    const swept = await sweepRenderOutputs({ store, blobs, days: renderOutputDays, now });
    result.renderOutputsExpired = swept.expired;
    result.renderOutputsRemoved = swept.purged;
  }

  if (blobs && deliveryFileDays > 0) result.deliveryFilesRemoved = await sweepDeliveryFiles({ store, blobs, days: deliveryFileDays, now });

  if (telemetryDays > 0) {
    const cutoff = new Date(now().getTime() - telemetryDays * DAY_MS).toISOString();
    result.telemetryTrimmed = await store.trimTelemetry(cutoff);
  }

  if (deletedDocumentsDays > 0) {
    const cutoff = new Date(now().getTime() - deletedDocumentsDays * DAY_MS).toISOString();
    result.documentsPurged = 0;
    for (;;) {
      const n = await store.purgeDeletedSessions(cutoff, PURGE_BATCH);
      result.documentsPurged += n;
      if (n < PURGE_BATCH) break;
    }
  }

  if (auditDays > 0) {
    const cutoff = new Date(now().getTime() - auditDays * DAY_MS).toISOString();
    const anchor = await store.getAuditAnchor();
    // Walk forward from the current anchor to the last row older than the
    // cutoff - batched, so retention never loads the whole log.
    let boundary: AuditEvent | null = null;
    let from = anchor?.seq ?? 0;
    scan: for (;;) {
      const batch = await store.listAuditAfter(from, SCAN_BATCH);
      if (!batch.length) break;
      for (const e of batch) {
        if (e.at >= cutoff) break scan;
        boundary = e;
      }
      from = (batch[batch.length - 1] as AuditEvent).seq;
    }
    if (boundary) {
      // Delivery before deletion: cap the trim at what the SIEM receiver
      // confirmed. The capped boundary must be a REAL row (the anchor's hash
      // has to be that row's), so re-resolve when the cursor is the cap.
      if (config.siem.url) {
        const cursor = await store.getSiemCursor();
        if (boundary.seq > cursor) {
          boundary = cursor > (anchor?.seq ?? 0)
            ? (await store.listAuditAfter(cursor - 1, 1))[0] ?? null
            : null;
          if (boundary && boundary.seq !== cursor) boundary = null;
        }
      }
      // The HEAD row is never trimmed, whatever the dates say: both drivers
      // continue the chain from the stored tail, so an emptied table would
      // restart seq at 1 against a higher anchor. One kept row on a quiet
      // instance is the cheap price of that invariant.
      if (boundary && !(await store.listAuditAfter(boundary.seq, 1)).length) {
        const prevSeq = boundary.seq - 1;
        boundary = prevSeq > (anchor?.seq ?? 0)
          ? (await store.listAuditAfter(prevSeq - 1, 1))[0] ?? null
          : null;
        if (boundary && boundary.seq !== prevSeq) boundary = null;
      }
      if (boundary) {
        await store.setAuditAnchor({ seq: boundary.seq, hash: boundary.hash });
        result.auditTrimmed = await store.trimAudit(boundary.seq);
      }
    }
  }

  return result;
}

/**
 * The audit entry for a timed run that deleted documents for good. A person's run
 * through POST /api/v1/retention/run audits its own result, so this is for the daily
 * run, which has no actor and would otherwise leave only a console line.
 */
export async function auditTimedPurge(store: Pick<Store, 'appendAudit'>, result: RetentionResult, at: string): Promise<void> {
  if (!result.documentsPurged) return;
  await store.appendAudit({ at, actor: 'system', action: 'retention.run', subject: 'instance', payload: { documentsPurged: result.documentsPurged } });
}
