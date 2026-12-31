// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeBlastRadius, type DependencyNode } from '../server/src/catalog/dependency-graph.ts';

const nodes: DependencyNode[] = [
  { id: 'tpl-a', kind: 'template', toolId: 'chart', assetIds: ['inst/logo-1'], tokenPaths: ['color.brand.primary'], hasActiveApproval: true },
  { id: 'tpl-b', kind: 'template', toolId: 'qr-code', assetIds: ['inst/logo-2'], tokenPaths: ['color.neutral.bg'], hasActiveApproval: true },
  { id: 'rt-dyn', kind: 'rules-tool', toolId: 'design', unparsable: true, hasActiveApproval: false },
];

test('computeBlastRadius scopes invalidation to affected items and keeps unparsable conservative', () => {
  const report = computeBlastRadius(nodes, { tokenPaths: ['color.brand.primary'] });
  assert.deepEqual(report.cacheStale, ['tpl-a']);
  assert.deepEqual(report.approvalInvalidated, ['tpl-a']);
  assert.deepEqual(report.unaffected, ['tpl-b']);
  assert.deepEqual(report.manualCheckRequired, ['rt-dyn']);
  assert.deepEqual(report.reasons['tpl-a'], ['token:color.brand.primary']);
});

test('computeBlastRadius flags every node on globalChange and matches asset or tool updates', () => {
  const byAsset = computeBlastRadius(nodes, { assetIds: ['inst/logo-2'] });
  assert.deepEqual(byAsset.cacheStale, ['tpl-b']);
  assert.deepEqual(byAsset.approvalInvalidated, ['tpl-b']);

  const all = computeBlastRadius(nodes, { globalChange: true });
  assert.deepEqual(all.cacheStale, ['rt-dyn', 'tpl-a', 'tpl-b']);
  assert.deepEqual(all.unaffected, []);
  assert.deepEqual(all.manualCheckRequired, []);
});
