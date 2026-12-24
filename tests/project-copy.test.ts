// SPDX-License-Identifier: MPL-2.0
/** cli/project-copy.ts between two running instances: what arrives, what it names, and going on after a stop. */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CopyDeps, exportProject, folderOrder, importProject, readCopy, repoint } from '../cli/project-copy.ts';
import { resumableUpload } from '../cli/upload-client.ts';
import { buildApp } from '../server/src/api/app.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';

const servers: Server[] = [], dirs: string[] = [];
after(async () => { for (const s of servers) { s.closeAllConnections(); s.close(); } for (const d of dirs) await rm(d, { recursive: true, force: true }); });
const folder = async () => { const d = await mkdtemp(join(tmpdir(), 'lw-copy-')); dirs.push(d); return d; };

async function instance() {
  const store = Object.assign(createMemoryStore(), { storageKind: 'postgres' as const });
  const config = parseConfig(JSON.stringify({ rateLimit: { enabled: false }, dev: { enabled: true, users: ['ann', 'bob'].map((n) => ({ email: `${n}@test`, name: n, groups: [] })) } }));
  const app = buildApp({ config, store, blobs: createMemoryBlobStore(), secrets: { session: 's', link: 'l' } });
  const server = createServer(app); servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const as = async (name: string): Promise<CopyDeps> => {
    const cookie = (await fetch(`${base}/api/auth/dev?email=${name}@test`, { redirect: 'manual' })).headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
    return { base, headers: { cookie }, say: () => {}, request: (path, init = {}) => fetch(base + path, { method: init.method ?? 'GET',
      headers: { cookie, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) }) };
  };
  return { store, as };
}
const send = async (d: CopyDeps, method: string, path: string, body?: unknown) => { const r = await d.request(path, { method, ...(body === undefined ? {} : { body }) }); assert.ok(r.ok, `${method} ${path} ${r.status} ${await r.clone().text()}`); return await r.json() as any; };

async function seed(ann: CopyDeps) {
  const { id } = await send(ann, 'POST', '/api/v1/projects', { name: 'Spring “launch”', visibility: 'private' });
  const at = `/api/v1/projects/${id}`;
  const bytes = new Uint8Array(2_500_000).map((_, i) => i % 251);
  const up = async (name: string, data: Uint8Array, asset = {}) => (await resumableUpload({ base: ann.base, headers: ann.headers, target: { kind: 'project', projectId: id }, name, contentType: 'image/png', asset,
    source: { size: data.length, read: async (o, n) => data.subarray(o, o + n) }, state: { get: async () => null, set: async () => {}, delete: async () => {} } })).id;
  const big = await up('Photo.png', bytes, { type: 'image', format: 'png', width: 1200, meta: { name: 'Harbour' } }), same = await up('Photo again.png', bytes);
  const outer = (await send(ann, 'POST', `${at}/folders`, { name: 'Outer' })).folder.id, inner = (await send(ann, 'POST', `${at}/folders`, { name: 'Inner', parentId: outer })).folder.id;
  const one = (await send(ann, 'POST', `${at}/sessions`, { toolId: 'banner', toolVersion: '1.2.0', meta: { name: 'Banner' },
    inputs: { photo: `user/team/${big}`, link: `${ann.base}${at}/files/${same}`, packed: encodeURIComponent(`user/team/${big}`), heading: 'Quote " and \\ slash' } })).id;
  const two = (await send(ann, 'POST', `${at}/sessions`, { toolId: 'deck', inputs: { from: one }, meta: {} })).id;
  await send(ann, 'PUT', `/api/v1/sessions/${one}`, { rev: 1, inputs: { photo: `user/team/${big}`, link: `${ann.base}${at}/files/${same}`, packed: encodeURIComponent(`user/team/${big}`), heading: 'Quote " and \\ slash', next: two } });
  await send(ann, 'PUT', `${at}/folders/items/session/${one}`, { folderId: inner });
  await send(ann, 'PUT', `${at}/folders/items/file/${big}`, { folderId: outer });
  return { id, big, same, one, two, bytes };
}

