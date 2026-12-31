// SPDX-License-Identifier: MPL-2.0
/**
 * Pure reverse-dependency blast-radius index (plan 464 phase 1), companion to
 * `catalog/drift.ts`. Mirrors drift's fail-closed honesty: any item whose
 * dependencies cannot be inspected lands in `manualCheckRequired`, never
 * `unaffected`.
 */

export interface DependencyNode {
  id: string;
  kind: 'rules-tool' | 'template' | 'overlay' | 'partner-preset';
  /** Known asset ids referenced by this item (including materialized `inst/...`). */
  assetIds?: readonly string[];
  /** Known design-token paths referenced by this item. */
  tokenPaths?: readonly string[];
  /** Base tool id (and optional version) this item builds upon. */
  toolId?: string;
  /** True when the dependency list is known to be incomplete (e.g. dynamic hooks). */
  unparsable?: boolean;
  /** Whether an active approval is bound to this item's current snapshot. */
  hasActiveApproval?: boolean;
}

export interface ChangeEvent {
  assetIds?: readonly string[];
  tokenPaths?: readonly string[];
  toolIds?: readonly string[];
  /** When true, every node is treated as affected (for example a pack compiler bump). */
  globalChange?: boolean;
}

export interface BlastRadiusReport {
  unaffected: string[];
  cacheStale: string[];
  approvalInvalidated: string[];
  manualCheckRequired: string[];
  reasons: Record<string, string[]>;
}

const sortedUnique = (values: readonly string[] | undefined): string[] =>
  [...new Set(values ?? [])].sort();

export function computeBlastRadius(
  nodes: readonly DependencyNode[],
  change: ChangeEvent,
): BlastRadiusReport {
  const changedAssets = new Set(sortedUnique(change.assetIds));
  const changedTokens = new Set(sortedUnique(change.tokenPaths));
  const changedTools = new Set(sortedUnique(change.toolIds));

  const unaffected: string[] = [];
  const cacheStale: string[] = [];
  const approvalInvalidated: string[] = [];
  const manualCheckRequired: string[] = [];
  const reasons: Record<string, string[]> = {};

  for (const node of [...nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    const hits: string[] = [];
    if (change.globalChange) hits.push('global change');
    if (node.toolId && changedTools.has(node.toolId)) hits.push(`tool:${node.toolId}`);
    for (const assetId of sortedUnique(node.assetIds)) {
      if (changedAssets.has(assetId)) hits.push(`asset:${assetId}`);
    }
    for (const tokenPath of sortedUnique(node.tokenPaths)) {
      if (changedTokens.has(tokenPath)) hits.push(`token:${tokenPath}`);
    }

    if (hits.length > 0) {
      cacheStale.push(node.id);
      if (node.hasActiveApproval) approvalInvalidated.push(node.id);
      reasons[node.id] = hits;
    } else if (node.unparsable) {
      manualCheckRequired.push(node.id);
      reasons[node.id] = ['dependencies could not be fully parsed'];
    } else {
      unaffected.push(node.id);
    }
  }

  return { unaffected, cacheStale, approvalInvalidated, manualCheckRequired, reasons };
}
