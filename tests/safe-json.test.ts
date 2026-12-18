// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_JSON_NESTING_DEPTH,
  WORK_NODE_ENGINES,
  assertJsonNestingDepth,
  assertSupportedWorkNode,
  parseBoundedJson,
  unsupportedWorkNodeMessage,
} from '../server/src/lib/safe-json.ts';
import {
  assertSupportedWorkerNode,
  parseBoundedJson as parseWorkerBoundedJson,
  unsupportedWorkerNodeMessage,
} from '../workers/render/src/safe-json.ts';

test('Node runtime floor refuses CVE-2026-143945 and pre-Nov-2026 releases across Work and render worker', () => {
  for (const bad of ['26.15.0', '26.14.0', '26.13.1', '26.12.1', '26.0.0', '24.22.2', '24.22.1', '24.0.0', '22.24.0']) {
    assert.ok(unsupportedWorkNodeMessage(bad), `Work refuses ${bad}`);
    assert.throws(() => assertSupportedWorkNode(bad), /CVE-2026-/);
    assert.ok(unsupportedWorkerNodeMessage(bad), `worker refuses ${bad}`);
    assert.throws(() => assertSupportedWorkerNode(bad), /CVE-2026-/);
  }
  for (const good of ['26.15.1', 'v26.15.1', '26.16.0', '24.22.3', '24.24.0', '27.0.0']) {
    assert.equal(unsupportedWorkNodeMessage(good), null, `Work accepts ${good}`);
    assert.doesNotThrow(() => assertSupportedWorkNode(good));
    assert.equal(unsupportedWorkerNodeMessage(good), null, `worker accepts ${good}`);
    assert.doesNotThrow(() => assertSupportedWorkerNode(good));
  }
  for (const file of ['package.json', 'services/admission/package.json', 'workers/render/package.json']) {
    const pkg = JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')) as { engines?: { node?: string } };
    assert.equal(pkg.engines?.node, WORK_NODE_ENGINES, file);
  }
});

test('parseBoundedJson blocks deeply nested malformed JSON before V8 JSON.parse while preserving quoted brackets', () => {
  const validAtCap = `${'['.repeat(MAX_JSON_NESTING_DEPTH)}1${']'.repeat(MAX_JSON_NESTING_DEPTH)}`;
  assert.doesNotThrow(() => assertJsonNestingDepth(validAtCap));
  assert.ok(Array.isArray(parseBoundedJson(validAtCap)));

  // Malformed deep payload (CVE-2026-143945 shape: unclosed / syntax-error deep nesting)
  // is rejected by the pre-parse depth scan before JSON.parse is entered.
  const deepMalformed = `${'{"a":'.repeat(MAX_JSON_NESTING_DEPTH + 1)}!`;
  assert.throws(() => parseBoundedJson(deepMalformed), /JSON nesting depth exceeds maximum/);
  assert.throws(() => parseWorkerBoundedJson(deepMalformed), /JSON nesting depth exceeds maximum/);

  // Brackets inside quoted strings (including escaped quotes) do not count towards nesting depth.
  const quotedBrackets = JSON.stringify({ text: `escaped \\" quote ${'[[[[{{{{'.repeat(40)}` });
  assert.deepEqual(parseBoundedJson(quotedBrackets), { text: `escaped \\" quote ${'[[[[{{{{'.repeat(40)}` });
  assert.deepEqual(parseWorkerBoundedJson(quotedBrackets), { text: `escaped \\" quote ${'[[[[{{{{'.repeat(40)}` });
});
