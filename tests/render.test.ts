/**
 * The render plane (fourth HostV1 shell) end-to-end over real HTTP: a temp pack
 * with real hook-less tools rendered by the real engine to SVG + PNG, policy
 * enforcement (locked inputs → 422 + baked value), the hooked-tool refusal + its
 * curated-pack override, signed-link serving, and the preview watermark.
 *
 * Kept in its own file (own server + pack) so it doesn't couple to app.test.ts.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener, type Server } from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { buildApp } from '../server/src/api/app.ts';
import type { ToolOverlay } from '../server/src/policy/overlay.ts';

interface Harness { server: Server; base: string; store: ReturnType<typeof createMemoryStore> }

let pack = '';
const harnesses: Harness[] = [];
const mockServers: Server[] = [];
function mockServer(handler: RequestListener): Server {
  const server = createServer(handler);
  mockServers.push(server);
  return server;
}
async function closeServer(server: Server): Promise<void> {
  // A closed listener can retain an active pooled socket while its port is
  // reused by the next harness. Destroy those sockets and await teardown.
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

/** A minimal, valid, hook-less card manifest - text `title` + color `bg`, svg+png. */
function cardManifest(id: string): object {
  return {
    id, name: id, version: '1.0.0', engineVersion: '^1.0.0', status: 'official',
    render: { width: 400, height: 200, formats: ['svg', 'png'] },
    inputs: [
      { id: 'title', label: 'Title', type: 'text', default: 'Hello' },
      { id: 'bg', label: 'Background', type: 'color', default: '#204080' },
    ],
  };
}
const CARD_TEMPLATE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" width="400" height="200">' +
  '<rect x="0" y="0" width="400" height="200" fill="{{bg}}"/>' +
  '<text x="20" y="110" font-size="28" fill="#ffffff">{{title}}</text></svg>';

async function writeCard(id: string): Promise<void> {
  const dir = join(pack, 'tools', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'tool.json'), JSON.stringify(cardManifest(id), null, 2));
  await writeFile(join(dir, 'template.html'), CARD_TEMPLATE);
}

async function makeServer(overrides: Record<string, unknown>, overlays: ToolOverlay[] = [], secretsExt: Record<string, string> = {}): Promise<Harness> {
  const config = parseConfig(JSON.stringify({
    instance: { name: 'Render Hub', baseUrl: 'http://localhost', pack },
    dev: {
      enabled: true,
      users: [
        { email: 'admin@test', name: 'Ada Admin', groups: ['admin'] },
        { email: 'marketer@test', name: 'Mia Marketer', groups: ['marketing'] },
      ],
    },
    ...overrides,
  }));
  const store = createMemoryStore({ overlays });
  const app = buildApp({ config, store, secrets: { session: 's3', link: 'l3', ...secretsExt } });
  const server = createServer((req, res) => void app(req, res));
  await new Promise<void>((r) => server.listen(0, () => r()));
  const addr = server.address();
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const h: Harness = { server, base, store };
  harnesses.push(h);
  return h;
}

async function login(base: string, email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('lw_session='));
  assert.ok(cookie, 'session cookie set');
  return cookie.split(';')[0] as string;
}

let main: Harness;
let hooksAllowed: Harness;

// Overlays on the MAIN server: `locked-card` locks `bg`; `wm-card` forces the mark.
const LOCK_OVERLAY: ToolOverlay = {
  toolId: 'locked-card', version: 1,
  name: 'Brand guardrails',
  inputAccess: { bg: [{ groups: ['*'], level: 'locked', value: '#123456', reason: 'One background per campaign' }] },
};
const WM_OVERLAY: ToolOverlay = {
  toolId: 'wm-card', version: 1,
  enforce: { watermark: 'always' },
};
// `fmt-card` may only export SVG server-side; 'pdf' is deliberately a format
// this deployment cannot produce, so the org_config intersection must drop it.
const FMT_OVERLAY: ToolOverlay = {
  toolId: 'fmt-card', version: 1,
  enforce: { formats: ['svg', 'pdf'] },
};
const HIDDEN_OVERLAY: ToolOverlay = {
  toolId: 'hidden-card', version: 1,
  visibility: { groups: ['marketing'] },
};

