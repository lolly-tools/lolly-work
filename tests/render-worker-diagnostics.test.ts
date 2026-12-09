// SPDX-License-Identifier: MPL-2.0
/**
 * Issue #456 regression suite:
 * - Sanitized diagnostic URL & text scrubbing (no query strings, tokens, or cross-origin paths)
 * - Fast-fail and distinct failure classification in workers/render:
 *   CATALOG_SIGNATURE_FAILED, PAGE_NOT_READY, EXPORT_NOT_STARTED, EXPORT_FAILED
 * - Control-plane RENDER_WORKER_FAILED (502) compatibility preserving classified diagnostics
 * - LW_RENDER_BIND validation, TLS vs evaluation HTTP defaults, and healthcheck target resolution
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderViaWorker, signBody, WorkerError } from '../server/src/render/worker-client.ts';
import { scrubDiagnosticText, scrubDiagnosticUrl } from '../workers/render/src/diagnostics.ts';
import { healthcheckOptions } from '../workers/render/src/healthcheck.ts';
import { resolveHealthcheckTarget, resolveWorkerBind, workerTransport } from '../workers/render/src/transport.ts';

const SECRET = 'worker-diag-456-secret';
const SHELL_ORIGIN = 'https://web.diag.test';

let workerBase = '';
let server: Server;
let setBrowserGetter: (fn: (() => Promise<any>) | null) => void;
let setExportTimeouts: (opts: { navMs?: number; exportMs?: number } | null) => void;

before(async () => {
  process.env.LW_RENDER_WORKER_SECRET = SECRET;
  process.env.LOLLY_WEB_BASE = SHELL_ORIGIN;
  process.env.LW_RENDER_MAX_CONCURRENT = '2';
  process.env.PORT = '0';
  const mod = await import('../workers/render/src/server.ts');
  server = mod.server;
  setBrowserGetter = mod.__setBrowserGetterForTests;
  setExportTimeouts = mod.__setExportTimeoutsForTests;

  await new Promise<void>((resolve) => {
    if (server.listening) return resolve();
    server.once('listening', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  workerBase = `http://127.0.0.1:${addr.port}`;
});

after(() => {
  setExportTimeouts(null);
  setBrowserGetter(null);
  server.close();
});

function sign(body: string): Record<string, string> {
  return { 'content-type': 'application/json', 'x-lw-render-sig': signBody(body, SECRET) };
}

function renderBody(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    toolId: 'hooked-chart',
    query: 'headline=TOP_SECRET_QUERY_VALUE&z=PACKED_SECRET_PAYLOAD',
    overrides: {},
    format: 'svg',
    readToken: 'tok_SECRET_READ_CREDENTIAL',
    ts: Date.now(),
    ...extra,
  });
}

test('scrubDiagnosticUrl and scrubDiagnosticText strip query strings, fragments, userinfo, tokens, and cross-origin paths', () => {
  assert.deepEqual(
    scrubDiagnosticUrl('https://user:secretpw@web.diag.test/catalog/tools/index.sig.json?paged=1&token=xyz#frag', SHELL_ORIGIN),
    { path: '/catalog/tools/index.sig.json', sameOrigin: true },
  );
  assert.deepEqual(
    scrubDiagnosticUrl('https://cdn.external.example/tenant-private/brand/logo.svg?X-Amz-Signature=deadbeef', SHELL_ORIGIN),
    { path: 'https://cdn.external.example/...', sameOrigin: false },
  );
  assert.equal(scrubDiagnosticUrl('data:image/svg+xml,<svg/>', SHELL_ORIGIN), null);

  const scrubbed = scrubDiagnosticText(
    'Failed loading https://user:pw@web.diag.test/t/hooked-chart?headline=TOP_SECRET&export=1#hash and https://cdn.external.example/secret/path?sig=abc123 with x-lw-render-read: tok_LIVE_SECRET and relative /api/v1/projects/p1/files/f1?download=1',
    SHELL_ORIGIN,
  );
  assert.ok(!scrubbed.includes('TOP_SECRET'), scrubbed);
  assert.ok(!scrubbed.includes('secretpw') && !scrubbed.includes('user:pw'), scrubbed);
  assert.ok(!scrubbed.includes('secret/path') && !scrubbed.includes('abc123'), scrubbed);
  assert.ok(!scrubbed.includes('tok_LIVE_SECRET'), scrubbed);
  assert.ok(!scrubbed.includes('download=1'), scrubbed);
  assert.match(scrubbed, /\/t\/hooked-chart/);
  assert.match(scrubbed, /https:\/\/cdn\.external\.example/);
  assert.match(scrubbed, /\/api\/v1\/projects\/p1\/files\/f1/);

  const longBanner = 'Error banner: ' + 'x'.repeat(300);
  const capped = scrubDiagnosticText(longBanner, SHELL_ORIGIN, 200);
  assert.equal(capped.length, 200);
  assert.ok(capped.endsWith('...'));
});

test('CATALOG_SIGNATURE_FAILED fast-fails on 503 index.sig.json with scrubbed HTTP and shell diagnostics, never leaking query or canvas text', async t => {
  // Keep a 20s export timeout to prove fast-fail completes in milliseconds rather than waiting out the download timeout.
  setExportTimeouts({ navMs: 5_000, exportMs: 20_000 });
  t.after(() => {
    setExportTimeouts(null);
    setBrowserGetter(null);
  });

  setBrowserGetter(async () => ({
    newContext: async () => {
      let routeHandler: ((route: any) => Promise<void>) | undefined;
      return {
        addInitScript: async () => {},
        close: async () => {},
        route: async (_pattern: string, handler: (route: any) => Promise<void>) => {
          routeHandler = handler;
        },
        newPage: async () => ({
          on: () => {},
          off: () => {},
          exposeFunction: async () => {},
          goto: async () => {
            await routeHandler?.({
              request: () => ({
                url: () => `${SHELL_ORIGIN}/catalog/tools/index.sig.json?paged=1&secret=MUST_NOT_APPEAR`,
                method: () => 'GET',
                headers: () => ({ accept: 'application/json' }),
              }),
              fetch: async () => ({
                status: () => 503,
                headers: () => ({ 'content-type': 'application/json' }),
                body: async () => Buffer.from('{"error":{"code":"PUBLICATION_REJECTED"}}'),
                dispose: async () => {},
              }),
              fulfill: async () => {},
              abort: async () => {},
              continue: async () => {},
            });
          },
          // Simulate the exact Issue #456 shell state: signature badge refused while tool stage holds sensitive user copy.
          evaluate: async () => ({
            catalogTrust: 'refused',
            catalogRefused: 'Catalog signature request failed (HTTP 503)',
            webgpuUnsupported: false,
            orgGate: null,
            viewError: null,
            notFound: null,
            toolMounted: true,
            stageLeakTrap: 'CONFIDENTIAL_USER_CANVAS_TEXT_991',
          }),
          waitForEvent: (_event: string, opts?: { timeout?: number }) =>
            new Promise((_resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('Timeout 20000ms exceeded while waiting for event "download"')), opts?.timeout ?? 20_000);
              timer.unref();
            }),
        }),
      };
    },
  }));

  const started = performance.now();
  const body = renderBody();
  const res = await fetch(`${workerBase}/render`, { method: 'POST', headers: sign(body), body });
  const elapsedMs = performance.now() - started;

  assert.equal(res.status, 502);
  assert.ok(elapsedMs < 2_000, `expected fast-fail in well under 2s, took ${Math.round(elapsedMs)}ms`);
  const json = await res.json() as { error: { code: string; failureClass?: string; message: string } };
  assert.equal(json.error.code, 'RENDER_FAILED');
  assert.equal(json.error.failureClass, 'CATALOG_SIGNATURE_FAILED');
  assert.match(json.error.message, /\[CATALOG_SIGNATURE_FAILED\]/);
  assert.match(json.error.message, /lastHttpError: GET \/catalog\/tools\/index\.sig\.json -> 503/);
  assert.match(json.error.message, /shellError: "Catalog signature request failed \(HTTP 503\)"/);
  assert.ok(!json.error.message.includes('MUST_NOT_APPEAR'));
  assert.ok(!json.error.message.includes('paged=1'));
  assert.ok(!json.error.message.includes('TOP_SECRET_QUERY_VALUE'));
  assert.ok(!json.error.message.includes('tok_SECRET_READ_CREDENTIAL'));
  assert.ok(!json.error.message.includes('CONFIDENTIAL_USER_CANVAS_TEXT_991'));

  // Control-plane worker-client preserves 502 WorkerError and surfaces the classified worker diagnostic.
  await assert.rejects(
    renderViaWorker(
      { url: workerBase, secret: SECRET, timeoutMs: 5_000 },
      { toolId: 'hooked-chart', query: 'headline=TOP_SECRET_QUERY_VALUE', overrides: {}, format: 'svg', profile: {} },
    ),
    (err: unknown) => err instanceof WorkerError
      && err.status === 502
      && err.code === undefined
      && /\[CATALOG_SIGNATURE_FAILED\]/.test(err.message)
      && /GET \/catalog\/tools\/index\.sig\.json -> 503/.test(err.message),
  );
});

test('unsigned evaluation 404 on index.sig.json does not false-positive when catalogTrust is unsigned-dev', async t => {
  t.after(() => setBrowserGetter(null));
  const okSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';

  setBrowserGetter(async () => ({
    newContext: async () => {
      let routeHandler: ((route: any) => Promise<void>) | undefined;
      return {
        addInitScript: async () => {},
        close: async () => {},
        route: async (_pattern: string, handler: (route: any) => Promise<void>) => { routeHandler = handler; },
        newPage: async () => ({
          goto: async () => {
            await routeHandler?.({
              request: () => ({ url: () => `${SHELL_ORIGIN}/catalog/tools/index.sig.json?paged=1`, method: () => 'GET', headers: () => ({}) }),
              fetch: async () => ({ status: () => 404, headers: () => ({}), body: async () => Buffer.from('not found'), dispose: async () => {} }),
              fulfill: async () => {},
              abort: async () => {},
              continue: async () => {},
            });
          },
          evaluate: async () => ({
            catalogTrust: 'unsigned-dev',
            catalogRefused: null,
            webgpuUnsupported: false,
            orgGate: null,
            viewError: null,
            notFound: null,
            toolMounted: true,
          }),
          waitForEvent: async () => {
            await new Promise(r => setTimeout(r, 80));
            return {
              createReadStream: async () => (async function* () { yield Buffer.from(okSvg); })(),
              delete: async () => {},
            };
          },
        }),
      };
    },
  }));

  const body = renderBody();
  const res = await fetch(`${workerBase}/render`, { method: 'POST', headers: sign(body), body });
  assert.equal(res.status, 200);
  const json = await res.json() as { svg: string };
  assert.equal(json.svg, okSvg);
});

test('PAGE_NOT_READY, EXPORT_NOT_STARTED, and EXPORT_FAILED are classified distinctly with fast-fail on terminal shell errors', async t => {
  setExportTimeouts({ navMs: 500, exportMs: 120 });
  t.after(() => {
    setExportTimeouts(null);
    setBrowserGetter(null);
  });

  // 1. PAGE_NOT_READY: .org-gate blocks the tool page (fast-fails even with a 15s download timeout).
  setExportTimeouts({ navMs: 5_000, exportMs: 15_000 });
  setBrowserGetter(async () => ({
    newContext: async () => ({
      addInitScript: async () => {},
      route: async () => {},
      close: async () => {},
      newPage: async () => ({
        goto: async () => {},
        evaluate: async () => ({
          catalogTrust: 'verified',
          catalogRefused: null,
          webgpuUnsupported: false,
          orgGate: 'Sign in is required to open this workspace',
          viewError: null,
          notFound: null,
          toolMounted: false,
        }),
        waitForEvent: () => new Promise(() => {}),
      }),
    }),
  }));
  const gateBody = renderBody();
  let res = await fetch(`${workerBase}/render`, { method: 'POST', headers: sign(gateBody), body: gateBody });
  assert.equal(res.status, 502);
  let json = await res.json() as { error: { failureClass?: string; message: string } };
  assert.equal(json.error.failureClass, 'PAGE_NOT_READY');
  assert.match(json.error.message, /\[PAGE_NOT_READY\]/);
  assert.match(json.error.message, /Sign in is required/);

  // 2. PAGE_NOT_READY: navigation failure scrubs target URL query string.
  setBrowserGetter(async () => ({
    newContext: async () => ({
      addInitScript: async () => {},
      route: async () => {},
      close: async () => {},
      newPage: async () => ({
        goto: async (targetUrl: string) => {
          throw new Error(`page.goto: net::ERR_CONNECTION_REFUSED at ${targetUrl}`);
        },
        waitForEvent: () => new Promise(() => {}),
      }),
    }),
  }));
  const navBody = renderBody();
  res = await fetch(`${workerBase}/render`, { method: 'POST', headers: sign(navBody), body: navBody });
  json = await res.json() as { error: { failureClass?: string; message: string } };
  assert.equal(json.error.failureClass, 'PAGE_NOT_READY');
  assert.ok(!json.error.message.includes('TOP_SECRET_QUERY_VALUE'));
  assert.match(json.error.message, /\/t\/hooked-chart/);

  // 3. EXPORT_NOT_STARTED: tool mounted (#tool-inputs present), no error, download times out.
  setExportTimeouts({ navMs: 500, exportMs: 90 });
  setBrowserGetter(async () => ({
    newContext: async () => ({
      addInitScript: async () => {},
      route: async () => {},
      close: async () => {},
      newPage: async () => ({
        goto: async () => {},
        evaluate: async () => ({
          catalogTrust: 'verified',
          catalogRefused: null,
          webgpuUnsupported: false,
          orgGate: null,
          viewError: null,
          notFound: null,
          toolMounted: true,
        }),
        waitForEvent: (_event: string, opts?: { timeout?: number }) =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error('page.waitForEvent: Timeout exceeded while waiting for event "download"')), opts?.timeout ?? 90);
          }),
      }),
    }),
  }));
  const stalledBody = renderBody();
  res = await fetch(`${workerBase}/render`, { method: 'POST', headers: sign(stalledBody), body: stalledBody });
  json = await res.json() as { error: { failureClass?: string; message: string } };
  assert.equal(json.error.failureClass, 'EXPORT_NOT_STARTED');
  assert.match(json.error.message, /\[EXPORT_NOT_STARTED\]/);

  // 4. EXPORT_FAILED: console `[warn] Auto-export did not start:` fast-fails immediately without waiting 15s.
  setExportTimeouts({ navMs: 5_000, exportMs: 15_000 });
  setBrowserGetter(async () => ({
    newContext: async () => ({
      addInitScript: async () => {},
      route: async () => {},
      close: async () => {},
      newPage: async () => {
        const listeners = new Map<string, (arg: any) => void>();
        return {
          on: (event: string, fn: (arg: any) => void) => { listeners.set(event, fn); },
          off: (event: string) => { listeners.delete(event); },
          goto: async () => {
            setTimeout(() => {
              listeners.get('console')?.({
                type: () => 'warning',
                text: () => `[warn] Auto-export did not start: RangeError: Timeline sample exceeds end at ${SHELL_ORIGIN}/t/hooked-chart?headline=TOP_SECRET_QUERY_VALUE`,
              });
            }, 15);
          },
          evaluate: async () => ({
            catalogTrust: 'verified',
            catalogRefused: null,
            webgpuUnsupported: false,
            orgGate: null,
            viewError: null,
            notFound: null,
            toolMounted: true,
          }),
          waitForEvent: () => new Promise(() => {}),
        };
      },
    }),
  }));
  const started = performance.now();
  const failedBody = renderBody();
  res = await fetch(`${workerBase}/render`, { method: 'POST', headers: sign(failedBody), body: failedBody });
  assert.ok(performance.now() - started < 2_000);
  json = await res.json() as { error: { failureClass?: string; message: string } };
  assert.equal(json.error.failureClass, 'EXPORT_FAILED');
  assert.match(json.error.message, /\[EXPORT_FAILED\]/);
  assert.match(json.error.message, /Auto-export did not start: RangeError/);
  assert.ok(!json.error.message.includes('TOP_SECRET_QUERY_VALUE'));

  // 5. EXPORT_FAILED: invalid downloaded payload (not an SVG).
  setBrowserGetter(async () => ({
    newContext: async () => ({
      addInitScript: async () => {},
      route: async () => {},
      close: async () => {},
      newPage: async () => ({
        goto: async () => {},
        waitForEvent: async () => ({
          createReadStream: async () => (async function* () { yield Buffer.from('<html>not svg</html>'); })(),
          delete: async () => {},
        }),
      }),
    }),
  }));
  const badSvgBody = renderBody();
  res = await fetch(`${workerBase}/render`, { method: 'POST', headers: sign(badSvgBody), body: badSvgBody });
  json = await res.json() as { error: { failureClass?: string; message: string } };
  assert.equal(json.error.failureClass, 'EXPORT_FAILED');
  assert.match(json.error.message, /export did not produce an <svg>/);
});

test('LW_RENDER_BIND validates IP literals, keeps evaluation HTTP loopback-only, defaults TLS to 0.0.0.0, allows loopback TLS, and aligns healthcheck', async t => {
  // 1. Validation & defaults.
  assert.equal(resolveWorkerBind(false, undefined), '127.0.0.1');
  assert.equal(resolveWorkerBind(false, ''), '127.0.0.1');
  assert.equal(resolveWorkerBind(false, '127.0.0.1'), '127.0.0.1');
  assert.equal(resolveWorkerBind(false, '::1'), '::1');
  assert.throws(() => resolveWorkerBind(false, '0.0.0.0'), /loopback/);
  assert.throws(() => resolveWorkerBind(false, '::'), /loopback/);
  assert.throws(() => resolveWorkerBind(false, '10.0.0.8'), /loopback/);

  assert.equal(resolveWorkerBind(true, undefined), '0.0.0.0');
  assert.equal(resolveWorkerBind(true, ''), '0.0.0.0');
  assert.equal(resolveWorkerBind(true, '0.0.0.0'), '0.0.0.0');
  assert.equal(resolveWorkerBind(true, '127.0.0.1'), '127.0.0.1');
  assert.equal(resolveWorkerBind(true, '::1'), '::1');
  assert.equal(resolveWorkerBind(true, '::'), '::');
  assert.equal(resolveWorkerBind(true, '10.0.0.8'), '10.0.0.8');

  for (const invalid of ['localhost', 'worker.local', '127.0.0.1:8791', '[::1]', '999.999.999.999', ' 127.0.0.1']) {
    assert.throws(() => resolveWorkerBind(true, invalid), /LW_RENDER_BIND/);
    assert.throws(() => resolveWorkerBind(false, invalid), /LW_RENDER_BIND/);
  }

  // 2. Healthcheck target alignment (including IPv6 bracket formatting).
  assert.deepEqual(resolveHealthcheckTarget(true, undefined), { host: '127.0.0.1', urlHost: '127.0.0.1' });
  assert.deepEqual(resolveHealthcheckTarget(true, '0.0.0.0'), { host: '127.0.0.1', urlHost: '127.0.0.1' });
  assert.deepEqual(resolveHealthcheckTarget(true, '127.0.0.1'), { host: '127.0.0.1', urlHost: '127.0.0.1' });
  assert.deepEqual(resolveHealthcheckTarget(true, '::'), { host: '::1', urlHost: '[::1]' });
  assert.deepEqual(resolveHealthcheckTarget(true, '::1'), { host: '::1', urlHost: '[::1]' });
  assert.deepEqual(resolveHealthcheckTarget(false, '::1'), { host: '::1', urlHost: '[::1]' });

  assert.deepEqual(
    healthcheckOptions({ PORT: '8799', LW_RENDER_BIND: '::1', LW_RENDER_DEPLOYMENT_MODE: 'evaluation' }),
    { tls: false, port: 8799, host: '::1', urlHost: '[::1]' },
  );
  assert.deepEqual(
    healthcheckOptions({
      PORT: '8799',
      NODE_ENV: 'production',
      LW_RENDER_BIND: '::1',
      LW_RENDER_TLS_CERT_FILE: '/etc/tls/tls.crt',
      LW_RENDER_TLS_SERVER_NAME: 'worker.local',
    }),
    { tls: true, port: 8799, host: '::1', urlHost: '[::1]', servername: 'worker.local' },
  );

  // 3. Real workerTransport TLS bind to 127.0.0.1 in production mode.
  const dir = mkdtempSync(join(tmpdir(), 'worker-bind-456-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = join(dir, 'tls.crt');
  const key = join(dir, 'tls.key');
  const gen = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=worker.loopback.test', '-addext', 'subjectAltName=DNS:worker.loopback.test',
    '-keyout', key, '-out', cert,
  ], { encoding: 'utf8' });
  assert.equal(gen.status, 0);

  const defaultTls = workerTransport((_req, res) => res.end('ok'), {
    NODE_ENV: 'production',
    LW_RENDER_TLS_CERT_FILE: cert,
    LW_RENDER_TLS_KEY_FILE: key,
  });
  assert.equal(defaultTls.host, '0.0.0.0');
  assert.equal(defaultTls.tls, true);

  const loopbackTls = workerTransport((_req, res) => res.end('ok'), {
    NODE_ENV: 'production',
    LW_RENDER_TLS_CERT_FILE: cert,
    LW_RENDER_TLS_KEY_FILE: key,
    LW_RENDER_BIND: '127.0.0.1',
  });
  assert.equal(loopbackTls.host, '127.0.0.1');
  assert.equal(loopbackTls.tls, true);
  await new Promise<void>(resolve => loopbackTls.server.listen(0, loopbackTls.host, resolve));
  t.after(() => new Promise<void>(resolve => { loopbackTls.server.closeAllConnections(); loopbackTls.server.close(() => resolve()); }));
  const addr = loopbackTls.server.address() as AddressInfo;
  assert.equal(addr.address, '127.0.0.1');

  const ca = readFileSync(cert);
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpsRequest({
      host: '127.0.0.1',
      port: addr.port,
      servername: 'worker.loopback.test',
      ca,
      path: '/healthz',
      timeout: 2000,
    }, res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 200);
});
