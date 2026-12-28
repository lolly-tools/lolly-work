// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPOSITORY, digest, type ChartRelease } from './package-helm-chart.ts';

const api = `repos/${REPOSITORY}`;
function gh(args: string[], input?: unknown) {
  return execFileSync('gh', args, { encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input), stdio: ['pipe', 'pipe', 'pipe'] });
}
function request(path: string, body?: unknown) {
  return JSON.parse(gh(['api', `${api}/${path}`, ...(body === undefined ? [] : ['--method', 'POST', '--input', '-'])], body));
}
export function findRelease(tag: string, fetchRelease = request,
  listReleases = () => JSON.parse(gh(['api', '--paginate', '--slurp', `${api}/releases?per_page=100`])).flat()) {
  try { return fetchRelease(`releases/tags/${tag}`); }
  catch (error) {
    // The tag endpoint describes published releases. Recover our own incomplete
    // draft by listing authenticated releases, even before its tag exists.
    if (String((error as { stderr?: string }).stderr).includes('(HTTP 404)')) {
      return listReleases().find((item: { tag_name: string; draft: boolean }) => item.tag_name === tag && item.draft) ?? null;
    }
    throw error;
  }
}
function download(tag: string, name: string, directory: string) {
  const output = join(directory, name);
  gh(['release', 'download', tag, '--repo', REPOSITORY, '--pattern', name, '--output', output]);
  return output;
}

export function repositoryMetadata(env: Record<string, string | undefined>): string | undefined {
  const id = env.ARTIFACTHUB_REPOSITORY_ID?.trim(), email = env.ARTIFACTHUB_OWNER_EMAIL?.trim();
  if (!id && !email) return undefined;
  if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Set the actual Artifact Hub repository UUID and verified account email together');
  }
  return `repositoryID: ${id}\nowners:\n  - name: Lolly project maintainers\n    email: ${JSON.stringify(email)}\n`;
}

/** Downloads the published repository index into `directory`. Undefined when there is none. */
export function publishedIndex(directory: string): string | undefined {
  const release = findRelease('helm-index');
  if (release?.assets.some((asset: { name: string }) => asset.name === 'index.yaml')) {
    return download('helm-index', 'index.yaml', mkdtempSync(join(directory, 'published-')));
  }
  if (release && !release.draft) throw new Error('Published repository index is missing; inspect before replacing');
  return undefined;
}

/**
 * Checks a merged index against the published one without a YAML package, since the
 * job that publishes installs none. Every published line has to be there still, and the
 * only chart that may be added is this release.
 */
export function checkIndex(previous: string | undefined, merged: string, release: Pick<ChartRelease, 'version' | 'archive' | 'sha256'>): void {
  const lines = (text: string) => text.split('\n').filter(line => line.trim() && !/^generated:/.test(line));
  const left = new Map<string, number>();
  for (const line of lines(merged)) left.set(line, (left.get(line) ?? 0) + 1);
  for (const line of lines(previous ?? '')) {
    const count = left.get(line) ?? 0;
    if (!count) throw new Error('The merged index drops or changes a published line');
    left.set(line, count - 1);
  }
  const top = merged.split('\n').filter(line => /^ {0,2}[^\s-]/.test(line)).map(line => line.replace(/^(generated:).*/, '$1').replace(/^(apiVersion:) "?v1"?$/, '$1 v1')).sort();
  if (top.join('|') !== ['  lolly-work:', 'apiVersion: v1', 'entries:', 'generated:'].sort().join('|')) throw new Error('Unexpected merged index');
  const digests = (text: string) => [...text.matchAll(/^ +(?:- )?digest: "?([a-f0-9]{64})"?$/gm)].map(match => match[1]!);
  const before = digests(previous ?? '');
  const expected = before.includes(release.sha256) ? before : [...before, release.sha256];
  if (digests(merged).sort().join() !== [...expected].sort().join()) throw new Error('The merged index does not hold exactly the published charts and this one');
  const address = `https://github.com/${REPOSITORY}/releases/download/chart-v${release.version}/${release.archive}`;
  const urls = [...merged.matchAll(/^ +- "?(https?:\/\/\S+\.tgz)"?$/gm)].map(match => match[1]!);
  if (urls.length !== expected.length || urls.filter(url => url === address).length !== 1
      || urls.some(url => !url.startsWith(`https://github.com/${REPOSITORY}/releases/download/chart-v`))) throw new Error('The merged index names an unexpected chart address');
}