before(async () => {
  pack = await mkdtemp(join(tmpdir(), 'lw-render-'));
  await mkdir(join(pack, 'catalog', 'tools'), { recursive: true });
  await writeFile(join(pack, 'catalog', 'tools', 'index.json'), JSON.stringify({
    version: 3, tools: [{ id: 'test-card' }, { id: 'locked-card' }, { id: 'wm-card' }, { id: 'fmt-card' }, { id: 'hidden-card' }, { id: 'hooky' }, { id: 'needy' }, { id: 'htmly' }, { id: 'hooksvg' }],
  }));
  await writeCard('test-card');
  await writeCard('locked-card');
  await writeCard('wm-card');
  await writeCard('fmt-card');
  await writeCard('hidden-card');
  // A hooked tool - its presence of hooks.js is what the fast path refuses.
  const hookyDir = join(pack, 'tools', 'hooky');
  await mkdir(hookyDir, { recursive: true });
  await writeFile(join(hookyDir, 'tool.json'), JSON.stringify({
    id: 'hooky', name: 'Hooky', version: '1.0.0', engineVersion: '^1.0.0', status: 'official',
    render: { width: 400, height: 200, formats: ['svg', 'png'] },
    inputs: [{ id: 'title', label: 'Title', type: 'text', default: 'Hooked' }],
    hooks: { onInit: true },
  }, null, 2));
  await writeFile(join(hookyDir, 'template.html'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" width="400" height="200">' +
    '<rect width="400" height="200" fill="#0b7285"/>' +
    '<text x="20" y="110" font-size="28" fill="#fff">{{title}}</text></svg>');
  await writeFile(join(hookyDir, 'hooks.js'), 'function onInit(ctx) { return {}; }\n');
  // A hooked tool whose manifest `requires` names host.text - an API the
  // in-process work host never provides (it lives in the Chromium worker's shell).
  const needyDir = join(pack, 'tools', 'needy');
  await mkdir(needyDir, { recursive: true });
  await writeFile(join(needyDir, 'tool.json'), JSON.stringify({
    id: 'needy', name: 'Needy', version: '1.0.0', engineVersion: '^1.0.0', status: 'official',
    render: { width: 400, height: 200, formats: ['svg'] },
    inputs: [{ id: 'title', label: 'Title', type: 'text', default: 'Needs text' }],
    requires: ['text'],
    hooks: { onInit: true },
  }, null, 2));
  await writeFile(join(needyDir, 'template.html'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" width="400" height="200"><text x="20" y="110">{{title}}</text></svg>');
  await writeFile(join(needyDir, 'hooks.js'), 'async function onInit({ host }) { await host.text.preload([]); return {}; }\n');

  // A hook-less tool whose template lays out HTML: jsdom has no layout, so only
  // the Chromium worker can export it.
  const htmlyDir = join(pack, 'tools', 'htmly');
  await mkdir(htmlyDir, { recursive: true });
  await writeFile(join(htmlyDir, 'tool.json'), JSON.stringify(cardManifest('htmly'), null, 2));
  await writeFile(join(htmlyDir, 'template.html'), '<div class="card" style="background:{{bg}}"><h1>{{title}}</h1></div>');
  // A hooked tool whose hooks write the SVG (qr-code's shape): its template text
  // has no <svg>, yet it renders in process when the pack allows fast-path hooks.
  const hooksvgDir = join(pack, 'tools', 'hooksvg');
  await mkdir(hooksvgDir, { recursive: true });
  await writeFile(join(hooksvgDir, 'tool.json'), JSON.stringify({ ...cardManifest('hooksvg'), hooks: { onInit: true } }, null, 2));
  await writeFile(join(hooksvgDir, 'template.html'), '{{{svgContent}}}');
  await writeFile(join(hooksvgDir, 'hooks.js'),
    'function onInit(ctx) { return { svgContent: \'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><text>HOOK_SVG</text></svg>\' }; }\n');

  main = await makeServer({}, [LOCK_OVERLAY, WM_OVERLAY, FMT_OVERLAY, HIDDEN_OVERLAY]);
  hooksAllowed = await makeServer({ render: { allowHooksInFastPath: true } });
});

after(async () => { await Promise.all([...harnesses.map(h => h.server), ...mockServers].map(closeServer)); });

test('(a) SVG render: 200 with the title in the bytes, ETag, then 304 on If-None-Match', async () => {
  const cookie = await login(main.base, 'admin@test');
  const res = await fetch(`${main.base}/render/test-card.svg?title=HELLOWORLD`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/svg+xml');
  const etag = res.headers.get('etag');
  assert.ok(etag && etag.startsWith('"r-'), 'ETag present');
  assert.equal(res.headers.get('cache-control'), 'private, no-cache, no-transform');
  const svg = await res.text();
  assert.match(svg, /<svg/);
  assert.ok(svg.includes('HELLOWORLD'), 'title baked into the SVG');

  const again = await fetch(`${main.base}/render/test-card.svg?title=HELLOWORLD`, {
    headers: { cookie, 'if-none-match': etag as string },
  });
  assert.equal(again.status, 304);
});

test('(a2) render is gated: no session → 401; a member without export.server → 403', async () => {
  assert.equal((await fetch(`${main.base}/render/test-card.svg?title=x`)).status, 401);
  const marketer = await login(main.base, 'marketer@test');
  const denied = await fetch(`${main.base}/render/test-card.svg?title=x`, { headers: { cookie: marketer } });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as { error: { code: string } }).error.code, 'FORBIDDEN');
});

test('(b) PNG render returns PNG magic bytes', async () => {
  const cookie = await login(main.base, 'admin@test');
  const res = await fetch(`${main.base}/render/test-card.png?title=Pixels`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'PNG signature');
});

test('(c) locked input: supplying it → 422 INPUT_LOCKED; omitting it bakes the policy value', async () => {
  const cookie = await login(main.base, 'admin@test');
  // Supplying the locked `bg` is refused.
  const refused = await fetch(`${main.base}/render/locked-card.svg?title=Hi&bg=%23ff0000`, { headers: { cookie } });
  assert.equal(refused.status, 422);
  const body = await refused.json() as { error: { code: string; message: string; input?: string; by?: string; reason?: string } };
  assert.equal(body.error.code, 'INPUT_LOCKED');
  assert.match(body.error.message, /bg/);
  // The refusal explains itself: which input, which policy, and why - the same
  // attribution the shell prints under the control, so an agent driving the
  // render is not left guessing what changed.
  assert.equal(body.error.input, 'bg');
  assert.equal(body.error.by, 'Brand guardrails');
  assert.equal(body.error.reason, 'One background per campaign');
  // Probing a locked param is audited as render.denied.
  const audit = await main.store.listAudit();
  assert.ok(audit.some((e) => e.action === 'render.denied'), 'render.denied audited');

  // Omitting it renders, with the LOCKED value baked over the tool default.
  const ok = await fetch(`${main.base}/render/locked-card.svg?title=Hi`, { headers: { cookie } });
  assert.equal(ok.status, 200);
  const svg = await ok.text();
  assert.ok(svg.includes('#123456'), 'locked bg value baked into the SVG');
  assert.ok(!svg.includes('#204080'), 'the tool default was overridden by the lock');
});

test('(d) hooked tool: refused 501 by default; renders when the pack allows fast-path hooks', async () => {
  const cookie = await login(main.base, 'admin@test');
  const refused = await fetch(`${main.base}/render/hooky.svg?title=Nope`, { headers: { cookie } });
  assert.equal(refused.status, 501);
  assert.equal((await refused.json() as { error: { code: string } }).error.code, 'HOOKED_TOOL_NEEDS_CHROMIUM');

  const allowCookie = await login(hooksAllowed.base, 'admin@test');
  const rendered = await fetch(`${hooksAllowed.base}/render/hooky.svg?title=HOOKRUN`, { headers: { cookie: allowCookie } });
  assert.equal(rendered.status, 200);
  const svg = await rendered.text();
  assert.ok(svg.includes('HOOKRUN'), 'the hooked tool rendered (trivial onInit returning {})');
});

test('(d2) manifest requires: an API the in-process host lacks is a named 501, not a bare 500', async () => {
  // Without fast-path hooks the hooked-tool refusal still comes first.
  const cookie = await login(main.base, 'admin@test');
  const hooked = await fetch(`${main.base}/render/needy.svg`, { headers: { cookie } });
  assert.equal(hooked.status, 501);
  assert.equal((await hooked.json() as { error: { code: string } }).error.code, 'HOOKED_TOOL_NEEDS_CHROMIUM');

  const allowCookie = await login(hooksAllowed.base, 'admin@test');
  const refused = await fetch(`${hooksAllowed.base}/render/needy.svg`, { headers: { cookie: allowCookie } });
  assert.equal(refused.status, 501);
  const body = await refused.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'TOOL_REQUIRES_UNMET');
  assert.match(body.error.message, /requires host\.text/, 'the refusal names the missing API');
  assert.match(body.error.message, /render\.worker\.url/, 'and points at the fix');
});

test('(e) share link serves rendered bytes with a public cache header; revoked → 410', async () => {
  const cookie = await login(main.base, 'admin@test');
  const mint = await fetch(`${main.base}/api/v1/links`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'share', target: { toolId: 'test-card', params: { title: 'LINKED' }, format: 'svg' } }),
  });
  assert.equal(mint.status, 201);
  const { id, url } = await mint.json() as { id: string; url: string };
  const path = url.replace('http://localhost', main.base);

  const served = await fetch(path);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/svg+xml');
  assert.equal(served.headers.get('cache-control'), 'private, max-age=300, no-transform');
  assert.ok((await served.text()).includes('LINKED'), 'the link renders its baked params');

  const revoke = await fetch(`${main.base}/api/v1/links/${id}/revoke`, { method: 'POST', headers: { cookie } });
  assert.equal(revoke.status, 200);
  assert.equal((await fetch(path)).status, 410);
});

