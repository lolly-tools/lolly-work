#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * Compares the vendored Lolly code with a Lolly checkout, byte for byte.
 *
 *   node scripts/verify-vendored-source.ts <lolly checkout>
 *
 * verify-engine-pin.ts shows that vendor/ matches engine-pin.json, but both files come
 * from the same run. This compares vendor/ with the public source itself, so the job that
 * proposes a re-pin does not have to trust the job that packed the files. Packing rewrites
 * workspace: versions in package.json and adds the root LICENSE; nothing else may differ.
 * Node built-ins only: the job that runs this holds a credential and installs nothing.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const PACKAGES = [
  { vendored: '@lolly/engine', source: 'engine', complete: ['src'] },
  { vendored: '@lolly-tools/core', source: 'packages/core', complete: ['src', 'schema'] },
  { vendored: '@lolly/schemas', source: 'schemas', complete: [] },
];
const RESOLVER: Record<string, string> = {
  'content-roots.ts': 'packages/node-shell/src/content-roots.ts', 'repo-root.ts': 'packages/node-shell/src/repo-root.ts', LICENSE: 'LICENSE',
};
/** Written in this repository. lolly-repin.yml refuses a re-pin that touches it. */
const OWN = 'materialize-fonts.d.ts';

function filesIn(directory: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      if (name === 'node_modules') continue; // made by an install, never committed
      const path = join(current, name), stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) found.push(relative(directory, path).split('\\').join('/'));
      else throw new Error(`Not a plain file: ${path}`);
    }
  };
  walk(directory);
  return found;
}

type Manifest = Record<string, unknown> & { version?: string; dependencies?: Record<string, string> };
const manifest = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Manifest;

export function compareVendored(vendor: string, lolly: string): string[] {
  const problems: string[] = [];
  const same = (vendored: string, source: string): void => {
    let expected: Buffer;
    try { expected = readFileSync(join(lolly, source)); } catch { problems.push(`${vendored} is not in Lolly (${source})`); return; }
    if (!expected.equals(readFileSync(join(vendor, vendored)))) problems.push(`${vendored} differs from ${source}`);
  };
  const coreVersion = manifest(join(lolly, 'packages/core/package.json')).version;
  for (const { vendored, source, complete } of PACKAGES) {
    const files = filesIn(join(vendor, vendored));
    for (const file of files) {
      if (file === 'package.json') {
        const expected = manifest(join(lolly, source, file));
        for (const [name, range] of Object.entries(expected.dependencies ?? {})) {
          if (name === '@lolly-tools/core' && range === 'workspace:*') expected.dependencies![name] = coreVersion ?? '';
        }
        if (!isDeepStrictEqual(manifest(join(vendor, vendored, file)), expected)) problems.push(`${vendored}/${file} differs from ${source}/${file}`);
      } else same(`${vendored}/${file}`, file === 'LICENSE' ? 'LICENSE' : `${source}/${file}`);
    }
    for (const folder of complete) {
      for (const file of filesIn(join(lolly, source, folder))) {
        if (!files.includes(`${folder}/${file}`)) problems.push(`${vendored}/${folder}/${file} is missing`);
      }
    }
  }
  for (const file of filesIn(join(vendor, '@lolly/content-resolver'))) {
    if (Object.hasOwn(RESOLVER, file)) same(`@lolly/content-resolver/${file}`, RESOLVER[file]!);
    else if (file !== OWN) problems.push(`@lolly/content-resolver/${file} is not expected`);
  }
  const known: Record<string, string[]> = { '.': ['@lolly', '@lolly-tools', 'lolly'], '@lolly': ['content-resolver', 'engine', 'schemas'], '@lolly-tools': ['core'] };
  for (const [folder, names] of Object.entries(known)) {
    for (const name of readdirSync(join(vendor, folder))) if (!names.includes(name)) problems.push(`${join(folder, name)} is not expected`);
  }
  return problems;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/verify-vendored-source.ts LOLLY_CHECKOUT');
  const problems = compareVendored(join(dirname(fileURLToPath(import.meta.url)), '../vendor'), resolve(process.argv[2]!));
  if (problems.length) throw new Error(`The vendored code is not the pinned Lolly source:\n${problems.join('\n')}`);
  console.log('The vendored code is the pinned Lolly source.');
}