export function publishChart(directory: string, prepared: string) {
  if (process.env.GITHUB_REPOSITORY !== REPOSITORY || process.env.GITHUB_REF !== 'refs/heads/main') throw new Error('Chart publication runs only from upstream main');
  const release: ChartRelease = JSON.parse(readFileSync(join(directory, 'chart-release.json'), 'utf8'));
  if (release.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(release.source) || !/^\d+\.\d+\.\d+$/.test(release.version)
      || release.archive !== `lolly-work-${release.version}.tgz` || release.chart !== 'lolly-work'
      || digest(join(directory, release.archive)) !== release.sha256) throw new Error('Invalid packaged chart release');
  if (request('git/ref/heads/main').object.sha !== release.source) throw new Error('Reviewed source is no longer current main');
  for (const workflow of ['ci.yml', 'helm-qualification.yml', 'deployment-qualification.yml']) {
    const runs = request(`actions/workflows/${workflow}/runs?head_sha=${release.source}&event=push&branch=main&per_page=10`).workflow_runs;
    if (runs[0]?.head_sha !== release.source || runs[0]?.status !== 'completed' || runs[0]?.conclusion !== 'success') throw new Error(`Exact main source still needs successful ${workflow}`);
  }
  const metadata = repositoryMetadata(process.env);
  const tag = `chart-v${release.version}`, temporary = mkdtempSync(join(tmpdir(), 'lolly-chart-publish-'));
  // Checked before anything is published: a run that prepared its index from another published one stops here.
  const prior = publishedIndex(temporary), index = join(temporary, 'index.yaml');
  if (readFileSync(join(prepared, 'previous.sha256'), 'utf8').trim() !== (prior ? digest(prior) : 'none')) throw new Error('The published index has changed since this one was prepared; run the workflow again');
  const merged = readFileSync(join(prepared, 'index.yaml'), 'utf8');
  checkIndex(prior && readFileSync(prior, 'utf8'), merged, release);
  writeFileSync(index, merged);
  let remote = findRelease(tag);
  if (remote) {
    if (remote.target_commitish !== release.source) throw new Error('Chart release is already owned by a different source');
    let tagSource: string | undefined;
    try { tagSource = request(`git/ref/tags/${tag}`).object.sha; }
    catch (error) {
      if (!remote.draft || !String((error as { stderr?: string }).stderr).includes('(HTTP 404)')) throw error;
    }
    if (tagSource !== undefined && tagSource !== release.source) throw new Error('Chart tag is already owned by a different source');
  }
  if (remote?.assets.some((asset: { name: string }) => asset.name === 'chart-release.json')) {
    const previous = download(tag, 'chart-release.json', temporary);
    if (readFileSync(previous, 'utf8') !== readFileSync(join(directory, 'chart-release.json'), 'utf8')) throw new Error('Published release record differs; use a new chart version');
  }
  if (!remote) remote = request('releases', { tag_name: tag, target_commitish: release.source, name: `Lolly Work chart ${release.version}`, draft: true, make_latest: 'false',
    body: `Official upstream Helm chart ${release.version}, application ${release.appVersion}. Source: ${release.source}. Verify the archive with its SHA256SUMS and Sigstore bundle. This chart does not provision a database or identity provider.` });
  for (const name of [release.archive, 'chart-release.json', 'SHA256SUMS', `${release.archive}.sigstore.json`]) {
    const local = join(directory, name);
    if (!existsSync(local)) throw new Error('Signed chart publication input is missing');
    if (remote.assets.some((asset: { name: string }) => asset.name === name)) {
      const held = download(tag, name, mkdtempSync(join(temporary, 'asset-')));
      if (name.endsWith('.sigstore.json')) {
        execFileSync('cosign', ['verify-blob', '--bundle', held, '--certificate-oidc-issuer', 'https://token.actions.githubusercontent.com',
          '--certificate-identity', `https://github.com/${REPOSITORY}/.github/workflows/publish-helm.yml@refs/heads/main`, join(directory, release.archive)], { stdio: 'pipe' });
      } else if (digest(held) !== digest(local)) throw new Error('An immutable release asset differs; nothing overwritten');
    } else {
      if (!remote.draft) throw new Error('Published chart release is incomplete; inspect before repairing');
      gh(['release', 'upload', tag, '--repo', REPOSITORY, local]);
    }
  }
  if (remote.draft) gh(['api', `${api}/releases/${remote.id}`, '--method', 'PATCH', '--input', '-'], { draft: false, make_latest: 'false' });
  let indexRelease = findRelease('helm-index');
  if (!indexRelease) indexRelease = request('releases', { tag_name: 'helm-index', target_commitish: release.source, name: 'Official Helm repository index', draft: true, make_latest: 'false',
    body: 'Mutable discovery index for immutable chart-v* releases. The index and Artifact Hub ownership metadata are updated here; versioned chart packages are never replaced.' });
  if (metadata) {
    const path = join(temporary, 'artifacthub-repo.yml');
    writeFileSync(path, metadata);
    gh(['release', 'upload', 'helm-index', '--repo', REPOSITORY, '--clobber', path]);
  }
  gh(['release', 'upload', 'helm-index', '--repo', REPOSITORY, '--clobber', index]);
  if (indexRelease.draft) gh(['api', `${api}/releases/${indexRelease.id}`, '--method', 'PATCH', '--input', '-'], { draft: false, make_latest: 'false' });
  console.log(`Published chart ${release.version}; HTTP repository index updated. Artifact Hub admission/status is separate.`);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) throw new Error('Usage: node scripts/publish-helm-chart.ts PACKAGE_DIRECTORY PREPARED_INDEX_DIRECTORY');
  publishChart(resolve(process.argv[2]!), resolve(process.argv[3]!));
}