test('(e3) an open link renders the recipient\'s params as a new asset, within the tool\'s policy', async () => {
  const cookie = await login(main.base, 'admin@test');
  const mint = (body: object, as = cookie) => fetch(`${main.base}/api/v1/links`, {
    method: 'POST', headers: { cookie: as, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const pathOf = async (res: Response) => ((await res.json()) as { url: string }).url.replace('http://localhost', main.base);

  const made = await mint({ kind: 'embed', target: { toolId: 'test-card', params: { title: 'BAKED' }, format: 'svg', open: true } });
  assert.equal(made.status, 201);
  const madeBody = await made.clone().json() as { open?: boolean };
  assert.equal(madeBody.open, true, 'the mint says the link is open');
  const path = await pathOf(made);
  const baked = await fetch(path);
  assert.ok((await baked.text()).includes('BAKED'), 'with no params of its own it renders the baked ones');
  const changed = await fetch(`${path}&title=CHANGED`);
  assert.equal(changed.status, 200);
  const changedSvg = await changed.text();
  assert.ok(changedSvg.includes('CHANGED') && !changedSvg.includes('BAKED'), 'a recipient\'s param replaces the baked one');
  assert.notEqual(changed.headers.get('etag'), baked.headers.get('etag'), 'each param set is its own asset');
  const png = await fetch(`${path}&title=CHANGED&format=png`);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png', 'a recipient may pick another format');

  const { loadEngine } = await import('../server/src/render/contract.ts');
  const packed = await mint({ kind: 'embed', target: { toolId: 'test-card', params: { z: await (await loadEngine()).packQuery('title=PACKED') }, format: 'svg', open: true } });
  const packedPath = await pathOf(packed);
  assert.ok((await (await fetch(packedPath)).text()).includes('PACKED'), 'a packed link renders its packed state');
  const unpacked = await (await fetch(`${packedPath}&title=OVER`)).text();
  assert.ok(unpacked.includes('OVER') && !unpacked.includes('PACKED'), 'and a recipient\'s param still wins over it');

  const closed = await mint({ kind: 'share', target: { toolId: 'test-card', params: { title: 'FIXED' }, format: 'svg' } });
  const closedSvg = await (await fetch(`${await pathOf(closed)}&title=CHANGED`)).text();
  assert.ok(closedSvg.includes('FIXED') && !closedSvg.includes('CHANGED'), 'a link without the opt-in keeps its baked params');

  const locked = await mint({ kind: 'embed', target: { toolId: 'locked-card', params: { title: 'L' }, format: 'svg', open: true } });
  const lockedPath = await pathOf(locked);
  const refused = await fetch(`${lockedPath}&bg=ff0000`);
  assert.equal(refused.status, 422, 'a locked input stays locked on an open link');
  assert.equal((await refused.json() as { error: { code: string } }).error.code, 'INPUT_LOCKED');
  assert.ok((await (await fetch(`${lockedPath}&title=FREE`)).text()).includes('FREE'), 'its other inputs still change');

  const marketer = await login(main.base, 'marketer@test');
  assert.equal((await mint({ kind: 'share', target: { toolId: 'test-card', params: { title: 'x' } } }, marketer)).status, 201, 'a member may mint a link');
  const notOpen = await mint({ kind: 'share', target: { toolId: 'test-card', open: true } }, marketer);
  assert.equal(notOpen.status, 403, 'but opening one needs export.server for the tool');
  assert.match((await notOpen.json() as { error: { message: string } }).error.message, /export\.server/);
  assert.equal((await mint({ kind: 'guest-edit', target: { toolId: 'test-card', open: true } })).status, 400);
  assert.equal((await mint({ kind: 'share', target: { assetId: 'demo/logo', open: true } })).status, 400);
  assert.equal((await mint({ kind: 'share', target: { toolId: 'test-card', open: 'yes' } })).status, 400);
});

test('(e4) lw links create mints a link, and --open lets recipients change it', async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = await mkdtemp(join(tmpdir(), 'lw-links-cli-'));
  const lw = (...args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../cli/lw.ts', import.meta.url)), ...args, '--base', main.base],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: home, LW_TOKEN: '' } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (b) => { stdout += b; }); child.stderr.on('data', (b) => { stderr += b; });
    child.once('error', reject); child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  const saved = await lw('login', '--cookie', await login(main.base, 'admin@test'));
  assert.equal(saved.code, 0, saved.stderr);
  const made = await lw('links', 'create', 'test-card', 'title=FROMCLI', '--open', '--format', 'svg', '--json');
  assert.equal(made.code, 0, made.stderr);
  const link = JSON.parse(made.stdout) as { url: string; open?: boolean };
  assert.equal(link.open, true);
  const path = link.url.replace('http://localhost', main.base);
  assert.ok((await (await fetch(path)).text()).includes('FROMCLI'), 'the link renders the params it was minted with');
  assert.ok((await (await fetch(`${path}&title=RECIPIENT`)).text()).includes('RECIPIENT'), 'and the recipient\'s own');
  const fixed = JSON.parse((await lw('links', 'create', 'test-card', 'title=FIXEDCLI', '--json')).stdout) as { url: string; open?: boolean };
  assert.equal(fixed.open, undefined, 'without --open the link keeps its params');
  assert.equal((await lw('links', 'create', 'test-card', 'notapair')).code, 1, 'a param must be key=value');
});

test('(e2) download link serves an attachment', async () => {
  const cookie = await login(main.base, 'admin@test');
  const mint = await fetch(`${main.base}/api/v1/links`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'download', target: { toolId: 'test-card', params: { title: 'DL' }, format: 'png' } }),
  });
  const { url } = await mint.json() as { url: string };
  const res = await fetch(url.replace('http://localhost', main.base));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="test-card\.png"/);
});

test('(f) watermark: enforce.watermark "always" injects the PREVIEW pattern; a clean tool does not', async () => {
  const cookie = await login(main.base, 'admin@test');
  const marked = await (await fetch(`${main.base}/render/wm-card.svg?title=Draft`, { headers: { cookie } })).text();
  assert.ok(marked.includes('lw-preview-watermark'), 'watermark pattern injected');
  assert.ok(marked.includes('PREVIEW'), 'PREVIEW text present');

  const clean = await (await fetch(`${main.base}/render/test-card.svg?title=Final`, { headers: { cookie } })).text();
  assert.ok(!clean.includes('lw-preview-watermark'), 'unmarked tool carries no watermark');
});