test('a project arrives whole on another instance, naming its own files and sessions', async () => {
  const a = await instance(), b = await instance(), ann = await a.as('ann'), bob = await b.as('bob');
  const old = await seed(ann), dir = await folder();
  const copy = await exportProject(ann, old.id, dir);
  assert.deepEqual([copy.sessions.length, copy.files.length, copy.folders.length], [2, 2, 2]);
  assert.equal((await readdir(join(dir, 'files'))).length, 1, 'the same bytes are kept once');
  assert.equal((await stat(join(dir, 'project.json'))).mode & 0o777, 0o600);
  await assert.rejects(exportProject(await a.as('bob'), old.id, await folder()), /refused \(40[34]/, 'the copy is the person\'s own view');

  const made = await importProject(bob, dir);
  assert.deepEqual([made.sessions, made.files, made.folders, made.resumed], [2, 2, 2, false]);
  const at = `/api/v1/projects/${made.projectId}`;
  const { sessions, project } = await send(bob, 'GET', `${at}/sessions`), { files } = await send(bob, 'GET', `${at}/files`), { folders } = await send(bob, 'GET', `${at}/folders`);
  assert.equal(project.name, 'Spring “launch”');
  const banner = await send(bob, 'GET', `/api/v1/sessions/${sessions.find((s: any) => s.toolId === 'banner').id}`), deck = await send(bob, 'GET', `/api/v1/sessions/${sessions.find((s: any) => s.toolId === 'deck').id}`);
  const big = files.find((f: any) => f.name === 'Photo.png'), same = files.find((f: any) => f.name === 'Photo again.png');
  assert.deepEqual(banner.inputs, { photo: `user/team/${big.id}`, link: `${bob.base}${at}/files/${same.id}`, packed: `user%2Fteam%2F${big.id}`, heading: 'Quote " and \\ slash', next: deck.id });
  assert.equal(deck.inputs.from, banner.id);
  assert.deepEqual([banner.toolVersion, banner.meta.name], ['1.2.0', 'Banner']);
  assert.deepEqual(big.asset, { type: 'image', format: 'png', width: 1200, meta: { name: 'Harbour' } });
  for (const gone of [old.id, old.big, old.same, old.one, old.two, ann.base]) assert.equal(JSON.stringify([banner, deck, files, folders]).includes(gone), false, gone);
  const outer = folders.find((f: any) => f.name === 'Outer'), inner = folders.find((f: any) => f.name === 'Inner');
  assert.equal(inner.parentId, outer.id);
  assert.deepEqual([inner.items[0].ref, outer.items[0].ref], [banner.id, big.id]);
  const back = new Uint8Array(await (await bob.request(`${at}/files/${big.id}`)).arrayBuffer());
  assert.deepEqual(Buffer.compare(Buffer.from(back), Buffer.from(old.bytes)), 0);
  assert.equal((await b.store.getProject(made.projectId))!.visibility, 'private');
  await assert.rejects(importProject(bob, dir), /already on/);
  assert.equal((await send(ann, 'GET', `/api/v1/projects/${old.id}/sessions`)).sessions.length, 2, 'the source is as it was');
});

test('an import that stops goes on, and makes nothing twice', async () => {
  const a = await instance(), b = await instance(), ann = await a.as('ann'), bob = await b.as('bob');
  const old = await seed(ann), dir = await folder();
  await exportProject(ann, old.id, dir);
  let left = 0, runs = 0;
  const flaky: CopyDeps = { ...bob, request: async (path, init) => { if (init?.method && left-- <= 0) throw new Error('the network went away'); return bob.request(path, init); } };
  let made;
  while (!made) { left = 2; runs++; assert.ok(runs < 20); try { made = await importProject(flaky, dir); } catch (error) { assert.match((error as Error).message, /network went away/); } }
  assert.ok(runs > 3); assert.equal(made.resumed, true);
  const at = `/api/v1/projects/${made.projectId}`;
  assert.equal((await send(bob, 'GET', '/api/v1/projects')).projects.length, 1);
  assert.deepEqual([(await send(bob, 'GET', `${at}/sessions`)).sessions.length, (await send(bob, 'GET', `${at}/files`)).files.length, (await send(bob, 'GET', `${at}/folders`)).folders.length], [2, 2, 2]);
});

test('exporting again takes what changed, and a damaged copy is refused before anything is made', async () => {
  const a = await instance(), b = await instance(), ann = await a.as('ann'), bob = await b.as('bob');
  const old = await seed(ann), dir = await folder();
  await exportProject(ann, old.id, dir);
  await send(ann, 'PUT', `/api/v1/sessions/${old.two}`, { rev: 1, inputs: { from: 'changed' } });
  let reads = 0;
  const again = await exportProject({ ...ann, request: (path, init) => { if (/\/sessions\/ses_|\/files\/fil_/.test(path)) reads++; return ann.request(path, init); } }, old.id, dir);
  assert.equal(reads, 1); assert.equal(again.sessions.find((s) => s.id === old.two)!.inputs.from, 'changed');
  const other = (await send(ann, 'POST', '/api/v1/projects', { name: 'Other' })).id;
  await assert.rejects(exportProject(ann, other, dir), /another project/);
  const file = join(dir, 'files', again.files[0]!.checksum);
  await writeFile(file, 'not the photo');
  await assert.rejects(importProject(bob, dir), /was changed/);
  assert.equal((await send(bob, 'GET', '/api/v1/projects')).projects.length, 0);
  await exportProject(ann, old.id, dir);
  assert.equal((await readFile(file)).length, old.bytes.length, 'a new export repairs it');
});

test('a copy from somewhere else cannot reach outside its folder or loop', () => {
  const good = { schema: 'lolly-project-copy-v1', exportedAt: '', source: { base: 'https://a.test', projectId: 'prj_a' }, name: 'A', folders: [], sessions: [], files: [], notIncluded: [] };
  assert.equal(readCopy(JSON.stringify(good)).name, 'A');
  const file = { id: 'fil_a', name: 'x', size: 1, checksum: 'a'.repeat(64), contentType: 'image/png', asset: {} };
  for (const bad of [{ schema: 'other' }, { files: [{ ...file, checksum: '../../etc/passwd' }] }, { files: [file, file] }, { sessions: [{ id: '../x', toolId: 'a', inputs: {}, meta: {} }] }, { folders: [{ id: 'f', parentId: 'a/b', name: 'x', items: [] }] }]) {
    assert.throws(() => readCopy(JSON.stringify({ ...good, ...bad })), /not a project copy/, JSON.stringify(bad));
  }
  const loop = folderOrder([{ id: 'a', parentId: 'b', name: 'A', items: [] }, { id: 'b', parentId: 'a', name: 'B', items: [] }, { id: 'c', parentId: 'gone', name: 'C', items: [] }]);
  assert.deepEqual(new Map(loop.map((f) => [f.id, f.parentId])), new Map([['c', null], ['a', null], ['b', 'a']]));
  assert.deepEqual(repoint({ a: 'fil_1 fil_12' }, { fil_1: 'X', fil_12: 'Y' }, 'https://a.test', 'https://b.test'), { a: 'X Y' });
});
