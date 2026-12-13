// SPDX-License-Identifier: MPL-2.0
/**
 * Install-surface contract for repository artifacts after consolidating
 * documentation into `/info/`:
 *   - root INSTALL.md stays a short pointer to `/info/operate/install-work.html`
 *     with no duplicate systemd, Compose or Helm recipes;
 *   - instance.example.json parses and ships an owner persona and a pack directory
 *     that exists in the repository;
 *   - Helm evaluation values ship an owner persona and an http:// baseUrl;
 *   - Helm values.yaml declares service.port;
 *   - Compose waits on the PostgreSQL healthcheck instead of racing initdb.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseConfig } from '../server/src/config/instance.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_INSTALL = readFileSync(join(REPO, 'INSTALL.md'), 'utf8');

test('root INSTALL.md is a pointer at the canonical /info guide, not a second copy', () => {
  assert.match(ROOT_INSTALL, /https:\/\/lolly\.tools\/info\/operate\/install-work\.html/, 'INSTALL.md links the canonical guide');
  const lines = ROOT_INSTALL.split('\n').length;
  assert.ok(lines < 60, `INSTALL.md is a pointer (${lines} lines); install content belongs in /info/operate/install-work.html`);
  for (const recipe of [/systemd/i, /docker compose/i, /helm install/i, /EnvironmentFile/i]) {
    assert.ok(!recipe.test(ROOT_INSTALL), `INSTALL.md must not carry its own ${recipe} recipe`);
  }
});

test('instance.example.json is a working first config', () => {
  const cfg = parseConfig(readFileSync(join(REPO, 'instance.example.json'), 'utf8'));
  assert.ok(existsSync(resolve(REPO, cfg.instance.pack)), `instance.pack (${cfg.instance.pack}) must exist in the repo`);
  const groups = cfg.dev.users.flatMap((u) => u.groups ?? []);
  assert.ok(groups.includes('owner'), 'the example ships an owner persona');
});

test('the Helm eval install ships an owner persona and an http baseUrl', () => {
  const evalValues = readFileSync(join(REPO, 'deploy/helm/values-eval.yaml'), 'utf8');
  assert.match(evalValues, /groups:\s*\[owner\]/, 'values-eval.yaml ships a persona in group owner');
  const baseUrl = /baseUrl:\s*"([^"]+)"/.exec(evalValues)?.[1];
  assert.ok(baseUrl?.startsWith('http://'), `values-eval.yaml baseUrl must be http: for the TLS-free eval, got ${baseUrl}`);
});

test('deploy/helm/values.yaml declares service.port', () => {
  const port = /^\s*port:\s*(\d+)/m.exec(
    readFileSync(join(REPO, 'deploy/helm/values.yaml'), 'utf8').split('\nservice:')[1] ?? '',
  )?.[1];
  assert.ok(port, 'deploy/helm/values.yaml declares service.port');
});

test('the Compose stack waits for its database instead of racing it', () => {
  const compose = readFileSync(join(REPO, 'deploy/compose/docker-compose.yml'), 'utf8');
  assert.match(compose, /condition:\s*service_healthy/, 'server waits on the db healthcheck');
  assert.match(compose, /pg_isready/, 'db declares a healthcheck');
  assert.match(compose, /restart:\s*unless-stopped/, 'server recovers if the db goes away later');
});
