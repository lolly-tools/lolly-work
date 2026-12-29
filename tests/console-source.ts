/**
 * The console's own source as one text, for tests that run it in a DOM or read its words.
 *
 * console/app.js imports its views from console/app/. A test evaluates them together, with
 * the imports taken out and its own stand-ins put in, so the parts are joined here in the
 * order they load. Imports stay in the text, one to a line, for the caller to remove.
 */
import { readFileSync } from 'node:fs';

const PARTS = [
  'page', 'table', 'charts', 'theme-tokens', 'overview', 'agents', 'content', 'catalog', 'tools', 'brand-pages',
  'approvals', 'invite-links', 'people', 'users', 'programmes', 'agent-tokens', 'projects', 'grants',
];

export function readConsoleSource(): string {
  return [...PARTS.map((name) => `app/${name}.js`), 'app.js']
    .map((path) => readFileSync(new URL(`../console/${path}`, import.meta.url), 'utf8').replace(/^export (?=(?:async )?function |const |let )/gm, ''))
    .join('\n');
}
