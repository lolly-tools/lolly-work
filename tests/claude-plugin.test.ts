// SPDX-License-Identifier: MPL-2.0
/**
 * The Claude plugin at integrations/claude/lolly-work. Its skill is written by hand
 * from the server and CLI contracts, so this holds the parts that go stale without
 * anyone noticing: the release number, the organisation MCP tools, the token scopes,
 * the account agent tools and the `lw` command map.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ORG_TOOLS } from '../server/src/automation/org-mcp.ts';
import { TOKEN_SCOPES } from '../server/src/iam/token-scopes.ts';
import { ACCOUNT_TOOLS } from '../server/src/agents/account.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = resolve(ROOT, 'integrations', 'claude', 'lolly-work');
const read = (...p: string[]) => readFileSync(resolve(ROOT, ...p), 'utf-8');
const skill = (p: string) => readFileSync(resolve(PLUGIN, 'skills', 'lolly-work', p), 'utf-8');

/** Cells from column `col` (1-indexed) of the first Markdown table following `heading`. */
function tableCells(page: string, heading: string, col = 1): string[] {
  const at = page.indexOf(heading);
  assert.ok(at >= 0, `heading not found: ${heading}`);
  const lines = page.slice(at).split('\n');
  const start = lines.findIndex(line => line.startsWith('|'));
  const cells: string[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    cells.push((line.split('|')[col] ?? '').trim());
  }
  return cells;
}
const codes = (cells: string[]) => cells.flatMap(cell => [...cell.matchAll(/`([^`]+)`/g)].map(m => m[1]!));

test('the plugin carries the release number and names no credential', () => {
  const manifest = JSON.parse(read('integrations/claude/lolly-work/.claude-plugin/plugin.json'));
  const pkg = JSON.parse(read('package.json'));
  assert.equal(manifest.name, 'lolly-work');
  assert.equal(manifest.version, pkg.version, 'the plugin carries the Lolly Work release number');
  assert.equal(manifest.userConfig.service_token.sensitive, true, 'the token is kept in secure storage');
  assert.ok(existsSync(resolve(PLUGIN, '.claude-plugin', 'icon.png')));
  const mcp = read('integrations/claude/lolly-work/.mcp.json');
  assert.doesNotMatch(mcp, /lwt_/, 'no token in the committed settings');
  assert.match(mcp, /\$\{user_config\.instance_url\}\/api\/v1\/mcp/);
});

test('the skill names every organisation MCP tool and every scope', () => {
  const reference = skill('reference/organisation-mcp.md');
  const tools = ORG_TOOLS.map(t => t.name).sort();
  assert.ok(tools.length >= 16);
  assert.deepEqual(codes(tableCells(reference, '## Tools')).sort(), tools);
  assert.deepEqual(codes(tableCells(reference, '## Scopes')).sort(), [...TOKEN_SCOPES].sort());
});

test('the skill names every core account agent tool', () => {
  const expected = [
    'read_profile',
    'list_projects',
    'list_project_sessions',
    'read_session',
    ...ORG_TOOLS.filter(t => !t.optIn).map(t => t.name),
  ].sort();
  const actual = codes(tableCells(skill('reference/invitations.md'), '## An account')).sort();
  assert.deepEqual(actual, expected);
  const allAccountTools = new Set(ACCOUNT_TOOLS.map(t => t.name));
  for (const name of actual) assert.ok(allAccountTools.has(name), `${name} is registered in ACCOUNT_TOOLS`);
});

test('the skill command map names real lw CLI commands', () => {
  const cliSrc = read('cli/lw.ts');
  const topVerbs = new Set([...cliSrc.matchAll(/^  case '([a-z0-9-]+)':/gm)].map(m => m[1]!));
  const documented = codes(tableCells(skill('reference/cli.md'), '## Command map', 2));
  assert.ok(documented.length >= 25);
  for (const cmd of documented) {
    const verb = cmd.split(/\s+/)[0]!;
    assert.ok(topVerbs.has(verb), `lw ${verb} exists in cli/lw.ts (from "${cmd}")`);
  }
});
