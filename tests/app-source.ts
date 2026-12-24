/** The HTTP app's own source as one text, for tests that look for a route or a call in it:
 *  api/app.ts, its shared helpers and every file in api/routes/. */
import { readdirSync, readFileSync } from 'node:fs';

const API = new URL('../server/src/api/', import.meta.url);

export function readAppSource(): string {
  const routes = readdirSync(new URL('routes/', API)).filter((name) => name.endsWith('.ts')).sort();
  return ['app.ts', 'app-support.ts', ...routes.map((name) => `routes/${name}`)]
    .map((path) => readFileSync(new URL(path, API), 'utf8')).join('\n');
}