// ── (f) Chromium worker dispatch (plans/07/11) ────────────────────────────────
// A hooked tool renders via an isolated worker when one is configured. We stand
// up a MOCK worker that verifies the HMAC and returns a canned SVG - proving the
// control plane signs correctly, dispatches hooked tools, and post-processes the
// worker's SVG (here: passes it through for .svg) exactly like an in-process one.
test('(f) hooked tool dispatches to a configured Chromium worker; HMAC-signed', async () => {
  const { createHmac } = await import('node:crypto');
  const SECRET = 'worker-shared-key';
  let sawSig = false;
  let sawToolId = '', sawQuery = '';
  let calls = 0;
  const worker = mockServer((req, res) => {
    void (async () => {
      if (req.url === '/healthz') { res.writeHead(200); res.end('{}'); return; }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const expect = createHmac('sha256', SECRET).update(raw).digest('base64url');
      sawSig = req.headers['x-lw-render-sig'] === expect;
      const job = JSON.parse(raw) as { toolId: string; query: string; overrides: Record<string, unknown>; brandRevision: string };
      sawToolId = job.toolId; sawQuery = job.query; calls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><text>WORKER_RENDER</text></svg>', brandRevision: job.brandRevision }));
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((r) => worker.listen(0, () => r()));
  const waddr = worker.address();
  const workerBase = `http://127.0.0.1:${typeof waddr === 'object' && waddr ? waddr.port : 0}`;

  const srv = await makeServer(
    { render: { allowHooksInFastPath: false, worker: { url: workerBase, timeoutMs: 5000 } } },
    [],
    { renderWorker: SECRET },
  );
  const cookie = await login(srv.base, 'admin@test');
  const res = await fetch(`${srv.base}/render/hooky.svg?title=VIAWORKER`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const svg = await res.text();
  assert.ok(svg.includes('WORKER_RENDER'), 'served the SVG the worker returned');
  assert.ok(sawSig, 'worker received a valid HMAC signature');
  assert.equal(sawToolId, 'hooky');
  const dimensionsResponse = await fetch(`${srv.base}/render/hooky.svg?title=CANVAS&w=900&h=300`, { headers: { cookie } });
  assert.equal(dimensionsResponse.status, 200);
  const dimensionsQuery = new URLSearchParams(sawQuery);
  assert.equal(dimensionsQuery.get('width'), '900', 'Chromium receives the requested canvas width');
  assert.equal(dimensionsQuery.get('height'), '300', 'Chromium receives the requested canvas height');
  const physicalResponse = await fetch(`${srv.base}/render/hooky.svg?title=PRINT&width=30&height=10&unit=cm&dpi=192`, { headers: { cookie } });
  assert.equal(physicalResponse.status, 200);
  const physicalQuery = new URLSearchParams(sawQuery);
  assert.equal(physicalQuery.get('width'), '30');
  assert.equal(physicalQuery.get('height'), '10');
  assert.equal(physicalQuery.get('unit'), 'cm', 'physical units survive worker dispatch');
  assert.equal(physicalQuery.get('dpi'), '192', 'raster resolution survives worker dispatch');
  const title = 'A large scene row '.repeat(1500);
  const packedResponse = await fetch(`${srv.base}/api/v1/render`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'hooky', format: 'svg', inputs: { title } }) });
  assert.equal(packedResponse.status, 200, await packedResponse.text());
  assert.ok(sawQuery.startsWith('z='));
  assert.ok(sawQuery.length < 8192);
  const { loadEngine } = await import('../server/src/render/contract.ts');
  const decoded = new URLSearchParams(await (await loadEngine()).expandQuery(sawQuery));
  assert.equal(decoded.get('title'), title, 'packed worker navigation preserves complete typed input');
  const { randomBytes } = await import('node:crypto');
  const priorCalls = calls;
  const refused = await fetch(`${srv.base}/api/v1/render`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'hooky', format: 'svg', inputs: { title: randomBytes(12000).toString('hex') } }) });
  assert.equal(refused.status, 413);
  assert.equal((await refused.json() as { error: { code: string } }).error.code, 'RENDER_INPUT_TOO_LARGE');
  assert.equal(calls, priorCalls, 'oversize navigation is refused before allocating a browser');
  await closeServer(worker);
});

test('(n) automation document verbs and durable async render share the engine contract', async () => {
  const cookie = await login(main.base, 'admin@test');
  const headers = { cookie, 'content-type': 'application/json' };
  const schema = await fetch(`${main.base}/api/v1/schema/test-card`, { headers });
  assert.equal(schema.status, 200);
  assert.equal(((await schema.json()) as any).schema.properties.title.type, 'string');

  const compiled = await fetch(`${main.base}/api/v1/compile`, { method: 'POST', headers, body: JSON.stringify({ toolId: 'test-card', inputs: { title: 'Typed' } }) });
  assert.equal(compiled.status, 200);
  assert.match(((await compiled.json()) as any).document.hydrated, /Typed/);

  const request = { toolId: 'test-card', format: 'svg', inputs: { title: 'Async' } };
  const first = await fetch(`${main.base}/api/v1/render?async=1`, { method: 'POST', headers: { ...headers, 'idempotency-key': 'render-once' }, body: JSON.stringify(request) });
  assert.equal(first.status, 202);
  const jobId = ((await first.json()) as any).jobId as string;
  const duplicate = await fetch(`${main.base}/api/v1/render?async=1`, { method: 'POST', headers: { ...headers, 'idempotency-key': 'render-once' }, body: JSON.stringify(request) });
  assert.equal(((await duplicate.json()) as any).jobId, jobId);
  let state = '';
  for (let i = 0; i < 50 && state !== 'done'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    state = ((await (await fetch(`${main.base}/api/v1/jobs/${jobId}`, { headers })).json()) as any).state;
  }
  assert.equal(state, 'done');
  const output = await fetch(`${main.base}/api/v1/jobs/${jobId}/result`, { headers });
  assert.equal(output.status, 200); assert.match(await output.text(), /Async/);
  const settled = await (await fetch(`${main.base}/api/v1/jobs/${jobId}`, { headers })).json() as any;
  const signed = new URL(settled.resultUrl);
  const callbackDownload = await fetch(`${main.base}${signed.pathname}${signed.search}`);
  assert.equal(callbackDownload.status, 200, 'signed result URL works without the caller session');
  assert.match(await callbackDownload.text(), /Async/);

  const conflict = await fetch(`${main.base}/api/v1/render?async=1`, { method: 'POST', headers: { ...headers, 'idempotency-key': 'render-once' }, body: JSON.stringify({ ...request, inputs: { title: 'Different' } }) });
  assert.equal(conflict.status, 409);
  assert.equal(((await conflict.json()) as any).error.code, 'IDEMPOTENCY_KEY_REUSED');
});

test('(n2) automation schema, compile and render cannot bypass governed tool visibility', async () => {
  const admin = await login(main.base, 'admin@test');
  const adminHeaders = { cookie: admin, 'content-type': 'application/json' };
  assert.equal((await fetch(`${main.base}/api/v1/schema/hidden-card`, { headers: adminHeaders })).status, 403);
  assert.equal((await fetch(`${main.base}/api/v1/compile`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ toolId: 'hidden-card', inputs: {} }) })).status, 403);
  assert.equal((await fetch(`${main.base}/api/v1/render`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ toolId: 'hidden-card', format: 'svg', inputs: {} }) })).status, 403);

  const marketer = await login(main.base, 'marketer@test');
  const marketerHeaders = { cookie: marketer, 'content-type': 'application/json' };
  assert.equal((await fetch(`${main.base}/api/v1/schema/hidden-card`, { headers: marketerHeaders })).status, 200);
  assert.equal((await fetch(`${main.base}/api/v1/compile`, { method: 'POST', headers: marketerHeaders, body: JSON.stringify({ toolId: 'hidden-card', inputs: {} }) })).status, 200);
});

