// SPDX-License-Identifier: MPL-2.0
/**
 * Runs the steps that take work from a read-only job into a job that holds a credential,
 * against temporary Git repositories. Nothing here reaches GitHub: the remote is a folder.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { mergeIndex } from '../scripts/helm-index.ts';
import { chartIdentity, digest } from '../scripts/package-helm-chart.ts';
import { checkIndex } from '../scripts/publish-helm-chart.ts';
import { compareVendored } from '../scripts/verify-vendored-source.ts';
import { collectGenerated } from '../scripts/generated-files.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
interface Workflow { jobs: Record<string, { steps: { name?: string; run?: string }[] }> }
const stepScript = (workflow: string, job: string, name: string): string => {
  const { jobs } = parse(readFileSync(join(root, '.github/workflows', workflow), 'utf8')) as Workflow;
  const script = jobs[job]?.steps.find(step => step.name === name)?.run;
  assert.ok(script, `${workflow} ${job}: ${name}`);
  return script;
};
const temporary = (t: TestContext): string => {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-handover-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // The runner has GNU coreutils; macOS spells these two commands differently.
  mkdirSync(join(directory, 'bin'));
  writeFileSync(join(directory, 'bin/sha256sum'), '#!/bin/sh\nexec shasum -a 256 "$@"\n');
  writeFileSync(join(directory, 'bin/base64'), '#!/bin/sh\nexec openssl base64 -A\n');
  for (const name of ['sha256sum', 'base64']) chmodSync(join(directory, 'bin', name), 0o755);
  return directory;
};
const environment = (directory: string, extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: `${join(directory, 'bin')}:${dirname(process.execPath)}:${process.env.PATH ?? ''}`, HOME: directory, RUNNER_TEMP: directory,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'gitconfig'), ...extra,
});
const put = (directory: string, files: Record<string, string>): void => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), text);
  }
};

const TARGET = 'b'.repeat(40);

function repinWith(t: TestContext, change: (repository: string) => void, alter: (patch: string) => string = patch => patch) {
  const directory = temporary(t), env = environment(directory), repository = join(directory, 'work');
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { env, encoding: 'utf8' });
  mkdirSync(repository);
  writeFileSync(join(directory, 'gitconfig'), '[user]\n\tname = Test\n\temail = test@example.test\n');
  git('init', '--quiet', '-b', 'main');
  put(repository, {
    'vendor/@lolly/engine/src/index.ts': 'old', 'vendor/@lolly/content-resolver/materialize-fonts.d.ts': 'own', 'engine-pin.json': '{}',
    'pnpm-lock.yaml': 'packages: {}\n', 'scripts/release.ts': 'trusted',
  });
  git('add', '-A');
  git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/lolly`);
  git('commit', '--quiet', '-m', 'base');
  change(repository);
  git('add', '-A', '--', '.', ':(exclude)vendor/lolly');
  mkdirSync(join(directory, 'repin'));
  const patch = join(directory, 'repin/repin.patch');
  writeFileSync(patch, git('diff', '--cached', '--binary', '--full-index', '--no-renames', 'HEAD', '--', '.', ':(exclude)vendor/lolly'));
  const recorded = digest(patch);
  writeFileSync(patch, alter(readFileSync(patch, 'utf8')));
  git('reset', '--quiet', '--hard');
  const result = spawnSync('bash', ['-e', '-c', stepScript('lolly-repin.yml', 'propose', 'Put the re-pin in place')], {
    cwd: repository, env: { ...env, TARGET, DIGEST: recorded }, encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr, staged: git('diff', '--cached', '--raw', '--no-abbrev') };
}

test('a re-pin of the pinned files is staged with the target as its gitlink', t => {
  const done = repinWith(t, repository => put(repository, { 'vendor/@lolly/engine/src/index.ts': 'new', 'engine-pin.json': '{"n":1}' }));
  assert.equal(done.status, 0, done.output);
  assert.match(done.staged, /M\tvendor\/@lolly\/engine\/src\/index\.ts/);
  assert.match(done.staged, new RegExp(`160000 160000 a{40} ${TARGET} M\\tvendor/lolly`));
});

test('a re-pin that carries anything else is refused', t => {
  const cases: [string, RegExp, (repository: string) => void, ((patch: string) => string)?][] = [
    ['a script', /Unexpected re-pin content::scripts\/release\.ts/, r => put(r, { 'scripts/release.ts': 'changed' })],
    ['a workflow', /Unexpected re-pin content::\.github\/workflows\/x\.yml/, r => put(r, { '.github/workflows/x.yml': 'on: push' })],
    ['a file this repository owns', /Unexpected re-pin content::vendor\/@lolly\/content-resolver\/materialize-fonts\.d\.ts/, r => put(r, { 'vendor/@lolly/content-resolver/materialize-fonts.d.ts': 'x' })],
    ['a link', /Unexpected file type in the re-pin/, r => symlinkSync('/etc/hosts', join(r, 'vendor/@lolly/engine/src/link.ts'))],
    ['an executable', /Unexpected file type in the re-pin/, r => { put(r, { 'vendor/@lolly/engine/run.sh': 'x' }); chmodSync(join(r, 'vendor/@lolly/engine/run.sh'), 0o755); }],
    ['another package source', /adds a package source outside the registry/, r => put(r, { 'pnpm-lock.yaml': "packages:\n  x:\n    resolution: {tarball: https://example.test/x.tgz}\n" })],
    ['a changed patch', /FAILED|did NOT match/, r => put(r, { 'engine-pin.json': '{"n":1}' }), patch => patch.replace('{"n":1}', '{"n":2}')],
  ];
  for (const [name, message, change, alter] of cases) {
    const refused = repinWith(t, change, alter);
    assert.notEqual(refused.status, 0, name);
    assert.match(refused.output, message, name);
  }
});

test('vendored code has to equal the Lolly source', t => {
  const directory = temporary(t), lolly = join(directory, 'lolly'), vendor = join(directory, 'vendor');
  put(lolly, {
    LICENSE: 'MPL', 'engine/src/index.ts': 'engine', 'engine/package.json': '{"name":"@lolly/engine","dependencies":{"@lolly-tools/core":"workspace:*"}}',
    'packages/core/src/index.ts': 'core', 'packages/core/schema/a.json': '{}', 'packages/core/package.json': '{"name":"@lolly-tools/core","version":"1.2.3"}',
    'schemas/tool.json': '{}', 'packages/node-shell/src/content-roots.ts': 'roots', 'packages/node-shell/src/repo-root.ts': 'root',
  });
  const good = {
    '@lolly/engine/src/index.ts': 'engine', '@lolly/engine/package.json': '{"dependencies":{"@lolly-tools/core":"1.2.3"},"name":"@lolly/engine"}',
    '@lolly-tools/core/src/index.ts': 'core', '@lolly-tools/core/schema/a.json': '{}', '@lolly-tools/core/LICENSE': 'MPL',
    '@lolly-tools/core/package.json': '{"name":"@lolly-tools/core","version":"1.2.3"}', '@lolly/schemas/tool.json': '{}',
    '@lolly/content-resolver/content-roots.ts': 'roots', '@lolly/content-resolver/repo-root.ts': 'root', '@lolly/content-resolver/LICENSE': 'MPL',
  };
  const problems = (files: Record<string, string>): string => {
    rmSync(vendor, { recursive: true, force: true });
    put(vendor, files);
    return compareVendored(vendor, lolly).join('; ');
  };
  assert.equal(problems(good), '');
  assert.match(problems({ ...good, '@lolly/engine/src/index.ts': 'changed' }), /engine\/src\/index\.ts differs/);
  assert.match(problems({ ...good, '@lolly/engine/src/extra.ts': 'x' }), /extra\.ts is not in Lolly/);
  assert.match(problems({ ...good, '@lolly/engine/package.json': '{"name":"@lolly/engine","dependencies":{"@lolly-tools/core":"1.2.3"},"scripts":{"postinstall":"x"}}' }), /package\.json differs/);
  assert.match(problems({ ...good, '@other/x.ts': 'x' }), /@other is not expected/);
  const { '@lolly-tools/core/schema/a.json': _omitted, ...missing } = good;
  assert.match(problems(missing), /schema\/a\.json is missing/);
});

function commitSbom(t: TestContext, move: Record<string, string>) {
  const directory = temporary(t), env = environment(directory), remote = join(directory, 'remote.git'), work = join(directory, 'work');
  const url = 'https://github.com/lolly-tools/lolly-work.git';
  writeFileSync(join(directory, 'gitconfig'), `[user]\n\tname = Test\n\temail = test@example.test\n[url "${remote}"]\n\tinsteadOf = ${url}\n`);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(directory, 'init', '--quiet', '--bare', '-b', 'main', remote);
  git(directory, 'clone', '--quiet', url, work);
  put(work, { 'sbom.cdx.json': '{}', 'pnpm-lock.yaml': 'one', 'package.json': '{"type":"module"}', 'security/npm-licenses.json': '{}', 'scripts/build-sbom.ts': '', 'scripts/lib/pnpm-lock.ts': '' });
  cpSync(join(root, 'scripts/generated-files.ts'), join(work, 'scripts/generated-files.ts'));
  git(work, 'checkout', '--quiet', '-B', 'main'); git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', 'base'); git(work, 'push', '--quiet', 'origin', 'main');
  const base = git(work, 'rev-parse', 'HEAD');
  put(directory, { 'built/sbom.cdx.json': '{"new":true}' });
  const made = collectGenerated(join(directory, 'built'), join(directory, 'generated'), ['sbom.cdx.json']);
  if (Object.keys(move).length) {
    put(work, move); git(work, 'commit', '--quiet', '-am', 'moved'); git(work, 'push', '--quiet', 'origin', 'main'); git(work, 'reset', '--quiet', '--hard', base);
  }
  const result = spawnSync('bash', ['-e', '-c', stepScript('sbom-refresh.yml', 'commit', 'Commit the SBOM on the newest main')], {
    cwd: work, env: { ...env, GH_TOKEN: 'token', BASE: base, DIGEST: made, GITHUB_REPOSITORY: 'lolly-tools/lolly-work' }, encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr, sbom: git(remote, 'show', 'main:sbom.cdx.json'), log: git(remote, 'log', '--format=%s', 'main').split('\n') };
}

test('the refreshed SBOM lands on main, also when main has moved elsewhere', t => {
  const landed = commitSbom(t, {});
  assert.equal(landed.status, 0, landed.output);
  assert.equal(landed.sbom, '{"new":true}');
  const later = commitSbom(t, { 'security/npm-licenses.json': '{}\n'.trim(), 'scripts/generated-files.ts': readFileSync(join(root, 'scripts/generated-files.ts'), 'utf8') + '\n' });
  assert.equal(later.status, 0, later.output);
  assert.deepEqual(later.log, ['SBOM: regenerate after a dependency change on main', 'moved', 'base']);
});

test('the SBOM is not committed when the lockfile has moved', t => {
  const moved = commitSbom(t, { 'pnpm-lock.yaml': 'two' });
  assert.equal(moved.status, 0, moved.output);
  assert.match(moved.output, /The dependency inputs moved on main/);
  assert.deepEqual([moved.sbom, moved.log[0]], ['{}', 'moved']);
});

const chart = (version: string, sha256: string) => ({
  apiVersion: 'v2', name: 'lolly-work', version, digest: sha256, home: 'https://lolly.tools/info', sources: ['https://github.com/lolly-tools/lolly'],
  annotations: { note: 'first line\nsecond line\n' }, urls: [`https://github.com/lolly-tools/lolly-work/releases/download/chart-v${version}/lolly-work-${version}.tgz`],
});
const index = (generated: string, ...charts: ReturnType<typeof chart>[]) => stringify({ apiVersion: 'v1', entries: { 'lolly-work': charts }, generated }, { lineWidth: 0 });

test('a merged chart index is accepted only with the published charts and this release', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(letter => letter.repeat(64)) as [string, string, string];
  const published = index('2026-01-01', chart('1.1.0', b), chart('1.0.0', a));
  const release = { version: '1.2.0', archive: 'lolly-work-1.2.0.tgz', sha256: c };
  const merged = mergeIndex(published, index('2026-02-01', chart('1.2.0', c)));
  checkIndex(published, merged, release);
  checkIndex(undefined, mergeIndex(undefined, index('2026-02-01', chart('1.2.0', c))), release);
  checkIndex(merged, mergeIndex(merged, index('2026-03-01', chart('1.2.0', c))), release); // the same release again
  const refuse = (text: string, message: RegExp) => assert.throws(() => checkIndex(published, text, release), message);
  refuse(index('2026-02-01', chart('1.2.0', c), chart('1.1.0', b)), /drops or changes a published line/);
  refuse(merged.replace(a, c), /drops or changes a published line/);
  refuse(published, /exactly the published charts and this one/);
  refuse(index('2026-02-01', chart('9.9.9', 'd'.repeat(64)), chart('1.2.0', c), chart('1.1.0', b), chart('1.0.0', a)), /exactly the published charts and this one/);
  refuse(merged.replace('chart-v1.2.0/', 'chart-v1.2.1/'), /unexpected chart address/);
  refuse(merged.replace('https://github.com/lolly-tools/lolly-work/releases/download/chart-v1.2.0', 'https://example.test'), /unexpected chart address/);
  refuse(`${merged}  other:\n    - version: 1.0.0\n`, /Unexpected merged index/);
});

test("the chart's own name and versions read the same without the YAML package", () => {
  const text = readFileSync(join(root, 'deploy/helm/Chart.yaml'), 'utf8'), { name, version, appVersion } = parse(text);
  assert.deepEqual(chartIdentity(text), { name, version, appVersion });
  assert.throws(() => chartIdentity(text.replace(/^version: .*$/m, 'version: >-\n  1.0.0')), /Invalid chart/);
  assert.throws(() => chartIdentity(`${text}\nversion: 9.9.9\n`), /one plain version/);
});
