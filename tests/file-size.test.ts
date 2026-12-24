/**
 * No source file grows past a size a person can hold in their head.
 *
 * `server/src/api/app.ts` had reached 15,400 lines and `console/app.js` 10,742 before
 * they were split into api/routes/ and console/app/. A new file may hold up to MAX_LINES.
 * The files already past that are listed with their size: each may shrink, and may grow by
 * GROWTH for wiring that has nowhere else to go. When one shrinks, lower its number here. When one drops under the limit, remove it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MAX_LINES = 1500;
const GROWTH = 1.02;
/** Files made by a build, and the vendored parts of the console. */
const BUILT = [/^console\/dist\//, /^console\/form\//, /^console\/verify\.js$/];

const PAST_THE_LIMIT: Record<string, number> = {
  'server/src/store/postgres.ts': 4131,
  'cli/lw.ts': 2821,
  'server/src/store/memory.ts': 2662,
  'server/src/setup/operator-confidence.ts': 2618,
  'server/src/campaigns/routes.ts': 2527,
  'server/src/store/types.ts': 2332,
  'server/src/collab/gateway.ts': 1920,
  'server/src/support/explain.ts': 1654,
  'server/src/comments/social-routes.ts': 1653,
  'server/src/api/app.ts': 1599,
  'server/src/config/instance.ts': 1573,
  'server/src/collab/rooms.ts': 1555,
  'console/home-tasks.js': 1526,
};

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.name === 'node_modules') return [];
    if (entry.isDirectory()) return sources(path);
    return /\.(?:ts|js|mjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts') && !BUILT.some((built) => built.test(path)) ? [path] : [];
  });
}

test(`source files stay under ${MAX_LINES} lines, and the ones already past do not grow`, () => {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const path of ['server/src', 'console', 'cli', 'scripts', 'workers'].flatMap(sources)) {
    const lines = readFileSync(join(ROOT, path), 'utf8').split('\n').length - 1;
    const allowed = PAST_THE_LIMIT[path];
    seen.add(path);
    if (allowed === undefined) {
      if (lines > MAX_LINES) problems.push(`${path} has ${lines} lines. Split it by subject, as api/routes/ does.`);
    } else if (lines > allowed * GROWTH) problems.push(`${path} grew from ${allowed} to ${lines} lines. Put the new code in a file of its own.`);
    else if (lines <= MAX_LINES) problems.push(`${path} is down to ${lines} lines. Remove it from the list.`);
  }
  for (const path of Object.keys(PAST_THE_LIMIT)) if (!seen.has(path)) problems.push(`${path} is listed but does not exist.`);
  assert.deepEqual(problems, []);
});
