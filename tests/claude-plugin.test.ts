// SPDX-License-Identifier: MPL-2.0
/**
 * The Claude plugin at integrations/claude/lolly-work. Its skill is written by hand
 * from the docs, so this holds the parts that go stale without anyone noticing:
 * the release number, the organisation MCP tools, the token scopes, the account
 * agent tools and the `lw` command map.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = resolve(ROOT, 'integrations', 'claude', 'lolly-work');
const read = (...p: string[]) => readFileSync(resolve(ROOT, ...p), 'utf-8');
const skill = (p: string) => readFileSync(resolve(PLUGIN, 'skills', 'lolly-work', p), 'utf-8');

/** The rows of the first Markdown table that follows `heading`, as their first cell. */
function firstCells(page: string, heading: string): string[] {
  const at = page.indexOf(heading);
  assert.ok(at >= 0, `heading not found: ${heading}`);
  const lines = page.slice(at).split('\n');
  const start = lines.findIndex(line => line.startsWith('|'));
  const cells: string[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    cells.push(line.split('|')[1]!.trim());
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
  const guide = read('docs/automation-api.md');
  const reference = skill('reference/organisation-mcp.md');
  const tools = codes(firstCells(guide, '## Connect an agent over MCP'));
  assert.ok(tools.length >= 16, 'the guide lists the organisation tools');
  assert.deepEqual(codes(firstCells(reference, '## Tools')).sort(), tools.sort());
  const scopes = codes(firstCells(guide, '**The scopes.**'));
  assert.deepEqual(codes(firstCells(reference, '## Scopes')).sort(), scopes.sort());
});

test('the skill names every account agent tool', () => {
  const tools = codes(firstCells(read('docs/document-agents.md'), '## Invite an agent to your whole account'));
  assert.ok(tools.length >= 17);
  assert.deepEqual(codes(firstCells(skill('reference/invitations.md'), '## An account')).sort(), tools.sort());
});

test('the skill carries the whole lw command map', () => {
  const commands = codes(firstCells(read('docs/cli.md'), '## Command map'));
  assert.deepEqual(codes(firstCells(skill('reference/cli.md'), '## Command map')).sort(), commands.sort());
});
