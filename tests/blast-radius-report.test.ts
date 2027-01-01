// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeBlastRadius } from '../server/src/catalog/dependency-graph.ts';
import { formatBlastRadiusSummary } from '../server/src/catalog/blast-radius-report.ts';

test('formatBlastRadiusSummary reports counts, reasons and confirmation flag', () => {
  const report = computeBlastRadius(
    [
      { id: 'tmpl-approved', kind: 'template', tokenPaths: ['color.brand'], hasActiveApproval: true },
      { id: 'tmpl-draft', kind: 'template', tokenPaths: ['color.brand'], hasActiveApproval: false },
      { id: 'tmpl-dynamic', kind: 'template', unparsable: true },
      { id: 'tmpl-clean', kind: 'template', tokenPaths: ['color.surface'] },
    ],
    { tokenPaths: ['color.brand'] },
  );
  const summary = formatBlastRadiusSummary(report);
  assert.equal(summary.headline, '1 approval invalidated, 2 cached items stale, 1 item needs manual check, 1 unaffected');
  assert.equal(summary.requiresConfirmation, true);
  assert.deepEqual(summary.lines, [
    'approval-invalidated  tmpl-approved (token:color.brand)',
    'cache-stale           tmpl-draft (token:color.brand)',
    'manual-check          tmpl-dynamic (dependencies could not be fully parsed)',
  ]);
});

test('formatBlastRadiusSummary skips confirmation when only unaffected items exist', () => {
  const report = computeBlastRadius(
    [{ id: 'a', kind: 'template', tokenPaths: ['color.surface'] }],
    { tokenPaths: ['color.brand'] },
  );
  const summary = formatBlastRadiusSummary(report);
  assert.equal(summary.headline, '1 unaffected');
  assert.equal(summary.requiresConfirmation, false);
  assert.deepEqual(summary.lines, []);
});
