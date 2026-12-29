// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { deploymentPackages, release, writePackages } from '../scripts/marketplace-packages.ts';
import { prepareInstance } from '../scripts/prepare-marketplace-instance.ts';
import { instanceConfiguration, prepareConfiguration } from '../deploy/marketplaces/server-start.mjs';
import { archivePaths, bindShellCatalogueKey, installationCatalogueKey, prepareContent } from '../deploy/marketplaces/content-init.mjs';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { parseConfig } from '../server/src/config/instance.ts';
import { startupChecks } from '../server/src/setup/checks.ts';
import { mergeIndex } from '../scripts/helm-index.ts';
import { findRelease, repositoryMetadata } from '../scripts/publish-helm-chart.ts';

const settings = { LOLLY_DOMAIN: 'work.example.test', LOLLY_OIDC_ISSUER: 'https://idp.example.test/tenant', LOLLY_OIDC_CLIENT_ID: 'lolly-client', LOLLY_OWNER_EMAIL: 'owner@example.test' };
const env = { ...settings, LOLLY_AUTH_MODE: 'oidc', LW_SHELL_SHA256: release.shell.sha256, LW_CATALOG_GENERATION: '1', LW_SOURCE_CATALOG_PUBLIC_KEY: JSON.stringify(release.sourceCatalogPublicKey),
  LW_SESSION_SECRET: 'session'.repeat(10), LW_LINK_SECRET: 'links'.repeat(10), LW_CREDENTIAL_SECRET: 'credential'.repeat(10), DATABASE_URL: 'postgres://operator:password@db/lollywork' };

test('public listings use the Work overview on Lolly Tools', () => {
  const home = 'https://lolly.tools/info/start/what-lolly-work-does-today.html';
  const metadata = (file: string) => parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'));
  const chart = metadata('deploy/helm/Chart.yaml');
  assert.equal(chart.home, home);
  assert.ok(chart.annotations['artifacthub.io/links'].includes(home + '#try-the-demo'));
  assert.equal(metadata('publiccode.yml').landingURL, home);
  assert.equal(metadata('deploy/dokploy/lolly-work/meta.json').links.website, home);
  assert.equal(deploymentPackages().meta.links.website, home);
});

test('generated adapters retain exact shared runtime scripts after Compose interpolation', () => {
  writePackages(true);
  const packages = deploymentPackages(), vm = parse(packages.compose), dokploy = parse(packages.dokploy);
  for (const compose of [vm, dokploy]) {
    for (const [service, file] of [['content', 'content-init'], ['server', 'server-start']]) {
      const code = compose.services[service!].command[3].replaceAll('$$', '$');
      assert.equal(code, readFileSync(new URL(`../deploy/marketplaces/${file}.mjs`, import.meta.url), 'utf8'));
      assert.ok(!/(?<!\$)\$(?!\$)/.test(compose.services[service!].command[3]), 'all code dollars survive Compose unchanged');
    }
    assert.equal(compose.services.server.image, release.serverImage);
    assert.equal(compose.services.content.image, release.serverImage);
    assert.equal(compose.services.server.depends_on.content.condition, 'service_completed_successfully');
    assert.equal(compose.services.server.depends_on.db.condition, 'service_healthy');
    assert.equal(compose.services.server.stop_grace_period, '60s');
    for (const name of ['server', 'db', 'content']) assert.equal(compose.services[name].ports, undefined);
    assert.deepEqual(compose.services.server.volumes, ['content:/app/content:ro', 'keys:/app/keys:ro', 'state:/app/state']);
    assert.equal(compose.services.db.environment.LW_SESSION_SECRET, undefined);
    assert.equal(compose.services.server.build, undefined);
    assert.equal(compose.services['render-worker'], undefined);
  }
  assert.equal(dokploy.services.caddy, undefined);
  assert.deepEqual(vm.services.caddy.ports, ['80:80', '443:443', '443:443/udp']);
  const profile = parse(readFileSync(new URL('../deploy/helm/values-official-release.yaml', import.meta.url), 'utf8'));
  assert.equal(profile.image.repository + '@' + profile.image.digest, release.serverImage);
  assert.equal(profile.renderWorker.image.repository + '@' + profile.renderWorker.image.digest, release.workerImage);
  assert.equal(profile.renderWorker.enabled, false);
});

