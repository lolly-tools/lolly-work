// SPDX-License-Identifier: MPL-2.0
/**
 * Operator-facing summary formatter for reverse-dependency blast-radius reports
 * (plan 464 phase 2), shared by `/admin` previews and `lw` CLI confirmation
 * prompts before a pack update or upstream asset rotation is applied.
 */
import type { BlastRadiusReport } from './dependency-graph.ts';

export interface BlastRadiusSummary {
  headline: string;
  counts: {
    unaffected: number;
    cacheStale: number;
    approvalInvalidated: number;
    manualCheckRequired: number;
  };
  requiresConfirmation: boolean;
  lines: string[];
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function formatBlastRadiusSummary(report: BlastRadiusReport): BlastRadiusSummary {
  const counts = {
    unaffected: report.unaffected.length,
    cacheStale: report.cacheStale.length,
    approvalInvalidated: report.approvalInvalidated.length,
    manualCheckRequired: report.manualCheckRequired.length,
  };

  const parts: string[] = [];
  if (counts.approvalInvalidated > 0) {
    parts.push(`${plural(counts.approvalInvalidated, 'approval', 'approvals')} invalidated`);
  }
  if (counts.cacheStale > 0) {
    parts.push(`${plural(counts.cacheStale, 'cached item', 'cached items')} stale`);
  }
  if (counts.manualCheckRequired > 0) {
    parts.push(`${plural(counts.manualCheckRequired, 'item needs', 'items need')} manual check`);
  }
  parts.push(`${counts.unaffected} unaffected`);

  const lines: string[] = [];
  for (const id of [...report.approvalInvalidated].sort()) {
    const why = (report.reasons[id] ?? []).join(', ');
    lines.push(`approval-invalidated  ${id}${why ? ` (${why})` : ''}`);
  }
  for (const id of [...report.cacheStale].filter((x) => !report.approvalInvalidated.includes(x)).sort()) {
    const why = (report.reasons[id] ?? []).join(', ');
    lines.push(`cache-stale           ${id}${why ? ` (${why})` : ''}`);
  }
  for (const id of [...report.manualCheckRequired].sort()) {
    const why = (report.reasons[id] ?? []).join(', ');
    lines.push(`manual-check          ${id}${why ? ` (${why})` : ''}`);
  }

  return {
    headline: parts.join(', '),
    counts,
    requiresConfirmation: counts.approvalInvalidated > 0 || counts.manualCheckRequired > 0,
    lines,
  };
}
