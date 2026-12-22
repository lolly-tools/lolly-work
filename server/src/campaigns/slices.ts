// SPDX-License-Identifier: MPL-2.0
import { canonicalJson, randomId, sha256Hex } from '../lib/crypto.ts';
import type { CampaignCellRecord, CampaignSliceApprovalRecord } from './types.ts';

export function normalizeSliceSelector(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('slice selector must be an object mapping coordinate names to string values');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 16) throw new Error('slice selector supports at most 16 coordinates');
  const selector: Record<string, string> = {};
  for (const [key, value] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
      throw new Error(`invalid slice coordinate name: ${key}`);
    }
    if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[&=\r\n]/.test(value)) {
      throw new Error(`invalid slice coordinate value for ${key}`);
    }
    selector[key] = value.trim();
  }
  return selector;
}

export function formatSliceKey(selector: Record<string, string>): string {
  const keys = Object.keys(selector).sort();
  if (!keys.length) return '*';
  return keys.map((k) => `${k}=${selector[k]}`).join('&');
}

export function cellMatchesSelector(cell: Pick<CampaignCellRecord, 'coordinates'>, selector: Record<string, string>): boolean {
  for (const [k, v] of Object.entries(selector)) {
    if (cell.coordinates[k] !== v) return false;
  }
  return true;
}

export function matchSliceCells(
  cells: readonly CampaignCellRecord[],
  selector: Record<string, string>,
): CampaignCellRecord[] {
  return cells
    .filter((cell) => cellMatchesSelector(cell, selector))
    .sort((a, b) => a.cellKey.localeCompare(b.cellKey));
}

export function computeSliceDigest(cells: readonly CampaignCellRecord[]): string {
  const ordered = [...cells].sort((a, b) => a.cellKey.localeCompare(b.cellKey));
  return sha256Hex(canonicalJson(ordered.map((c) => {
    const ed = c.editorial;
    const editorialRelevant = ed && (
      ed.title || ed.postCopy || ed.altText || ed.ctaLabel || ed.utmUrl || (ed.hashtags && ed.hashtags.length > 0) || ed.contentWarning || ed.aiGenerated
    )
      ? {
          title: ed.title ?? '',
          postCopy: ed.postCopy ?? '',
          altText: ed.altText ?? '',
          ctaLabel: ed.ctaLabel ?? '',
          utmUrl: ed.utmUrl ?? '',
          hashtags: ed.hashtags ?? [],
          // Present only when set, so a digest approved before these fields existed still matches.
          ...(ed.contentWarning ? { contentWarning: ed.contentWarning } : {}),
          ...(ed.aiGenerated ? { aiGenerated: true } : {}),
        }
      : undefined;
    return {
      cellKey: c.cellKey,
      dependencyHash: c.dependencyHash,
      ...(editorialRelevant ? { editorial: editorialRelevant } : {}),
      ...(c.publishAt ? { publishAt: c.publishAt } : {}),
    };
  })));
}

export function carryForwardSliceApprovals(params: {
  priorApprovals: readonly CampaignSliceApprovalRecord[];
  nextCells: readonly CampaignCellRecord[];
  campaignId: string;
  nextEditionId: string;
  now: string;
}): CampaignSliceApprovalRecord[] {
  const out: CampaignSliceApprovalRecord[] = [];
  for (const prior of params.priorApprovals) {
    if (prior.state === 'rejected' || prior.state === 'withdrawn') continue;
    const matched = matchSliceCells(params.nextCells, prior.selector);
    const nextDigest = computeSliceDigest(matched);
    const unchanged = matched.length > 0 && nextDigest === prior.cellsDigest;
    const carriedOrigin = prior.carriedFromEditionId ?? prior.editionId;

    if (prior.state === 'approved' && unchanged) {
      out.push({
        id: `csa_${randomId(12)}`,
        campaignId: params.campaignId,
        editionId: params.nextEditionId,
        sliceKey: prior.sliceKey,
        selector: structuredClone(prior.selector),
        cellKeys: matched.map((c) => c.cellKey),
        cellsDigest: nextDigest,
        state: 'approved',
        ...(prior.approvalId ? { approvalId: prior.approvalId } : {}),
        carriedFromEditionId: carriedOrigin,
        ...(prior.decidedBy ? { decidedBy: prior.decidedBy } : {}),
        ...(prior.comment ? { comment: prior.comment } : {}),
        ...(prior.targetAt ? { targetAt: prior.targetAt } : {}),
        createdBy: prior.createdBy,
        createdAt: params.now,
        updatedAt: params.now,
      });
    } else if (prior.state === 'pending' && unchanged) {
      out.push({
        id: `csa_${randomId(12)}`,
        campaignId: params.campaignId,
        editionId: params.nextEditionId,
        sliceKey: prior.sliceKey,
        selector: structuredClone(prior.selector),
        cellKeys: matched.map((c) => c.cellKey),
        cellsDigest: nextDigest,
        state: 'pending',
        ...(prior.approvalId ? { approvalId: prior.approvalId } : {}),
        carriedFromEditionId: carriedOrigin,
        ...(prior.targetAt ? { targetAt: prior.targetAt } : {}),
        createdBy: prior.createdBy,
        createdAt: params.now,
        updatedAt: params.now,
      });
    } else {
      out.push({
        id: `csa_${randomId(12)}`,
        campaignId: params.campaignId,
        editionId: params.nextEditionId,
        sliceKey: prior.sliceKey,
        selector: structuredClone(prior.selector),
        cellKeys: matched.map((c) => c.cellKey),
        cellsDigest: nextDigest,
        state: 'stale',
        carriedFromEditionId: carriedOrigin,
        ...(prior.targetAt ? { targetAt: prior.targetAt } : {}),
        createdBy: prior.createdBy,
        createdAt: params.now,
        updatedAt: params.now,
      });
    }
  }
  return out;
}