test('the Coolify recipe uses magic variables, no build or host ports, and keeps the shared scripts', () => {
  const packages = deploymentPackages(), text = packages.coolify, compose = parse(text), dokploy = parse(packages.dokploy);
  for (const header of ['documentation', 'slogan', 'category', 'tags', 'port']) assert.match(text, new RegExp(`^# ${header}: \\S`, 'm'));
  assert.match(text, /^# port: 8787$/m);
  assert.doesNotMatch(text, /^\s+(build|ports|expose):/m);
  assert.doesNotMatch(text, /^\s+restart: no$/m, 'a bare no is a boolean in YAML 1.1');
  assert.doesNotMatch(text, /[&*]a\d/, 'no YAML anchors');
  assert.doesNotMatch(text, /:\?set /, 'every required secret maps to a Coolify generator');
  const server = compose.services.server.environment as string[];
  assert.equal(server[0], 'SERVICE_FQDN_SERVER_8787', 'routes the domain to the internal port');
  assert.ok(server.includes('LOLLY_DOMAIN=${SERVICE_FQDN_SERVER}'), 'the hostname has no scheme or port');
  assert.ok(server.includes('LOLLY_OWNER_EMAIL=${LOLLY_OWNER_EMAIL:?}'));
  assert.ok(!/SERVICE_\w*_\w*_\w*_\d+/.test(text.replace(/SERVICE_PASSWORD_64_\w+/g, '')), 'ID tokens contain no underscore before a port');
  const secrets = Object.fromEntries(server.filter(e => /^LW_(SESSION|LINK|CREDENTIAL)_SECRET=/.test(e)).map(e => e.split('=')));
  assert.deepEqual(secrets, { LW_SESSION_SECRET: '${SERVICE_PASSWORD_64_SESSION}', LW_LINK_SECRET: '${SERVICE_PASSWORD_64_LINK}', LW_CREDENTIAL_SECRET: '${SERVICE_PASSWORD_64_CREDENTIAL}' });
  assert.ok(server.includes('DATABASE_URL=postgres://lolly:${SERVICE_PASSWORD_64_POSTGRES}@db:5432/lollywork'));
  assert.ok((compose.services.db.environment as string[]).includes('POSTGRES_PASSWORD=${SERVICE_PASSWORD_64_POSTGRES}'));
  assert.equal(compose.services.content.exclude_from_hc, true);
  assert.equal(compose.services.content.restart, 'no');
  assert.equal(compose.services.caddy, undefined);
  for (const name of ['content', 'db', 'server']) {
    assert.equal(compose.services[name].ports, undefined);
    assert.equal(compose.services[name].build, undefined);
    assert.equal(compose.services[name].image, dokploy.services[name].image);
  }
  for (const service of ['content', 'server']) {
    assert.equal(compose.services[service].command[3].replaceAll('$$', '$'), readFileSync(new URL(`../deploy/marketplaces/${service === 'content' ? 'content-init' : 'server-start'}.mjs`, import.meta.url), 'utf8'));
  }
  assert.deepEqual(compose.services.server.volumes, dokploy.services.server.volumes);
  assert.ok(!/postgres:\/\/[^$]*:[^$@]+@/.test(text.replace(/\$\{[^}]+\}/g, '')), 'no literal credentials');
});

test('every qualified architecture keeps a required native Compose qualification leg', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/helm-qualification.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs['neutral-compose'];
  const native: Record<string, string[]> = { amd64: ['ubuntu-latest', 'ubuntu-24.04'], arm64: ['ubuntu-24.04-arm'] };
  const legs: { arch: string; runner: string; required: boolean }[] = job.strategy.matrix.include;
  assert.equal(job['runs-on'], '${{ matrix.runner }}');
  assert.equal(job['continue-on-error'], '${{ !matrix.required }}');
  const boot = job.steps.find((step: { run?: string }) => step.run === 'node scripts/qualify-marketplace-compose.ts');
  assert.equal(boot.env.LW_MARKETPLACE_ARCHITECTURE, '${{ matrix.arch }}', 'the driver refuses a runner of another architecture');
  for (const leg of legs) assert.ok(native[leg.arch]?.includes(leg.runner), `${leg.arch} runs on a native runner, never under emulation`);
  assert.ok(release.qualifiedArchitectures.includes('amd64'));
  for (const arch of release.qualifiedArchitectures) {
    assert.equal(legs.find(leg => leg.arch === arch)?.required, true, `${arch} stays a required leg while release.json lists it as qualified`);
  }
});