test('(p) cms provider refs use governed provider credentials/exposure during compile', async () => {
  const dir = join(pack, 'tools', 'asset-card');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'tool.json'), JSON.stringify({
    id: 'asset-card', name: 'Asset card', version: '1.0.0', engineVersion: '^1.0.0', status: 'official',
    render: { width: 100, height: 100, formats: ['svg'] },
    inputs: [{ id: 'image', label: 'Image', type: 'asset', default: null }],
  }));
  await writeFile(join(dir, 'template.html'), '<svg xmlns="http://www.w3.org/2000/svg"><image href="{{image.url}}"/></svg>');
  const providerAsset = { remoteId: 'logo', name: 'Logo', nativeType: 'image', sections: ['approved'], tags: ['logo'], approved: true, formats: [{ format: 'png', remoteRef: 'original' }] };
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const srv = await makeServer({ catalogProviders: [{ id: 'dam', kind: 'mock', label: 'DAM', enabled: true, exposure: { groups: ['marketing'], requireApproved: true }, options: { assets: [providerAsset], blobBase64: { logo: png }, blobContentType: { logo: 'image/png' } } }] });
  const marketer = await login(srv.base, 'marketer@test');
  const allowed = await fetch(`${srv.base}/api/v1/compile`, { method: 'POST', headers: { cookie: marketer, 'content-type': 'application/json' }, body: JSON.stringify({ toolId: 'asset-card', inputs: { image: 'cms://dam/logo' } }) });
  assert.equal(allowed.status, 200);
  const compiled = await allowed.json() as any;
  assert.equal(compiled.document.values.image.id, 'cms://dam/logo');
  assert.match(compiled.document.values.image.url, /^data:image\/png;base64,/);

  const admin = await login(srv.base, 'admin@test');
  const hidden = await fetch(`${srv.base}/api/v1/compile`, { method: 'POST', headers: { cookie: admin, 'content-type': 'application/json' }, body: JSON.stringify({ toolId: 'asset-card', inputs: { image: 'cms://dam/logo' } }) });
  assert.equal(hidden.status, 200);
  assert.equal((await hidden.json() as any).document.values.image, null, 'direct refs cannot bypass provider group exposure');
});

