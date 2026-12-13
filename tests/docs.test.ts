// SPDX-License-Identifier: MPL-2.0
/**
 * Documentation routing contract after retiring the duplicate `/api/v1/docs`
 * bundle: `/api/v1/docs*` is gone, `/healthz` advertises `docsBase` for the
 * deployment shape, and the server and console `/info/` path tables stay in
 * lockstep.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { buildApp } from '../server/src/api/app.ts';
import {
  PUBLIC_DOCS_BASE,
  WORK_DOC_PATHS,
  docsBaseFor,
  docsHrefFor,
} from '../server/src/lib/docs-links.ts';
import {
  SPOTLIGHT_DOC_ENTRIES,
  WORK_DOC_PATHS as CONSOLE_WORK_DOC_PATHS,
  docsHref,
  setDocsBase,
} from '../console/docs-links.js';

const servers: Server[] = [];

async function boot(
  instance: Record<string, unknown> = {},
  devEnabled = true,
): Promise<string> {
  const pack = await mkdtemp(join(tmpdir(), 'lw-pack-'));
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await writeFile(
    join(pack, 'catalog', 'tools', 'index.json'),
    JSON.stringify({ version: 1, tools: [] }),
  );
  const config = parseConfig(
    JSON.stringify({
      instance: { name: 'Docs Hub', baseUrl: 'http://localhost', pack, ...instance },
      ...(devEnabled
        ? { dev: { enabled: true, users: [{ email: 'member@test', name: 'Mo Member', groups: ['staff'] }] } }
        : {
            idp: {
              issuer: 'https://idp.invalid',
              clientId: '',
              groupsClaim: 'groups',
              claimMap: { email: 'email' },
            },
            policy: { defaultAccessMode: 'gated' },
            dev: { enabled: false, users: [] },
          }),
      rateLimit: { enabled: false },
    }),
  );
  const app = buildApp({
    config,
    store: createMemoryStore(),
    secrets: { session: 's3', link: 'l3' },
  });
  const server = createServer((req, res) => void app(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, () => r()));
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
}

after(() => {
  for (const s of servers) s.close();
});

test('the retired /api/v1/docs endpoints return 404 on sandbox and governed deployments', async () => {
  const sandbox = await boot();
  const governed = await boot({}, false);
  for (const base of [sandbox, governed]) {
    for (const path of [
      '/api/v1/docs',
      '/api/v1/docs/overview',
      '/api/v1/docs/img/logo.svg',
      '/api/v1/docs/shots/console.svg',
      '/api/v1/docs/shots/console.svg/cred',
    ]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 404, `${base}${path}`);
    }
    const authCfg = (await (await fetch(`${base}/api/auth/config`)).json()) as Record<string, unknown>;
    assert.equal('publicDocs' in authCfg, false, 'publicDocs flag retired from /api/auth/config');
  }
});

test('/healthz advertises docsBase matching combined, split and Work-only deployments', async () => {
  const standalone = await boot();
  const split = await boot({ appUrl: 'https://lolly.example.com/' });
  const combined = await boot({ shellDir: '/nonexistent-dist' });

  const baseOf = async (origin: string) =>
    ((await (await fetch(`${origin}/healthz`)).json()) as { docsBase: string }).docsBase;

  assert.equal(await baseOf(standalone), PUBLIC_DOCS_BASE);
  assert.equal(await baseOf(split), 'https://lolly.example.com/info');
  assert.equal(await baseOf(combined), '/info');
  assert.equal(docsBaseFor({}, true), '/info', 'LW_SHELL_ORIGIN proxy serves /info same-origin');
});

test('server and console documentation maps stay identical and produce canonical /info URLs', () => {
  assert.deepEqual(CONSOLE_WORK_DOC_PATHS, WORK_DOC_PATHS);
  for (const [slug, rel] of Object.entries(WORK_DOC_PATHS)) {
    assert.match(slug, /^[a-z0-9][a-z0-9-]*$/);
    assert.match(rel, /^(?:start|build|manage|operate|trust)\/[a-z0-9-]+$/);
    setDocsBase('/info');
    assert.equal(docsHref(slug), `/info/${rel}.html`);
    assert.equal(docsHrefFor('/info', slug), `/info/${rel}.html`);
  }
  for (const entry of SPOTLIGHT_DOC_ENTRIES) {
    assert.ok(Object.hasOwn(WORK_DOC_PATHS, entry.slug), `Spotlight slug ${entry.slug} is mapped`);
  }
  setDocsBase('https://lolly.tools/info/');
  assert.equal(docsHref(), 'https://lolly.tools/info/');
  assert.equal(docsHref('operations', 'backup-and-restore'), 'https://lolly.tools/info/operate/operations.html#backup-and-restore');
  assert.equal(docsHrefFor('https://lolly.tools/info/', 'operations', 'backup-and-restore'), 'https://lolly.tools/info/operate/operations.html#backup-and-restore');
  setDocsBase('/info');
});
