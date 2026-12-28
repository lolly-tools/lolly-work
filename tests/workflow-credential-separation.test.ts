// SPDX-License-Identifier: MPL-2.0
/**
 * A workflow job that installs or runs packages runs code from many authors, so it may not
 * also hold a credential: a write permission, an app key or a publishing identity. The
 * work is split into a build job that can only read and a job that holds the credential,
 * installs nothing and checks what it was handed.
 *
 * Commands inside a container build are not counted. They run in the builder's own
 * container, which does not have the job's token.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowDir = path.join(repoRoot, '.github/workflows');

type Permissions = string | Record<string, string>;
interface Step { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> }
interface Job { permissions?: Permissions; steps?: Step[]; uses?: string; env?: Record<string, unknown> }
interface Workflow { permissions?: Permissions; env?: Record<string, unknown>; jobs: Record<string, Job> }

const PACKAGE_COMMANDS = [
  /\b(?:pnpm|yarn)\s+(?!pack\b|--version\b|-v\b)/,
  /\bnpm\s+(?:ci|i|install|add|run|exec|test|start)\b/,
  /\bnpx\b/,
  /\bpip3?\s+install\b/,
  /\bcargo\s+(?:build|test|run|install|check|clippy|tauri)\b/,
];

/** The commands of a step, without comments and without text fed to a command as a document. */
function commandsOf(step: Step): string {
  return (step.run ?? '')
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=\n|$)/g, '\n')
    .replace(/^\s*#.*$/gm, '')
    .replace(/^\s*echo\s.*$/gm, '');
}

function runsPackages(job: Job): boolean {
  return (job.steps ?? []).some((step) => PACKAGE_COMMANDS.some((command) => command.test(commandsOf(step))));
}

function credentialsOf(workflow: Workflow, job: Job): string[] {
  const permissions = job.permissions ?? workflow.permissions ?? 'the repository default';
  const writes = typeof permissions === 'string'
    ? (permissions === 'read-all' ? [] : [permissions])
    : Object.entries(permissions).filter(([, access]) => access === 'write').map(([name]) => `${name}: write`);
  const text = JSON.stringify([workflow.env ?? {}, job]);
  const expressions = [...text.matchAll(/\$\{\{(.*?)\}\}/g)].map((match) => match[1] ?? '').join('\n');
  const secrets = [...expressions.matchAll(/\bsecrets(?:\.|\[\\?["'])([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? '').filter((name) => name !== 'GITHUB_TOKEN');
  return [...new Set([...writes, ...secrets])];
}

const workflows = readdirSync(workflowDir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, workflow: parse(readFileSync(path.join(workflowDir, name), 'utf8')) as Workflow }));
const stepsOf = (name: string, job: string): Step[] => workflows.find((entry) => entry.name === name)?.workflow.jobs[job]?.steps ?? [];

test('the check tells an install from text that names one', () => {
  const job = (run: string): Job => ({ steps: [{ run }] });
  for (const run of ['pnpm install --frozen-lockfile', 'cd x && npm ci', 'npx tool', 'pip install x', 'cargo build --locked', 'pnpm run build']) {
    assert.equal(runsPackages(job(run)), true, run);
  }
  for (const run of ['# pnpm install', 'npm publish "$TARBALL" --provenance', 'cat > body.md <<BODY\nMade with pnpm run build.\nBODY\ngit status', 'pnpm pack']) {
    assert.equal(runsPackages(job(run)), false, run);
  }
  assert.deepEqual(credentialsOf({ permissions: { contents: 'write' }, jobs: {} }, {}), ['contents: write']);
  assert.deepEqual(credentialsOf({ permissions: { contents: 'write' }, jobs: {} }, { permissions: { contents: 'read' } }), []);
  assert.deepEqual(credentialsOf({ jobs: {} }, {}), ['the repository default']);
  assert.deepEqual(credentialsOf({ permissions: {}, jobs: {} }, { steps: [{ env: { KEY: ['$', '{{ secrets.APP_KEY }}'].join('') } }] }), ['APP_KEY']);
  assert.deepEqual(credentialsOf({ permissions: {}, jobs: {} }, { steps: [{ run: 'node secrets.ts' }] }), []);
});

test('no workflow job both runs packages and holds a credential', () => {
  const found = workflows.flatMap(({ name, workflow }) => Object.entries(workflow.jobs)
    .filter(([, job]) => runsPackages(job) && credentialsOf(workflow, job).length)
    .map(([id, job]) => `${name} ${id}: ${credentialsOf(workflow, job).join(', ')}`));
  assert.deepEqual(found, []);
});

test('no checkout leaves its token in the working copy', () => {
  const found = workflows.flatMap(({ name, workflow }) => Object.entries(workflow.jobs).flatMap(([id, job]) => (job.steps ?? [])
    .filter((step) => step.uses?.startsWith('actions/checkout@') && step.with?.['persist-credentials'] !== false)
    .map(() => `${name} ${id}`)));
  assert.deepEqual(found, []);
});

test('a job that holds a credential checks what it was handed first', () => {
  for (const [name, job, check, use] of [
    ['sbom-refresh.yml', 'commit', 'node scripts/generated-files.ts apply', 'git -c "http.https://github.com/.extraheader'],
    ['lolly-repin.yml', 'propose', 'node scripts/verify-vendored-source.ts', 'actions/create-github-app-token@'],
    ['publish-helm.yml', 'publish', 'node scripts/package-helm-chart.ts', 'cosign sign-blob'],
  ] as const) {
    const text = stepsOf(name, job).map((step) => `${step.uses ?? ''}\n${step.run ?? ''}`).join('\n');
    assert.ok(text.includes(check) && text.indexOf(use) > text.indexOf(check), name);
  }
});