test('(o) automation batch yields a ZIP with a per-row output manifest', async () => {
  const cookie = await login(main.base, 'admin@test');
  const headers = { cookie, 'content-type': 'application/json' };
  const started = await fetch(`${main.base}/api/v1/batch`, { method: 'POST', headers, body: JSON.stringify({ toolId: 'test-card', format: 'svg', rows: [{ title: 'A' }, { title: 'B' }], keepGoing: true }) });
  assert.equal(started.status, 202); const id = ((await started.json()) as any).jobId as string;
  let state = '';
  for (let i = 0; i < 50 && state !== 'done'; i++) { await new Promise((resolve) => setTimeout(resolve, 5)); state = ((await (await fetch(`${main.base}/api/v1/jobs/${id}`, { headers })).json()) as any).state; }
  assert.equal(state, 'done');
  const result = await fetch(`${main.base}/api/v1/jobs/${id}/result`, { headers });
  assert.equal(result.headers.get('content-type'), 'application/zip');
  assert.deepEqual([...new Uint8Array(await result.arrayBuffer()).slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
});

test('(f3) an HTML-layout tool renders through the worker and 501s with a named code without one', async () => {
  const cookie = await login(main.base, 'admin@test');
  const refused = await fetch(`${main.base}/render/htmly.svg?title=x`, { headers: { cookie } });
  assert.equal(refused.status, 501);
  assert.equal((await refused.json() as { error: { code: string } }).error.code, 'SVG_TEMPLATE_REQUIRED');

  const SECRET = 'worker-shared-key';
  let sawToolId = '', sawQuery = '';
  const worker = mockServer((req, res) => {
    void (async () => {
      if (req.url === '/healthz') { res.writeHead(200); res.end('{}'); return; }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const job = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { toolId: string; query: string; brandRevision: string };
      sawToolId = job.toolId; sawQuery = job.query;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><text>HTML_VIA_WORKER</text></svg>', brandRevision: job.brandRevision }));
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((r) => worker.listen(0, () => r()));
  const waddr = worker.address();
  const srv = await makeServer(
    { render: { allowHooksInFastPath: true, worker: { url: `http://127.0.0.1:${typeof waddr === 'object' && waddr ? waddr.port : 0}`, timeoutMs: 5000 } } },
    [],
    { renderWorker: SECRET },
  );
  const workerCookie = await login(srv.base, 'admin@test');
  const res = await fetch(`${srv.base}/api/v1/render`, { method: 'POST', headers: { cookie: workerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'htmly', format: 'svg', inputs: { title: 'Red Hat' } }) });
  assert.equal(res.status, 200, await res.clone().text());
  assert.ok((await res.text()).includes('HTML_VIA_WORKER'), 'served the SVG the worker returned');
  assert.equal(sawToolId, 'htmly', 'a hook-less HTML tool goes to the worker even when fast-path hooks are allowed');
  assert.equal(new URLSearchParams(sawQuery).get('title'), 'Red Hat');
  const svgCard = await fetch(`${srv.base}/render/test-card.svg?title=INPROCESS`, { headers: { cookie: workerCookie } });
  assert.ok((await svgCard.text()).includes('INPROCESS'), 'an SVG template still renders in process');
  sawToolId = '';
  const hookSvg = await fetch(`${srv.base}/render/hooksvg.svg`, { headers: { cookie: workerCookie } });
  assert.equal(hookSvg.status, 200, await hookSvg.clone().text());
  assert.ok((await hookSvg.text()).includes('HOOK_SVG'), 'a fast-path hooked tool that writes its own SVG renders in process');
  assert.equal(sawToolId, '', 'and never reaches the worker');
  await closeServer(worker);
});

test('(g) hooked tool still 501s when no worker is configured', async () => {
  // The main harness has no worker → the existing refusal is preserved.
  const cookie = await login(main.base, 'admin@test');
  const refused = await fetch(`${main.base}/render/hooky.svg?title=x`, { headers: { cookie } });
  assert.equal(refused.status, 501);
  assert.equal((await refused.json() as { error: { code: string } }).error.code, 'HOOKED_TOOL_NEEDS_CHROMIUM');
});

test('(i) raster delegates to the worker /rasterise when configured (single-rasteriser path)', async () => {
  const { createHmac } = await import('node:crypto');
  const SECRET = 'raster-shared-key';
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  let sawSig = false, sawSvg = false, sawFormat = '', sawPath = '';
  const worker = mockServer((req, res) => {
    void (async () => {
      if (req.url === '/healthz') { res.writeHead(200); res.end('{}'); return; }
      sawPath = (req.url ?? '').split('?')[0] ?? '';
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      sawSig = req.headers['x-lw-render-sig'] === createHmac('sha256', SECRET).update(raw).digest('base64url');
      const job = JSON.parse(raw) as { svg?: string; format?: string };
      sawSvg = typeof job.svg === 'string' && /<svg/i.test(job.svg);
      sawFormat = job.format ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bytesB64: PNG_B64, mime: 'image/png' }));
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((r) => worker.listen(0, () => r()));
  const waddr = worker.address();
  const workerBase = `http://127.0.0.1:${typeof waddr === 'object' && waddr ? waddr.port : 0}`;

  const srv = await makeServer(
    { render: { allowHooksInFastPath: false, worker: { url: workerBase, timeoutMs: 5000 } } },
    [],
    { renderWorker: SECRET },
  );
  const cookie = await login(srv.base, 'admin@test');
  // A hook-LESS tool: SVG comes from the in-process fast path, then the RASTER step
  // is delegated to the worker (proving raster goes to Chromium, not resvg).
  const res = await fetch(`${srv.base}/render/test-card.png?title=RASTER`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.toString('base64'), PNG_B64, 'served the worker raster bytes, not a resvg render');
  assert.equal(sawPath, '/rasterise', 'used the /rasterise endpoint');
  assert.ok(sawSig, 'raster job carried a valid HMAC signature');
  assert.ok(sawSvg, 'worker received the finished SVG to rasterise');
  assert.equal(sawFormat, 'png');
  await closeServer(worker);
});

// ── (h) C2PA signing (plans/17 §16) ───────────────────────────────────────────
// With an instance signer configured, a server-side export carries a signed,
// verifiable Content Credential. Mint an identity (as `lw c2pa init` does), write
// the cert to a temp file, wire the key via secrets, and verify the rendered PNG.
test('(h) exports carry a signed C2PA credential when a signer is configured', async () => {
  const engineSpec = '@lolly/engine';
  const eng = await import(engineSpec) as {
    generateCaRoot: (o: object) => Promise<{ certDer: Uint8Array; pkcs8Der: Uint8Array }>;
    issueLeafCert: (o: object) => Promise<Uint8Array>;
    derToPem: (d: Uint8Array, l: string) => string;
    verifyC2pa: (b: Uint8Array, f: string) => Promise<{ found: boolean; state: string }>;
  };
  const { webcrypto } = await import('node:crypto');
  const root = await eng.generateCaRoot({ commonName: 'Render Root', organization: 'Render', days: 3650 });
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as { publicKey: Parameters<typeof webcrypto.subtle.exportKey>[1]; privateKey: Parameters<typeof webcrypto.subtle.exportKey>[1] };
  const spkiDer = new Uint8Array(await webcrypto.subtle.exportKey('spki', pair.publicKey));
  const keyPem = eng.derToPem(new Uint8Array(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey)), 'PRIVATE KEY');
  const leaf = await eng.issueLeafCert({ caCertDer: root.certDer, caPrivateKey: root.pkcs8Der, spkiDer, email: 'lolly@render.invalid', organization: 'Render', days: 365 });
  const certFile = join(pack, 'c2pa-cert.pem');
  await writeFile(certFile, eng.derToPem(leaf, 'CERTIFICATE') + eng.derToPem(root.certDer, 'CERTIFICATE'));

  const srv = await makeServer(
    { render: { c2pa: { certFile, claimGenerator: 'Render Lolly' } } },
    [],
    { c2paSigningKey: keyPem },
  );
  const cookie = await login(srv.base, 'admin@test');
  const res = await fetch(`${srv.base}/render/test-card.png?title=Signed`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'still a PNG');
  const report = await eng.verifyC2pa(bytes, 'png');
  assert.equal(report.found, true, 'the export carries a C2PA manifest');
  assert.equal(report.state, 'valid', 'the signature verifies');

  // A tool rule decides its own files: never signed, or refused when a file cannot be.
  const overlay = (c2pa: 'off' | 'org-identity'): ToolOverlay => ({ toolId: 'test-card', version: 1, enforce: { c2pa } });
  const off = await makeServer({ render: { c2pa: { certFile } } }, [overlay('off')], { c2paSigningKey: keyPem });
  const plain = await fetch(`${off.base}/render/test-card.png?title=Signed`, { headers: { cookie: await login(off.base, 'admin@test') } });
  assert.equal(plain.status, 200);
  assert.equal((await eng.verifyC2pa(new Uint8Array(await plain.arrayBuffer()), 'png')).found, false, 'the rule keeps the credential off');

  const required = await makeServer({ render: { c2pa: { certFile } } }, [overlay('org-identity')], { c2paSigningKey: keyPem });
  const signed = await fetch(`${required.base}/render/test-card.png?title=Signed`, { headers: { cookie: await login(required.base, 'admin@test') } });
  assert.equal(signed.status, 200);
  assert.equal((await eng.verifyC2pa(new Uint8Array(await signed.arrayBuffer()), 'png')).state, 'valid');

  const unable = await makeServer({}, [overlay('org-identity')]);
  const refused = await fetch(`${unable.base}/render/test-card.png?title=Signed`, { headers: { cookie: await login(unable.base, 'admin@test') } });
  assert.equal(refused.status, 503);
  assert.equal((await refused.json() as { error: { code: string } }).error.code, 'CREDENTIAL_REQUIRED');
});

// ── capability honesty (plans/23 §3.A) ──────────────────────────────────────────

test('(j) enforce.formats: a policy-excluded format is 403 FORMAT_NOT_ALLOWED; an absent format stays 400; the allowed one renders', async () => {
  const cookie = await login(main.base, 'admin@test');

  const svg = await fetch(`${main.base}/render/fmt-card.svg?title=Allowed`, { headers: { cookie } });
  assert.equal(svg.status, 200, 'the overlay-allowed format renders');

  // png IS a deployment capability, but this tool's overlay excludes it → policy 403.
  const png = await fetch(`${main.base}/render/fmt-card.png?title=Blocked`, { headers: { cookie } });
  assert.equal(png.status, 403);
  assert.equal((await png.json() as { error: { code: string } }).error.code, 'FORMAT_NOT_ALLOWED');

  // pdf is in the overlay's list but NOT a deployment capability - the capability
  // 400 comes first, so policy can never appear to promise what the deploy lacks.
  const pdf = await fetch(`${main.base}/render/fmt-card.pdf?title=Absent`, { headers: { cookie } });
  assert.equal(pdf.status, 400);
  assert.equal((await pdf.json() as { error: { code: string } }).error.code, 'UNSUPPORTED_FORMAT');
});

test('(k) org_config advertises render capability truthfully, intersects per-tool formats, and the version moves with the worker', async () => {
  const cookie = await login(main.base, 'admin@test');
  const oc = await (await fetch(`${main.base}/api/v1/org-config`, { headers: { cookie } })).json() as {
    render: { formats: string[]; hookedTools: boolean };
    tools: Record<string, { formats?: string[] }>;
    policyVersion: string;
  };
  assert.deepEqual(oc.render, { formats: ['svg', 'png'], hookedTools: false }, 'no worker ⇒ light capability, told upfront');
  assert.deepEqual(oc.tools['fmt-card']?.formats, ['svg'],
    "the per-tool list is overlay ∩ deployment — 'pdf' must not be offered by a deploy that would 400 it");
  assert.equal(oc.tools['test-card']?.formats, undefined, 'no overlay restriction ⇒ no per-tool list');

  // The 304 regression: two identical servers differing ONLY in worker config
  // must publish different policyVersions, or a flipped worker leaves every
  // connected shell on a stale 304 (plans/23 §3.A).
  const light = await makeServer({}, []);
  const workered = await makeServer({ render: { worker: { url: 'http://127.0.0.1:9' } } }, [], { renderWorker: 'wsec' });
  const lightCookie = await login(light.base, 'admin@test');
  const workeredCookie = await login(workered.base, 'admin@test');
  const lightOc = await (await fetch(`${light.base}/api/v1/org-config`, { headers: { cookie: lightCookie } })).json() as { render: { formats: string[]; hookedTools: boolean }; policyVersion: string };
  const workeredOc = await (await fetch(`${workered.base}/api/v1/org-config`, { headers: { cookie: workeredCookie } })).json() as { render: { formats: string[]; hookedTools: boolean }; policyVersion: string };
  assert.equal(lightOc.render.hookedTools, false);
  assert.equal(workeredOc.render.hookedTools, true, 'a configured worker is advertised');
  assert.deepEqual(workeredOc.render.formats, ['svg', 'png', 'jpg', 'pdf', 'mp4', 'webm'],
    'a worker widens the advertised tier (plans/22 §6.3) with no extra wiring');
  assert.notEqual(lightOc.policyVersion, workeredOc.policyVersion, 'the capability block is a policyVersion term');
});

test('(l) a saturated worker propagates: 503 RENDER_BUSY reaches the client with Retry-After intact', async () => {
  // The worker's capacity answer (plans/23 §3.C) must survive BOTH wraps - 
  // WorkerError → RenderError → HTTP - code and back-off included, so a client
  // can distinguish "come back in 2s" from a worker fault.
  const busy = mockServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '2' });
    res.end(JSON.stringify({ error: 'RENDER_BUSY' }));
  });
  await new Promise<void>((r) => busy.listen(0, () => r()));
  const baddr = busy.address();
  const busyBase = `http://127.0.0.1:${typeof baddr === 'object' && baddr ? baddr.port : 0}`;

  const srv = await makeServer(
    { render: { allowHooksInFastPath: false, worker: { url: busyBase, timeoutMs: 5000 } } },
    [],
    { renderWorker: 'busy-key' },
  );
  const cookie = await login(srv.base, 'admin@test');
  const res = await fetch(`${srv.base}/render/hooky.svg?title=x`, { headers: { cookie } });
  assert.equal(res.status, 503);
  assert.equal((await res.json() as { error: { code: string } }).error.code, 'RENDER_BUSY');
  assert.equal(res.headers.get('retry-after'), '2', 'the back-off reaches the client');
  await closeServer(busy);
});

test('(l2) a PNG still renders when the worker refuses connections between its two calls, as a lone busy worker out of its Service does', async () => {
  // The worker serves /render, then stops listening for a while: what a single
  // worker looks like while Kubernetes holds it out of its Service. The plane's
  // /rasterise call is refused until it listens again, and the render completes.
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const OUTAGE_MS = 700;
  let renderedAt = 0, rasterisedAt = 0;
  let port = 0;
  let reopen: ReturnType<typeof setTimeout> | undefined;
  const worker = mockServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '').split('?')[0];
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const job = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { brandRevision?: string };
      if (path === '/render') {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><text>TWO_CALLS</text></svg>', brandRevision: job.brandRevision }));
        renderedAt = Date.now();
        worker.close(() => { reopen = setTimeout(() => worker.listen(port, '127.0.0.1'), OUTAGE_MS); });
        return;
      }
      rasterisedAt = Date.now();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bytesB64: PNG_B64, mime: 'image/png' }));
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((r) => worker.listen(0, '127.0.0.1', () => r()));
  port = (worker.address() as { port: number }).port;

  const srv = await makeServer(
    { render: { allowHooksInFastPath: false, worker: { url: `http://127.0.0.1:${port}`, timeoutMs: 5000, connectRetryMs: 10_000 } } },
    [],
    { renderWorker: 'two-call-key' },
  );
  try {
    const cookie = await login(srv.base, 'admin@test');
    const res = await fetch(`${srv.base}/api/v1/render`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ toolId: 'hooky', format: 'png', inputs: { title: 'TWO_CALLS' } }) });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(rasterisedAt - renderedAt >= OUTAGE_MS - 50, `the raster call waited out the refusal (${rasterisedAt - renderedAt} ms)`);
  } finally {
    clearTimeout(reopen);
    await closeServer(worker);
  }
});

