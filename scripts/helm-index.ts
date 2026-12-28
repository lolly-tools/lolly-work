// SPDX-License-Identifier: MPL-2.0
/**
 * Merges a packaged chart into the published repository index.
 *
 *   node scripts/helm-index.ts PACKAGE_DIRECTORY NEW_OUTPUT_DIRECTORY
 *
 * This needs the yaml package, so it runs in a job that can only read. The job that
 * publishes takes the result and compares it with the published index line by line
 * (checkIndex in publish-helm-chart.ts).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { digest } from './package-helm-chart.ts';
import { publishedIndex } from './publish-helm-chart.ts';

export function mergeIndex(previous: string | undefined, next: string): string {
  const fresh = parse(next), old = previous ? parse(previous) : { apiVersion: 'v1', entries: {} };
  if (old?.apiVersion !== 'v1' || !old.entries || Object.keys(old.entries).some(name => name !== 'lolly-work')) throw new Error('Unexpected previous repository index');
  const entry = fresh.entries?.['lolly-work']?.[0];
  if (!entry || fresh.apiVersion !== 'v1') throw new Error('Invalid generated chart index');
  const versions = old.entries['lolly-work'] ?? [];
  const collision = versions.find((item: { version: string }) => item.version === entry.version);
  if (collision && (collision.digest !== entry.digest || JSON.stringify(collision.urls) !== JSON.stringify(entry.urls))) {
    throw new Error('An existing chart version has different bytes or URLs; bump the chart version');
  }
  fresh.entries['lolly-work'] = collision ? versions : [entry, ...versions];
  return stringify(fresh, { lineWidth: 0 });
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) throw new Error('Usage: node scripts/helm-index.ts PACKAGE_DIRECTORY NEW_OUTPUT_DIRECTORY');
  const [packaged, output] = [resolve(process.argv[2]!), resolve(process.argv[3]!)];
  mkdirSync(output);
  const previous = publishedIndex(output);
  writeFileSync(join(output, 'previous.sha256'), `${previous ? digest(previous) : 'none'}\n`);
  writeFileSync(join(output, 'index.yaml'), mergeIndex(previous && readFileSync(previous, 'utf8'), readFileSync(join(packaged, 'index.yaml'), 'utf8')));
}
