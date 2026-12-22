/** Placements over real HTTP: one public address whose piece can be moved,
 *  replaced, ended or withdrawn, and what an embedding page is told. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { createMemoryBlobStore } from '../server/src/blobs/memory.ts';
import { instanceAssetEntry } from '../server/src/catalog/instance-assets.ts';
import { classifyAccountRoute } from '../server/src/agents/account.ts';
import { buildApp } from '../server/src/api/app.ts';

let server: Server, base = '', pack = '', admin = '', member = '';
const store = createMemoryStore();
const blobs = createMemoryBlobStore();
const svg = (title: string, w = 400, h = 200) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><title>${title}</title></svg>`;

before(async () => {
  pack = await mkdtemp(join(tmpdir(), 'lw-placements-'));
  await mkdir(join(pack, 'catalog', 'assets', 'acme'), { recursive: true });
  for (const name of ['spring', 'summer']) await writeFile(join(pack, 'catalog', 'assets', 'acme', `${name}.svg`), svg(name));
  await writeFile(join(pack, 'catalog', 'assets', 'acme', 'notes.txt'), 'plain words');
  await writeFile(join(pack, 'catalog', 'assets', 'index.json'), JSON.stringify({ version: 1, assets: [
    ...['spring', 'summer'].map((n) => ({ id: `acme/${n}`, name: n, type: 'vector', formats: [{ format: 'svg', url: `/catalog/assets/acme/${n}.svg` }] })),
    { id: 'acme/notes', name: 'Notes', type: 'data', formats: [{ format: 'txt', url: '/catalog/assets/acme/notes.txt' }] },
  ] }));
  const config = parseConfig(JSON.stringify({
    instance: { name: 'Acme', baseUrl: 'http://work.test', pack }, rateLimit: { enabled: false },
    dev: { enabled: true, users: [{ email: 'admin@test', groups: ['admin'] }, { email: 'member@test', groups: ['design'] }] },
  }));
  const app = buildApp({ config, store, blobs, secrets: { session: 'ps', link: 'pl' } });
  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const at = server.address();
  base = `http://127.0.0.1:${typeof at === 'object' && at ? at.port : 0}`;
  const login = async (email: string) => (await fetch(`${base}/api/auth/dev?email=${email}`, { redirect: 'manual' })).headers.getSetCookie().find((c) => c.startsWith('lw_session='))!.split(';')[0]!;
  [admin, member] = [await login('admin@test'), await login('member@test')];
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(pack, { recursive: true, force: true });
});

const send = async (method: string, path: string, body?: unknown, cookie = admin) => {
  const res = await fetch(base + path, { method, headers: { cookie, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};
const load = async (id: string, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}/p/${id}`, { headers });
  return { status: res.status, text: await res.text(), headers: res.headers };
};
// A checked picture is kept for five seconds; moving the clock past that is quicker than waiting.
const clock = Date.now;
let skew = 0;
Date.now = () => clock() + skew;
const settle = () => { skew += 6_000; };
const create = async (extra: Record<string, unknown> = {}) => (await send('POST', '/api/v1/placements', { name: 'Home hero', assetId: 'acme/spring', alt: 'A "spring" field', ...extra })).body;

test('one address follows its piece through a move, a withdrawal and a restore', async () => {
  const made = await create();
  assert.equal(made.url, `http://work.test/p/${made.id}`);
  assert.equal(made.embed, `<img src="${made.url}" alt="A &quot;spring&quot; field" width="400" height="200" style="max-width:100%;height:auto" loading="lazy">`);
  const first = await load(made.id);
  assert.match(first.text, /spring/);
  assert.equal(first.headers.get('content-type')?.split(';')[0], 'image/svg+xml');
  assert.equal(first.headers.get('cache-control'), 'private, max-age=60, no-transform');
  assert.equal(first.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.match(first.headers.get('content-security-policy')!, /sandbox/);
  assert.equal((await load(made.id, { 'if-none-match': first.headers.get('etag')! })).status, 304);

  const moved = await send('PATCH', `/api/v1/placements/${made.id}`, { assetId: 'acme/summer', revision: 1 });
  assert.equal(moved.status, 200);
  assert.match((await load(made.id, { 'if-none-match': first.headers.get('etag')! })).text, /summer/);
  assert.equal((await send('PATCH', `/api/v1/placements/${made.id}`, { name: 'Late', revision: 1 })).status, 409, 'a stale edit never overwrites');

  await send('PATCH', `/api/v1/placements/${made.id}`, { withdrawn: true, revision: 2 });
  const gone = await load(made.id);
  assert.equal(gone.status, 200);
  assert.match(gone.text, /width="400" height="200".*No longer available/);
  assert.doesNotMatch(gone.text, /summer/);
  assert.equal((await send('PATCH', `/api/v1/placements/${made.id}`, { withdrawn: false, revision: 3 })).body.state, 'live');
  assert.match((await load(made.id)).text, /summer/);
  assert.deepEqual((await store.listAudit()).map((r) => r.action).filter((a) => a.startsWith('placement.')).sort(),
    ['placement.create', 'placement.move', 'placement.restore', 'placement.withdraw']);
});

test('an ended placement shows its replacement, then the notice', async () => {
  const ended = await create({ endsAt: '2020-01-01T00:00:00.000Z', replacementAssetId: 'acme/summer' });
  assert.equal(ended.state, 'ended');
  assert.match((await load(ended.id)).text, /summer/);
  await send('PATCH', `/api/v1/placements/${ended.id}`, { replacementAssetId: null, revision: 1 });
  assert.match((await load(ended.id)).text, /No longer available/);
  const soon = await create({ endsAt: new Date(Date.now() + 20_000).toISOString() });
  assert.ok(Number(/max-age=(\d+)/.exec((await load(soon.id)).headers.get('cache-control')!)![1]) <= 20, 'never reused past the end');
});

test('a new approved version shows by itself, and a revoked piece stops', async () => {
  const put = async (bytes: string, submission?: Record<string, unknown>, format = 'svg') => {
    const stat = await blobs.put('inst/banner/svg', Buffer.from(bytes), 'image/svg+xml');
    await store.putInstanceAsset({ id: 'inst/banner', groups: ['admin'], blobs: { [format]: 'inst/banner/svg' }, createdAt: '2026-12-01T00:00:00.000Z',
      ...(submission ? { submission: { state: 'live', sharing: { mode: 'public' }, checksum: stat.checksum, ...submission } as never } : {}),
      entry: instanceAssetEntry('inst/banner', { name: 'Banner', type: 'vector' }, [{ format, size: stat.size, checksum: stat.checksum }]) });
    settle();
  };
  await put(svg('version one'));
  const made = await create({ assetId: 'inst/banner' });
  assert.match((await load(made.id)).text, /version one/);
  await put(svg('version two', 100, 80), {});
  assert.match((await load(made.id)).text, /version two/);
  const described = await (await fetch(`${base}/api/oembed?url=${encodeURIComponent(made.url)}`)).json() as any;
  assert.deepEqual([described.width, described.height], [100, 80], 'the size follows the piece too');
  for (const [why, submission, bytes] of [
    ['bytes changed since the review', { checksum: 'f'.repeat(64) }, svg('unreviewed')],
    ['approved for a password only', { sharing: { mode: 'password' } }, svg('narrow')],
    ['still in review', { state: 'pending' }, svg('pending')],
    ['no longer a picture', {}, '%PDF-1.7 words'],
  ] as const) {
    await put(bytes, submission);
    assert.match((await load(made.id)).text, /No longer available/, why);
    assert.equal((await fetch(`${base}/api/oembed?url=${encodeURIComponent(made.url)}`)).status, 404, why);
  }
  await put(svg('version three'), {});
  assert.match((await load(made.id)).text, /version three/);
  assert.equal((await send('PUT', '/api/v1/catalog/lifecycle/inst/banner', { revoke: true })).status, 200);
  settle();
  assert.match((await load(made.id)).text, /No longer available/);
});

test('an edit cannot bring an unchecked piece back, nor replace a piece with itself', async () => {
  const made = await create({ endsAt: '2020-01-01T00:00:00.000Z' });
  const index = join(pack, 'catalog', 'assets', 'acme', 'spring.svg');
  await writeFile(index, 'plain words');
  try { assert.equal((await send('PATCH', `/api/v1/placements/${made.id}`, { endsAt: null, revision: 1 })).body.error.code, 'NOT_A_PICTURE'); }
  finally { await writeFile(index, svg('spring')); }
  assert.equal((await send('PATCH', `/api/v1/placements/${made.id}`, { endsAt: null, revision: 1 })).body.state, 'live');
  assert.equal((await send('PATCH', `/api/v1/placements/${made.id}`, { replacementAssetId: 'acme/spring', revision: 2 })).status, 400);
});

test('a failed write of the totals loses no load', async () => {
  const made = await create();
  const write = store.addPlacementUse;
  await load(made.id, { referer: 'https://news.example/' });
  store.addPlacementUse = async () => { throw new Error('store is down'); };
  const loads = async () => (await send('GET', '/api/v1/placements')).body.placements.find((p: any) => p.id === made.id).loads;
  try { assert.equal(await loads(), 0); } finally { store.addPlacementUse = write; }
  assert.equal(await loads(), 1);
});

test('only a manager may place, and only a picture they can see', async () => {
  assert.equal((await send('GET', '/api/v1/placements', undefined, member)).status, 403);
  assert.equal((await send('POST', '/api/v1/placements', { name: 'x', assetId: 'acme/spring', alt: '' }, member)).status, 403);
  assert.equal((await send('POST', '/api/v1/placements', { name: 'x', assetId: 'acme/notes', alt: '' })).body.error.code, 'NOT_A_PICTURE');
  assert.equal((await send('POST', '/api/v1/placements', { name: 'x', assetId: 'acme/absent', alt: '' })).status, 403);
  assert.equal((await send('POST', '/api/v1/placements', { name: 'x', assetId: '../secret', alt: '' })).status, 400);
  assert.equal((await send('POST', '/api/v1/placements', { name: 'x', assetId: 'acme/spring' })).status, 400, 'alt text is a stated choice');
  assert.equal((await send('POST', '/api/v1/placements', { name: 'x', assetId: 'acme/spring', alt: '', id: 'mine' })).status, 400);
  assert.equal((await load('absent')).status, 404);
  assert.equal(classifyAccountRoute('PATCH', '/api/v1/placements/:id'), 'deliver');
  assert.equal(classifyAccountRoute('GET', '/api/v1/placements'), 'open');
});

test('loads are totals by site, and the console is not one', async () => {
  const made = await create();
  for (const referer of ['https://news.example/story?reader=1', 'https://news.example/', 'https://blog.example/a', 'http://work.test/admin/', '']) await load(made.id, referer ? { referer } : {});
  await load(`${made.id}?preview=1`);
  const row = (await send('GET', '/api/v1/placements')).body.placements.find((p: any) => p.id === made.id);
  assert.equal(row.loads, 4);
  assert.deepEqual(row.sites.map((s: any) => [s.host, s.loads]), [['news.example', 2], ['blog.example', 1]]);
  assert.doesNotMatch(JSON.stringify(row), /story|reader/);
});

test('oEmbed describes a live placement of this deployment only', async () => {
  const made = await create();
  const ask = async (url: string, more = '') => { const res = await fetch(`${base}/api/oembed?url=${encodeURIComponent(url)}${more}`); return { status: res.status, body: await res.json() as any, cors: res.headers.get('access-control-allow-origin') }; };
  const got = await ask(made.url, '&maxwidth=100');
  assert.equal(got.cors, '*');
  assert.deepEqual([got.body.version, got.body.type, got.body.url, got.body.width, got.body.height, got.body.title], ['1.0', 'photo', made.url, 100, 50, 'A "spring" field']);
  assert.match((await load(made.id)).headers.get('link')!, /application\/json\+oembed/);
  assert.equal((await ask(`http://other.test/p/${made.id}`)).status, 404);
  assert.equal((await ask('not a url')).status, 404);
  assert.equal((await ask(made.url, '&format=xml')).status, 501);
  await send('PATCH', `/api/v1/placements/${made.id}`, { withdrawn: true, revision: 1 });
  assert.equal((await ask(made.url)).status, 404);
});