test('(l3) a worker that never accepts a connection answers 503 RENDER_BUSY with Retry-After, not 502', async () => {
  const gone = mockServer(() => {});
  await new Promise<void>((r) => gone.listen(0, '127.0.0.1', () => r()));
  const port = (gone.address() as { port: number }).port;
  await closeServer(gone);
  const srv = await makeServer(
    { render: { allowHooksInFastPath: false, worker: { url: `http://127.0.0.1:${port}`, timeoutMs: 5000, connectRetryMs: 400 } } },
    [],
    { renderWorker: 'gone-key' },
  );
  const cookie = await login(srv.base, 'admin@test');
  for (const res of [
    await fetch(`${srv.base}/api/v1/render`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ toolId: 'hooky', format: 'png', inputs: {} }) }),
    await fetch(`${srv.base}/render/hooky.svg?title=x`, { headers: { cookie } }),
  ]) {
    assert.equal(res.status, 503);
    assert.equal((await res.json() as { error: { code: string } }).error.code, 'RENDER_BUSY');
    assert.equal(res.headers.get('retry-after'), '5');
  }
  // A connect budget longer than the render deadline still answers RENDER_BUSY,
  // not RENDER_TIMEOUT: the retrying stops before the deadline.
  const short = await makeServer(
    { render: { allowHooksInFastPath: false, worker: { url: `http://127.0.0.1:${port}`, timeoutMs: 1500, connectRetryMs: 30_000 } } },
    [],
    { renderWorker: 'gone-key' },
  );
  const shortCookie = await login(short.base, 'admin@test');
  const started = Date.now();
  const res = await fetch(`${short.base}/api/v1/render`, { method: 'POST', headers: { cookie: shortCookie, 'content-type': 'application/json' }, body: JSON.stringify({ toolId: 'hooky', format: 'svg', inputs: {} }) });
  assert.equal(res.status, 503);
  assert.equal((await res.json() as { error: { code: string } }).error.code, 'RENDER_BUSY');
  assert.ok(Date.now() - started < 1500, 'answered before the render deadline');
});