test('neutral production configuration admits the named owner and disables development and inherited roles', () => {
  const config = parseConfig(JSON.stringify(instanceConfiguration(env)));
  assert.equal(config.instance.baseUrl, 'https://work.example.test');
  assert.equal(config.deployment.application, 'web');
  assert.deepEqual(config.idp.bootstrapOwners, ['owner@example.test']);
  assert.deepEqual(config.idp.admission?.emails, ['owner@example.test']);
  assert.deepEqual(config.idp.roleGroups, { owner: ['lolly-owner'], admin: [], approver: [], author: [] });
  assert.equal(config.dev.enabled, false);
  assert.equal(config.proxyAuth.enabled, false);
  assert.equal(config.policy.telemetry, 'off');
  assert.equal(config.render.worker.url, '');
  assert.deepEqual(config.instance.catalogPublicKey, release.sourceCatalogPublicKey);
  const checks = startupChecks(config, { session: env.LW_SESSION_SECRET, link: env.LW_LINK_SECRET }, true);
  assert.deepEqual(checks.filter(c => ['fail', 'warning'].includes(c.status) && c.id !== 'web-shell'), []);
  for (const key of ['LOLLY_DOMAIN', 'LOLLY_OIDC_ISSUER', 'LOLLY_OIDC_CLIENT_ID', 'LOLLY_OWNER_EMAIL', 'LW_SESSION_SECRET', 'DATABASE_URL']) {
    assert.throws(() => instanceConfiguration({ ...env, [key]: '' }));
  }
  for (const value of ['https://work.example.test', 'work.example.test/path', 'work.example.test";bad']) assert.throws(() => instanceConfiguration({ ...env, LOLLY_DOMAIN: value }));
  assert.throws(() => instanceConfiguration({ ...env, LOLLY_OIDC_ISSUER: 'http://idp.example.test' }));
  assert.equal(parseConfig(JSON.stringify(instanceConfiguration({ ...env, LOLLY_OIDC_ISSUER: 'https://idp.example.test/' }))).idp.issuer, 'https://idp.example.test/');
});

test('built-in sign-in needs a host-controlled owner link and no external IdP', () => {
  const cfg = parseConfig(JSON.stringify(instanceConfiguration({ ...env, LOLLY_AUTH_MODE: 'password', LOLLY_OIDC_ISSUER: '', LOLLY_OIDC_CLIENT_ID: '' })));
  assert.equal(cfg.idp.issuer, '');
  assert.equal(cfg.idp.additional[0]?.kind, 'password');
  assert.deepEqual(cfg.idp.bootstrapOwners, ['owner@example.test']);
  assert.equal(cfg.dev.enabled, false);
  assert.equal(startupChecks(cfg, { session: env.LW_SESSION_SECRET, link: env.LW_LINK_SECRET }, true).find(c => c.id === 'identity')?.status, 'pass');
});

