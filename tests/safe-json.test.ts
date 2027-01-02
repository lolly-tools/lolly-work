// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FAST_JSON_DEPTH,
  MAX_JSON_NESTING_DEPTH,
  WORK_NODE_ENGINES,
  assertSupportedWorkNode,
  measureJsonNestingDepth,
  parseBoundedJson,
  unsupportedWorkNodeMessage,
  verifyDeepJsonSyntax,
} from '../server/src/lib/safe-json.ts';
import {
  assertSupportedWorkerNode,
  parseBoundedJson as parseWorkerBoundedJson,
  unsupportedWorkerNodeMessage,
} from '../workers/render/src/safe-json.ts';

test('Node runtime floor refuses CVE-2026-143945 and pre-Dec-2026 releases across Work and render worker', () => {
  for (const bad of ['26.15.0', '26.14.0', '26.13.1', '26.12.1', '26.0.0', '24.23.9', '24.22.3', '24.22.2', '24.22.1', '24.0.0', '22.24.0']) {
    assert.ok(unsupportedWorkNodeMessage(bad), `Work refuses ${bad}`);
    assert.throws(() => assertSupportedWorkNode(bad), /CVE-2026-/);
    assert.ok(unsupportedWorkerNodeMessage(bad), `worker refuses ${bad}`);
    assert.throws(() => assertSupportedWorkerNode(bad), /CVE-2026-/);
  }
  for (const good of ['26.15.1', 'v26.15.1', '26.16.0', '24.24.0', '24.25.0', '27.0.0']) {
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

test('parseBoundedJson blocks malformed deep JSON before V8 JSON.parse while permitting valid deep structures up to cap', () => {
  // Valid deep structures (like 4,000-level project-files or 50,000-level intent payloads)
  // pass the iterative RFC 8259 verifier and reach route-level domain validators.
  const validDeep = `${'{"a":'.repeat(500)}1${'}'.repeat(500)}`;
  assert.equal(measureJsonNestingDepth(validDeep), 500);
  assert.ok(typeof parseBoundedJson(validDeep) === 'object');

  // Malformed deep payloads (> FAST_JSON_DEPTH = 128, CVE-2026-143945 trigger shape)
  // fail inside pure-JS verifyDeepJsonSyntax before V8 JSON.parse is ever entered!
  for (const bad of [
    `${'{"a":'.repeat(FAST_JSON_DEPTH + 10)}!${'}'.repeat(FAST_JSON_DEPTH + 10)}`,
    `${'['.repeat(FAST_JSON_DEPTH + 10)}1,${']'.repeat(FAST_JSON_DEPTH + 10)}`,
    `${'['.repeat(FAST_JSON_DEPTH + 10)}1`,
    `${'{"a":'.repeat(MAX_JSON_NESTING_DEPTH + 2)}1${'}'.repeat(MAX_JSON_NESTING_DEPTH + 2)}`,
  ]) {
    assert.throws(() => verifyDeepJsonSyntax(bad), SyntaxError);
    assert.throws(() => parseBoundedJson(bad), SyntaxError);
  }

  assert.throws(() => parseWorkerBoundedJson(`${'{"a":'.repeat(200)}!`), /JSON nesting depth exceeds maximum/);

  // Brackets inside quoted strings (including escaped quotes) do not count towards nesting depth.
  const quotedBrackets = JSON.stringify({ text: `escaped \\" quote ${'[[[[{{{{'.repeat(40)}` });
  assert.deepEqual(parseBoundedJson(quotedBrackets), { text: `escaped \\" quote ${'[[[[{{{{'.repeat(40)}` });
  assert.deepEqual(parseWorkerBoundedJson(quotedBrackets), { text: `escaped \\" quote ${'[[[[{{{{'.repeat(40)}` });
});