test('(m) a worker widens the format tier: jpg + pdf render via /rasterise, jpeg aliases jpg, and a workerless deploy still 400s', async () => {
  const { createHmac } = await import('node:crypto');
  const SECRET = 'widen-key';
  const JPG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00]).toString('base64');
  const PDF_B64 = Buffer.from('%PDF-1.4 stub').toString('base64');
  const served: string[] = [];
  const worker = mockServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      assert.equal(req.headers['x-lw-render-sig'], createHmac('sha256', SECRET).update(raw).digest('base64url'));
      const job = JSON.parse(raw) as { format?: string };
      served.push(job.format ?? '');
      const pdf = job.format === 'pdf';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(pdf ? { bytesB64: PDF_B64, mime: 'application/pdf' } : { bytesB64: JPG_B64, mime: 'image/jpeg' }));
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((r) => worker.listen(0, () => r()));
  const waddr = worker.address();
  const workerBase = `http://127.0.0.1:${typeof waddr === 'object' && waddr ? waddr.port : 0}`;

  const srv = await makeServer(
    { render: { allowHooksInFastPath: false, worker: { url: workerBase, timeoutMs: 5000 } } },
    [],
    { renderWorker: SECRET },
  );
  const cookie = await login(srv.base, 'admin@test');

  const jpg = await fetch(`${srv.base}/render/test-card.jpg?title=W`, { headers: { cookie } });
  assert.equal(jpg.status, 200);
  assert.equal(jpg.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual([...new Uint8Array(await jpg.arrayBuffer()).slice(0, 3)], [0xff, 0xd8, 0xff], 'JPEG magic from the worker');

  // 'jpeg' is the same format - normalised before the gate AND the cache key,
  // so this is a cache hit of the .jpg render, not a second worker call.
  const jpeg = await fetch(`${srv.base}/render/test-card.jpeg?title=W`, { headers: { cookie } });
  assert.equal(jpeg.status, 200);
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');

  const pdf = await fetch(`${srv.base}/render/test-card.pdf?title=W`, { headers: { cookie } });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(Buffer.from(await pdf.arrayBuffer()).toString('latin1'), /^%PDF-/, 'PDF bytes from the worker');

  assert.deepEqual(served, ['jpg', 'pdf'], 'one raster per format — the jpeg alias reused the jpg cache entry');

  // The same request against the workerless main harness stays an honest 400 - 
  // the widened tier exists only where a worker does (and org_config says so).
  const refused = await fetch(`${main.base}/render/test-card.jpg?title=W`, { headers: { cookie: await login(main.base, 'admin@test') } });
  assert.equal(refused.status, 400);
  assert.equal((await refused.json() as { error: { code: string } }).error.code, 'UNSUPPORTED_FORMAT');
  await closeServer(worker);
});

function assertInert(response: Response): void {
  assert.match(response.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
}

test('render delivery is inert on direct, revalidated, linked and API responses', async () => {
  const fresh = await makeServer({ rateLimit: { enabled: false } });
  const cookie = await login(fresh.base, 'admin@test');
  const direct = await fetch(`${fresh.base}/render/test-card.svg`, { headers: { cookie } });
  assert.equal(direct.status, 200); assertInert(direct);
  const cached = await fetch(`${fresh.base}/render/test-card.svg`, { headers: { cookie, 'if-none-match': direct.headers.get('etag')! } });
  assert.equal(cached.status, 304); assertInert(cached);
  const api = await fetch(`${fresh.base}/api/v1/render`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'test-card', format: 'svg' }),
  });
  assert.equal(api.status, 200); assertInert(api);
  const link = await fetch(`${fresh.base}/api/v1/links`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'share', target: { toolId: 'test-card', format: 'svg' } }),
  });
  assert.equal(link.status, 201);
  const value = await link.json() as { url: string };
  const linked = await fetch(`${fresh.base}${new URL(value.url).pathname}${new URL(value.url).search}`);
  assert.equal(linked.status, 200); assertInert(linked);
});


test('direct rendering respects anonymous modes, visibility and use permissions', async () => {
  const perTool = await makeServer({ policy: { defaultAccessMode: 'per-tool' }, rateLimit: { enabled: false } });
  assert.equal((await fetch(`${perTool.base}/render/test-card.svg`)).status, 401);
  const open = await makeServer({ policy: { defaultAccessMode: 'open' }, rateLimit: { enabled: false } }, [HIDDEN_OVERLAY]);
  assert.equal((await fetch(`${open.base}/render/test-card.svg`)).status, 200);
  assert.equal((await fetch(`${open.base}/render/hidden-card.svg`)).status, 403);
  const apiHidden = await fetch(`${open.base}/api/v1/render`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ toolId: 'hidden-card', format: 'svg' }) });
  assert.equal(apiHidden.status, 403);
  const admin = await login(open.base, 'admin@test');
  assert.equal((await fetch(`${open.base}/render/hidden-card.svg`, { headers: { cookie: admin } })).status, 403);
  await open.store.putGrant({ principal: 'group:admin', action: 'tool.use', resource: 'tool:test-card', effect: 'deny' });
  assert.equal((await fetch(`${open.base}/render/test-card.svg`, { headers: { cookie: admin } })).status, 403);
  const link = await fetch(`${open.base}/api/v1/links`, {
    method: 'POST', headers: { cookie: admin, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'share', target: { toolId: 'test-card' } }),
  });
  assert.equal(link.status, 403);
});

test('guest HTTP sessions follow link revocation and target tool scope', async () => {
  const fresh = await makeServer({ policy: { guestLinks: { enabled: true } }, rateLimit: { enabled: false } });
  const inviter = await login(fresh.base, 'admin@test');
  const minted = await fetch(`${fresh.base}/api/v1/links`, {
    method: 'POST', headers: { cookie: inviter, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'guest-edit', target: { toolId: 'test-card' } }),
  });
  assert.equal(minted.status, 201);
  const link = await minted.json() as { id: string; url: string };
  const admitted = await fetch(`${fresh.base}${new URL(link.url).pathname}${new URL(link.url).search}`);
  assert.equal(admitted.status, 200);
  const cookie = admitted.headers.getSetCookie().find(c => c.startsWith('lw_guest='))!.split(';')[0]!;
  assert.equal((await fetch(`${fresh.base}/api/auth/session`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${fresh.base}/tools/test-card/tool.json`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${fresh.base}/tools/fmt-card/tool.json`, { headers: { cookie } })).status, 404);
  assert.equal((await fetch(`${fresh.base}/render/fmt-card.svg`, { headers: { cookie } })).status, 403);
  await fresh.store.revokeLink(link.id, new Date().toISOString());
  for (const path of ['/api/auth/session', '/tools/test-card/tool.json', '/render/test-card.svg', '/api/v1/catalog/assets']) {
    assert.equal((await fetch(`${fresh.base}${path}`, { headers: { cookie } })).status, 401);
  }
});