test('configuration survives operator changes and moves only managed content on upgrade', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lolly-config-test-'));
  try {
    const path = join(directory, 'instance.json');
    prepareConfiguration(env, path);
    const configured = JSON.parse(readFileSync(path, 'utf8'));
    configured.policy.guestLinks.enabled = true;
    configured.idp.clientId = 'operator-updated-client';
    writeFileSync(path, JSON.stringify(configured));
    prepareConfiguration({ ...env, LW_SHELL_SHA256: 'a'.repeat(64), LW_CATALOG_GENERATION: '2' }, path);
    const next = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(next.policy.guestLinks.enabled, true);
    assert.equal(next.idp.clientId, 'operator-updated-client');
    assert.equal(next.instance.pack, '/app/content/' + 'a'.repeat(64) + '/pack');
    assert.equal(next.instance.shellDir, '/app/content/' + 'a'.repeat(64) + '/shell');
    assert.equal(next.instance.catalogPublicationGeneration, 2);
    assert.deepEqual(next.instance.catalogPublicKey, release.sourceCatalogPublicKey);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('instance preparation generates distinct stable private secrets and refuses an existing installation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lolly-instance-test-'));
  try {
    const first = join(directory, 'one'), second = join(directory, 'two');
    prepareInstance(first, settings); prepareInstance(second, settings);
    const before = readFileSync(join(first, '.env'), 'utf8');
    assert.equal(statSync(join(first, '.env')).mode & 0o777, 0o600);
    assert.match(before, /POSTGRES_PASSWORD='[a-f0-9]{64}'/);
    assert.notEqual(before, readFileSync(join(second, '.env'), 'utf8'));
    assert.throws(() => prepareInstance(first, settings), /EEXIST/);
    assert.equal(readFileSync(join(first, '.env'), 'utf8'), before);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the shell download survives a dropped connection and a busy server, and gives up on a refusal', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lolly-content-retry-'));
  try {
    const fixture = join(directory, 'fixture');
    mkdirSync(join(fixture, 'catalog/tools'), { recursive: true }); mkdirSync(join(fixture, 'tools'));
    writeFileSync(join(fixture, 'index.html'), '<html>neutral</html>');
    writeFileSync(join(fixture, 'catalog/tools/index.json'), '{}');
    const archive = join(directory, 'shell.tgz');
    execFileSync('tar', ['-czf', archive, '-C', fixture, '.']);
    const body = readFileSync(archive), pin = { url: 'https://release.example.test/shell.tgz', sha256: createHash('sha256').update(body).digest('hex') };
    const cut = () => new Response(new ReadableStream({ start(stream) { stream.enqueue(body.subarray(0, 40)); }, pull(stream) { stream.error(new Error('connection reset')); } }));
    const run = async (name: string, answers: Array<() => Response>) => {
      const waits: number[] = []; let calls = 0;
      const download = (async () => answers[Math.min(calls++, answers.length - 1)]!()) as typeof fetch;
      const outcome = await prepareContent(pin, join(directory, name), join(directory, `${name}-keys`), download, async ms => { waits.push(ms); }).then(() => 'installed', error => (error as Error).message);
      return { outcome, calls, waits };
    };
    assert.deepEqual(await run('recovers', [cut, () => new Response('', { status: 503 }), () => new Response(body)]), { outcome: 'installed', calls: 3, waits: [10000, 20000] });
    assert.deepEqual(await run('stays-down', [cut]), { outcome: 'connection reset', calls: 3, waits: [10000, 20000] });
    assert.deepEqual(await run('refused', [() => new Response('', { status: 404 })]), { outcome: 'Pinned shell download failed (404)', calls: 1, waits: [] });
    const changed = await run('changed', [() => new Response('other bytes')]);
    assert.deepEqual([changed.calls, /checksum differs/.test(changed.outcome)], [1, true], 'wrong bytes are never asked for twice');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('content preparation verifies bytes before extraction and retains keys and old releases on update', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lolly-content-test-'));
  try {
    const fixture = join(directory, 'fixture');
    mkdirSync(join(fixture, 'catalog/tools'), { recursive: true }); mkdirSync(join(fixture, 'tools'));
    writeFileSync(join(fixture, 'index.html'), '<html>neutral</html>');
    writeFileSync(join(fixture, 'catalog/tools/index.json'), '{}');
    const archive = join(directory, 'shell.tgz');
    execFileSync('tar', ['-czf', archive, '-C', fixture, '.']);
    const body = readFileSync(archive), pin = { url: 'https://release.example.test/shell.tgz', sha256: createHash('sha256').update(body).digest('hex') };
    const content = join(directory, 'content'), keys = join(directory, 'keys');
    const download = (async () => new Response(body)) as typeof fetch;
    await assert.rejects(prepareContent({ ...pin, sha256: '0'.repeat(64) }, content, keys, download), /checksum differs/);
    assert.equal(existsSync(join(content, '0'.repeat(64))), false);
    const target = await prepareContent(pin, content, keys, download);
    assert.equal(readFileSync(join(target, 'shell/index.html'), 'utf8'), '<html>neutral</html>');
    assert.equal(readFileSync(join(target, 'pack/catalog/tools/index.json'), 'utf8'), '{}');
    assert.equal(statSync(target).mode & 0o777, 0o755, 'the non-root server can traverse the release');
    const key = readFileSync(join(keys, 'catalog.jwk'), 'utf8');
    assert.equal(JSON.parse(key).crv, 'P-256');
    assert.equal(await prepareContent(pin, content, keys, (async () => { throw Error('cached release must not download'); }) as typeof fetch), target);
    writeFileSync(join(fixture, 'index.html'), '<html>next</html>');
    execFileSync('tar', ['-czf', archive, '-C', fixture, '.']);
    const next = readFileSync(archive);
    await prepareContent({ ...pin, sha256: createHash('sha256').update(next).digest('hex') }, content, keys, (async () => new Response(next)) as typeof fetch);
    assert.equal(readFileSync(join(keys, 'catalog.jwk'), 'utf8'), key);
    assert.equal(readFileSync(join(target, 'shell/index.html'), 'utf8'), '<html>neutral</html>');
    assert.throws(() => archivePaths('../outside\nindex.html\ncatalog/tools/index.json'), /unsafe/);
    const linkRoot = join(directory, 'link'); symlinkSync(content, linkRoot);
    await assert.rejects(prepareContent(pin, linkRoot, keys, download), /physical/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

const download = (body: Buffer) => (async () => new Response(body)) as typeof fetch;

test('the served shell trusts the installation catalogue key while the pack keeps the publisher signature', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lolly-content-key-test-'));
  try {
    const publisher = release.sourceCatalogPublicKey, literal = (key: { x: string; y: string }) => `{"kty":"EC","crv":"P-256","x":"${key.x}","y":"${key.y}"}`;
    const fixture = join(directory, 'fixture');
    mkdirSync(join(fixture, 'catalog/tools'), { recursive: true }); mkdirSync(join(fixture, 'tools')); mkdirSync(join(fixture, '_app'));
    writeFileSync(join(fixture, 'index.html'), '<html>shell</html>');
    writeFileSync(join(fixture, 'catalog/tools/index.json'), '{"tools":[]}');
    writeFileSync(join(fixture, 'catalog/tools/index.sig.json'), JSON.stringify({ keyId: 'publisher', note: literal(publisher) }));
    const boot = `const pinned=\`${literal(publisher)}\`;const env={VITE_CATALOG_PUBLIC_KEY_JWK:\`${literal(publisher)}\`};`;
    writeFileSync(join(fixture, '_app/web-boot-test.js'), boot);
    writeFileSync(join(fixture, '_app/web-boot-test.js.br'), brotliCompressSync(boot));
    writeFileSync(join(fixture, '_app/web-boot-test.js.gz'), gzipSync(boot));
    writeFileSync(join(fixture, '_app/view-test.js'), 'export const view = 1;');
    const archive = join(directory, 'shell.tgz');
    execFileSync('tar', ['-czf', archive, '-C', fixture, '.']);
    const body = readFileSync(archive), sha256 = createHash('sha256').update(body).digest('hex');
    const pin = { url: 'https://release.example.test/shell.tgz', sha256, catalogPublicKey: publisher };
    const content = join(directory, 'content'), keys = join(directory, 'keys');
    const target = await prepareContent(pin, content, keys, download(body));
    const installation = installationCatalogueKey(join(keys, 'catalog.jwk'));
    assert.notEqual(installation.x, publisher.x);
    const served = readFileSync(join(target, 'shell/_app/web-boot-test.js'));
    assert.equal(served.toString(), boot.replaceAll(literal(publisher), literal(installation)), 'every pinned copy names the installation key');
    assert.ok(brotliDecompressSync(readFileSync(join(target, 'shell/_app/web-boot-test.js.br'))).equals(served), 'the brotli copy matches');
    assert.ok(gunzipSync(readFileSync(join(target, 'shell/_app/web-boot-test.js.gz'))).equals(served), 'the gzip copy matches');
    assert.equal(readFileSync(join(target, 'shell/_app/view-test.js'), 'utf8'), 'export const view = 1;');
    assert.equal(readFileSync(join(target, 'pack/catalog/tools/index.sig.json'), 'utf8'), readFileSync(join(fixture, 'catalog/tools/index.sig.json'), 'utf8'), 'the pack keeps the publisher envelope');
    const binding = JSON.parse(readFileSync(join(target, 'catalogue-key.json'), 'utf8'));
    assert.deepEqual([binding.publisher.x, binding.installation.x, binding.files], [publisher.x, installation.x, ['web-boot-test.js']]);
    assert.equal(await prepareContent(pin, content, keys, (async () => { throw Error('cached release must not download'); }) as typeof fetch), target);
    // Content installed before the binding existed is never silently reused.
    rmSync(join(target, 'catalogue-key.json'));
    await assert.rejects(prepareContent(pin, content, keys, download(body)), /does not trust this installation/);
    // A shell that does not pin the publisher key is refused before anything is installed.
    writeFileSync(join(fixture, '_app/web-boot-test.js'), 'const pinned = "";');
    execFileSync('tar', ['-czf', archive, '-C', fixture, '.']);
    const other = readFileSync(archive), otherPin = { ...pin, sha256: createHash('sha256').update(other).digest('hex') };
    await assert.rejects(prepareContent(otherPin, content, keys, download(other)), /does not pin the release catalogue key/);
    assert.equal(existsSync(join(content, otherPin.sha256)), false);
    assert.throws(() => bindShellCatalogueKey(join(target, 'shell'), { ...publisher, crv: 'P-384' }, installation), /P-256/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('HTTP repository updates retain older versions and refuse replacement bytes', () => {
  const entry = (version: string, hash: string) => ({ apiVersion: 'v1', entries: { 'lolly-work': [{ version, digest: hash, urls: [`https://github.com/lolly-tools/lolly-work/releases/download/chart-v${version}/lolly-work-${version}.tgz`] }] } });
  const previous = JSON.stringify(entry('0.3.1', 'a'.repeat(64))), fresh = JSON.stringify(entry('0.3.2', 'b'.repeat(64)));
  const merged = mergeIndex(previous, fresh);
  assert.deepEqual(parse(merged).entries['lolly-work'].map((v: { version: string }) => v.version), ['0.3.2', '0.3.1']);
  assert.equal(parse(mergeIndex(merged, fresh)).entries['lolly-work'].length, 2);
  assert.throws(() => mergeIndex(merged, JSON.stringify(entry('0.3.2', 'c'.repeat(64)))), /different bytes/);
  assert.throws(() => mergeIndex('{"entries":{"other":[]}}', fresh), /Unexpected/);
});

test('Artifact Hub ownership metadata contains actual configured identity or remains absent', () => {
  assert.equal(repositoryMetadata({}), undefined);
  assert.throws(() => repositoryMetadata({ ARTIFACTHUB_REPOSITORY_ID: 'replace-me' }), /actual/);
  const metadata = parse(repositoryMetadata({ ARTIFACTHUB_REPOSITORY_ID: '12345678-1234-1234-1234-123456789abc', ARTIFACTHUB_OWNER_EMAIL: 'maintainer@example.test' })!);
  assert.equal(metadata.owners[0].email, 'maintainer@example.test');
  assert.equal(metadata.official, undefined);
});

test('publication retries recover only the matching draft after a missing published release', () => {
  const missing = () => { throw { stderr: 'gh: Not Found (HTTP 404)' }; };
  const draft = { tag_name: 'chart-v0.3.2', draft: true, target_commitish: 'reviewed-source' };
  assert.equal(findRelease('chart-v0.3.2', missing, () => [{ ...draft, tag_name: 'another-chart' }, draft]), draft);
  assert.equal(findRelease('chart-v0.3.2', missing, () => [{ ...draft, draft: false }]), null);
  assert.throws(() => findRelease('chart-v0.3.2', () => { throw new Error('API unavailable'); }, () => [draft]), /API unavailable/);
});
