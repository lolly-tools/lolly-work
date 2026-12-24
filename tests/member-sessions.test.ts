// SPDX-License-Identifier: MPL-2.0
/** Seeing where someone is signed in, and signing out one device (iam/member-sessions.ts), over real HTTP. */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { deviceName } from '../server/src/iam/member-sessions.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';

const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); });
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
const LAPTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';

async function boot() {
  const pack = await mkdtemp(join(tmpdir(), 'lw-sessions-'));
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({ version: 1, tools: [] }));
  const users = [{ email: 'root@test', name: 'Root', groups: ['lolly-owners'] }, { email: 'ada@test', name: 'Ada', groups: ['lolly-admins'] },
    { email: 'dana@test', name: 'Dana', groups: [] }, { email: 'eli@test', name: 'Eli', groups: [] }];
  const config = parseConfig(JSON.stringify({ instance: { name: 'Sessions', pack }, rateLimit: { enabled: false }, dev: { enabled: true, users },
    idp: { roleGroups: { owner: ['lolly-owners'], admin: ['lolly-admins'] } } }));
  const store = createMemoryStore();
  const app = buildApp({ config, store, blobs: createMemoryBlobStore(), secrets: { session: 'sSess', link: 'lSess' } });
  const server = createServer((req, res) => void app(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const login = async (who: string, agent = LAPTOP) => {
    const res = await fetch(`${base}/api/auth/dev?email=${who}@test`, { redirect: 'manual' });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
    const call = async (method: string, path: string) => {
      const r = await fetch(base + path, { method, headers: { cookie, 'user-agent': agent } });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    await call('GET', '/api/v1/me/sessions');
    return call;
  };
  const idOf = async (who: string) => (await store.listUsers()).find((u) => u.email === `${who}@test`)!.id;
  return { store, login, idOf, base };
}

test('a device is named only from known words', () => {
  assert.equal(deviceName(PHONE), 'Safari on iPhone');
  assert.equal(deviceName(LAPTOP), 'Firefox on Windows');
  assert.equal(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0'), 'Edge on Mac');
  assert.equal(deviceName('<script>alert(1)</script>'), 'Another device');
  assert.equal(deviceName(undefined), 'Another device');
});

test('a person sees their own devices and signs out one of them', async () => {
  const w = await boot();
  const phone = await w.login('dana', PHONE), laptop = await w.login('dana');
  const { body } = await laptop('GET', '/api/v1/me/sessions');
  assert.deepEqual(body.sessions.map((s: any) => [s.device, s.current]).sort(), [['Firefox on Windows', true], ['Safari on iPhone', false]]);
  assert.equal(JSON.stringify(body).includes('Mozilla'), false, 'the full user agent is not kept');
  const lost = body.sessions.find((s: any) => !s.current).id;
  assert.equal((await laptop('POST', `/api/v1/me/sessions/${lost}/end`)).status, 200);
  assert.equal((await phone('GET', '/api/v1/me/sessions')).status, 401, 'the phone is signed out on its next request');
  assert.equal((await laptop('GET', '/api/v1/me/sessions')).body.sessions.length, 1, 'the laptop is not');
  assert.equal((await laptop('POST', `/api/v1/me/sessions/${lost}/end`)).status, 404);
  const row = (await w.store.listAudit()).find((e) => e.action === 'user.session.ended')!;
  assert.deepEqual(row.payload, { device: 'Safari on iPhone', self: true });
});

test("another person's session cannot be ended from /me, and an administrator can end it", async () => {
  const w = await boot();
  const dana = await w.login('dana', PHONE), eli = await w.login('eli'), ada = await w.login('ada'), root = await w.login('root');
  const id = (await dana('GET', '/api/v1/me/sessions')).body.sessions[0].id;
  assert.equal((await eli('POST', `/api/v1/me/sessions/${id}/end`)).status, 404);
  assert.equal((await dana('GET', '/api/v1/me/sessions')).status, 200);
  const path = `/api/v1/users/${await w.idOf('dana')}/sessions`;
  assert.equal((await eli('GET', path)).status, 403);
  assert.equal((await ada('GET', path)).body.sessions[0].device, 'Safari on iPhone');
  assert.equal((await ada('POST', `${path}/${id}/end`)).status, 200);
  assert.equal((await dana('GET', '/api/v1/me/sessions')).status, 401);
  const owner = `/api/v1/users/${await w.idOf('root')}/sessions`;
  assert.equal((await ada('GET', owner)).status, 403, 'an owner is an owner\'s to manage');
  assert.equal((await root('GET', owner)).status, 200);
});

test('signing out everywhere empties the list, and nobody signed out can read it', async () => {
  const w = await boot();
  const dana = await w.login('dana', PHONE), ada = await w.login('ada');
  const user = `/api/v1/users/${await w.idOf('dana')}`;
  assert.equal((await ada('POST', `${user}/revoke-sessions`)).status, 200);
  assert.deepEqual((await ada('GET', `${user}/sessions`)).body.sessions, []);
  assert.equal((await dana('GET', '/api/v1/me/sessions')).status, 401);
  assert.equal((await fetch(`${w.base}/api/v1/me/sessions`)).status, 401);
});
