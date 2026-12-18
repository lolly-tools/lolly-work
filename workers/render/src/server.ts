import { convertFilePreview } from './file-preview.ts';
import { observeProductionInputs } from './production-inputs.ts';
import { observeWorkerResources } from './evidence.ts';
/**
 * Chromium render worker (plans/07/11) - the isolated browser tier the control
 * plane dispatches hooked / HTML-heavy tools to. It runs the LEAST-TRUSTED
 * content (tool hooks.js), so it is a separate, hardened deployment with no
 * database, no secrets beyond the shared HMAC key, and a locked-down browser
 * context; blast-separated from the control plane.
 *
 * Contract (mirrors server/src/render/worker-client.ts in the control plane):
 *   POST /render   headers: x-lw-render-sig: hmac_sha256_base64url(rawBody, SECRET)
 *                  body: { toolId, query, overrides, format:'svg', profile, ts }
 *                  → 200 { svg } | 4xx/5xx { error: { code, message } }
 *                  → 503 { error: { code: 'RENDER_BUSY', … } } + Retry-After
 *                    when LW_RENDER_MAX_CONCURRENT contexts are already open
 *   POST /rasterise  same envelope/backpressure; body: { svg, format, width?, ts }
 *   GET  /healthz  → 200 { ok } - liveness, independent of load
 *   GET  /readyz   → { ok, active, capacity, atCapacity }, HTTP 200 while the
 *                    browser is connected, 503 otherwise. Capacity is not part
 *                    of readiness: a full worker answers each new job with 503
 *                    RENDER_BUSY, and `atCapacity` reports the full state to
 *                    whatever reads it. Unauthenticated by design (no HMAC on a
 *                    probe path).
 *
 * Pull dispatch (plan 324 M3, off by default): with LW_RENDER_PULL_URL set,
 * the worker also leases /render and /rasterise jobs from Work (./pull.ts) and
 * runs each through runJob below, the same checks and code a POST gets.
 *
 * Rendering mirrors the proven MCP Tier-B path: drive a headless Chromium against
 * a real Lolly web shell's export URL and capture the SVG the app's own export
 * downloads - so hooks run in a real browser exactly as a user's Download would.
 * Startup launches the sandboxed browser before readiness. Requests reuse it.
 *
 * Zero framework: node:http + node:crypto + playwright-core.
 */
import { workerTransport } from './transport.ts';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, BrowserContextOptions, Download } from 'playwright-core';
import { createSemaphore } from './semaphore.ts';
import { declaredOrigins, egressChecker } from './egress.ts';
import { renderWebBase } from './web-base.ts';
import { assertUserNamespace } from './user-namespace.ts';
import { assertSupportedWorkerNode, parseBoundedJson } from './safe-json.ts';

assertSupportedWorkerNode();
import { workerBrowserOptions } from './browser-launch.ts';
import { createBrowserLifecycle } from './browser-lifecycle.ts';
import { RequestLifecycle } from './request-lifecycle.ts';
import { deliverResponse, ResponseBudget } from './request-delivery.ts';
import { createShellBudget, REQUEST_CONCURRENCY } from './request-budget.ts';
import { pullBase, startPull, type JobReply } from './pull.ts';
import { ClassifiedRenderError, createRenderDiagnostics } from './diagnostics.ts';

const PORT = Number(process.env.PORT ?? 8791);
const SECRET = process.env.LW_RENDER_WORKER_SECRET ?? '';
const TS_SKEW_MS = Number(process.env.LW_RENDER_TS_SKEW_MS ?? 5 * 60 * 1000);
const NAV_TIMEOUT_MS = Number(process.env.LW_RENDER_NAV_TIMEOUT_MS ?? 30_000);
const EXPORT_TIMEOUT_MS = Number(process.env.LW_RENDER_EXPORT_TIMEOUT_MS ?? 20_000);
const MOTION_IDLE_TIMEOUT_MS = Number(process.env.LW_RENDER_MOTION_IDLE_TIMEOUT_MS ?? EXPORT_TIMEOUT_MS);
const MOTION_TIMEOUT_MS = Number(process.env.LW_RENDER_MOTION_TIMEOUT_MS ?? 300_000);
export const MAX_BYTES = 32 * 1024 * 1024;
export const RASTER_BODY_MAX_BYTES = MAX_BYTES + 2 * 1024 * 1024;
export const MAX_MOTION_DURATION_SEC = 120;
const MAX_CONCURRENT = Number(process.env.LW_RENDER_MAX_CONCURRENT ?? 4);
const MAIN = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const browserOptions = workerBrowserOptions();

if (!SECRET) { console.error('[render-worker] LW_RENDER_WORKER_SECRET is required'); process.exit(1); }
let WEB_BASE: string;
try { WEB_BASE = renderWebBase(process.env.LOLLY_WEB_BASE ?? ''); }
catch (err) { console.error(`[render-worker] ${(err as Error).message}`); process.exit(1); }
// What a rendered page may reach (plans/58 WP0, ./egress.ts): the shell, the operator's
// declared origins, and otherwise public addresses only. A malformed entry stops the
// worker here rather than failing every render later.
let DECLARED_ORIGINS: Set<string>;
try { DECLARED_ORIGINS = declaredOrigins(WEB_BASE, process.env.LW_RENDER_ALLOWED_ORIGINS ?? ''); }
catch (err) { console.error(`[render-worker] ${(err as Error).message}`); process.exit(1); }
// A worker granted CAP_SYS_ADMIN/CAP_SYS_CHROOT for the browser sandbox must be in its own user
// namespace (./user-namespace.ts); refuse before Chromium starts if it is not.
try { assertUserNamespace(process.env.LW_RENDER_REQUIRE_USER_NAMESPACE); }
catch (err) { console.error(`[render-worker] ${(err as Error).message}`); process.exit(1); }

/** Refuse a request the egress rule does not allow. Logs the origin and the reason, never
 *  the full URL, which can carry a member's input values. */
function refused(url: string, reason: string): void {
  let origin = 'unparseable';
  try { origin = new URL(url).origin; } catch { /* keep the placeholder */ }
  console.warn(`[render-worker] egress refused (${reason}): ${origin}`);
}

// Pull dispatch (./pull.ts): Work's URL, checked before the browser starts.
let PULL_BASE = '';
try {
  if (process.env.LW_RENDER_PULL_URL) {
    const mode = process.env.LW_RENDER_DEPLOYMENT_MODE;
    PULL_BASE = pullBase(process.env.LW_RENDER_PULL_URL, mode === 'production' || (process.env.NODE_ENV === 'production' && mode !== 'evaluation'));
  }
} catch (err) { console.error(`[render-worker] ${(err as Error).message}`); process.exit(1); }

// Caps concurrent Chromium contexts (plans/22 §5, plans/23 §3.C): one browser,
// unboundedly many `browser.newContext()`s per request was the exposure - a
// 400-asset batch fanned out 400 contexts. Guards the context-open→close span
// of both /render and /rasterise below. At capacity the HTTP layer answers 503
// immediately (see `busy()`) rather than queueing - an in-worker queue would
// hide saturation from the HPA, so the plane owns retry policy instead.
const sem = createSemaphore(MAX_CONCURRENT);
const previewSem = createSemaphore(1);
// The request budget follows the shell this worker renders with (./request-budget.ts).
const shellBudget = createShellBudget(WEB_BASE, {
  onFallback: (reason) => console.warn(`[render-worker] request budget: ${reason}; using the last good or fallback budget`),
});

// ── HMAC (identical scheme to lib/crypto.ts hmac/macEquals) ────────────────────
const hmac = (data: string): string => createHmac('sha256', SECRET).update(data).digest('base64url');
function macEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const browserLifecycle = createBrowserLifecycle<Browser>({
  launch: async () => {
    const { chromium } = await import('playwright-core');
    return chromium.launch(browserOptions);
  },
  timeoutMs: browserOptions.timeout,
  ...(MAIN ? { onRecoveryFailure: () => stopWorker(1) } : {}),
});
// Test-only injection point: swaps the real Chromium singleton for a stub so
// the HTTP/HMAC/semaphore behavior in this file is exercisable without
// launching a browser. Production never calls this; it's exported purely for
// tests (see tests/render-worker-server.test.ts).
let browserGetterOverride: (() => Promise<Browser>) | null = null;
export function __setBrowserGetterForTests(fn: (() => Promise<Browser>) | null): void {
  browserGetterOverride = fn;
}
let motionTimeoutsOverride: { idleMs: number; hardMs: number } | null = null;
export function __setMotionTimeoutsForTests(opts: { idleMs: number; hardMs: number } | null): void {
  motionTimeoutsOverride = opts;
}
let exportTimeoutsOverride: { navMs?: number; exportMs?: number } | null = null;
export function __setExportTimeoutsForTests(opts: { navMs?: number; exportMs?: number } | null): void {
  exportTimeoutsOverride = opts;
}
export async function getBrowser(): Promise<Browser> {
  if (browserGetterOverride) return browserGetterOverride();
  return browserLifecycle.get();
}

/** Whether a same-origin request carries the render read credential as a project
 *  file read: GET or HEAD of /api/v1/projects/<project>/files/<file>, the one API
 *  route a render ticket opens besides /api/auth/config (plan 76 M4j). Never the
 *  file list, an upload part, finalize or delete. Exported for its unit test. */
export function projectFileRead(method: string, pathname: string): boolean {
  return (method === 'GET' || method === 'HEAD') && /^\/api\/v1\/projects\/[^/]+\/files\/[^/]+$/.test(pathname);
}

export function exportUrl(
  toolId: string,
  query: string,
  overrides: Record<string, unknown>,
  opts: { format?: 'svg' | 'mp4' | 'webm'; watermark?: boolean } = {},
): string {
  const params = new URLSearchParams(query); // parses the shared param contract (incl. packed z=)
  // Policy-baked locked values win - appended after, so they override the query.
  for (const [k, v] of Object.entries(overrides ?? {})) {
    params.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  const format = opts.format ?? 'svg';
  params.set('format', format);
  params.set('export', '1');
  if (format === 'mp4' || format === 'webm') {
    params.set('c2pa', 'off');
    params.set('_keepinlinedc2pa', '1');
    params.set('imprint', opts.watermark ? '1' : '0');
  }
  return `${WEB_BASE}/t/${encodeURIComponent(toolId)}?${params.toString()}`;
}

function advancingExportProgress(): (report: unknown) => boolean {
  let started = false;
  let done = 0;
  let total = 0;
  return (report: unknown) => {
    if (!report || typeof report !== 'object') return false;
    const r = report as { phase?: unknown; done?: unknown; total?: unknown };
    if (r.phase === 'start') {
      if (started) return false;
      started = true;
      return true;
    }
    if (r.phase !== 'progress' || typeof r.done !== 'number' || typeof r.total !== 'number'
      || !Number.isFinite(r.done) || !Number.isFinite(r.total) || r.done <= 0 || r.total <= 0 || r.done > r.total) return false;
    if (r.total === total && r.done <= done) return false;
    done = r.done;
    total = r.total;
    return true;
  };
}

async function withContext<T>(signal: AbortSignal, options: BrowserContextOptions, run: (ctx: BrowserContext, requests: RequestLifecycle) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const browser = await getBrowser();
  signal.throwIfAborted();
  const ctx = await browser.newContext(options);
  const requests = new RequestLifecycle();
  let closing: Promise<void> | undefined;
  const close = () => { requests.close(); return closing ??= ctx.close(); };
  let rejectStopped!: (error: unknown) => void;
  const stopped = new Promise<never>((_, reject) => { rejectStopped = reject; });
  // A context can close while newPage remains pending. Cancellation settles
  // only after close resolves, even when that browser operation never settles.
  const abort = () => { void close().then(() => rejectStopped(signal.reason), rejectStopped); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const work = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      // A rendered page has no reason to hold a WebSocket, and the request router in
      // run() does not see them, so every one is refused (never connected to a server).
      await ctx.routeWebSocket?.('**', (ws) => {
        const refuse = () => ws.close({ code: 1008, reason: 'refused by the render worker' });
        return requests.track(refuse, refuse);
      });
      const output = await run(ctx, requests);
      signal.throwIfAborted();
      await requests.drain();
      signal.throwIfAborted();
      return output;
    });
    const result = Promise.race([work, stopped, requests.failure]);
    if (signal.aborted) abort();
    return await result;
  } finally {
    signal.removeEventListener('abort', abort);
    await close();
  }
}

async function renderExport(
  job: {
    toolId: string;
    query: string;
    overrides: Record<string, unknown>;
    format: 'svg' | 'mp4' | 'webm';
    watermark?: boolean;
    brandRevision?: string;
    readToken?: string;
    evidence?: boolean;
    inputIds?: string[];
    requestSha256?: string;
  },
  signal: AbortSignal,
) {
  const isMotion = job.format === 'mp4' || job.format === 'webm';
  return withContext(signal, { serviceWorkers: 'block', acceptDownloads: true }, async (ctx, requests) => {
    // Server exports have no member AI lease. Keep their supported shell AI
    // paths off even if WEB_BASE points at a standalone build. Also refuse
    // model assets on the worker's network path (fresh context, no SW cache).
    await ctx.addInitScript(() => {
      Object.defineProperty(globalThis, '__LOLLY_AI_DISABLED__', { value: true, writable: false, configurable: false });
    });
    signal.throwIfAborted();
    let confirmedBrand = false;
    const shellOrigin = new URL(WEB_BASE).origin;
    const diagnostics = createRenderDiagnostics(shellOrigin);
    const navMs = exportTimeoutsOverride?.navMs ?? NAV_TIMEOUT_MS;
    const exportMs = exportTimeoutsOverride?.exportMs ?? EXPORT_TIMEOUT_MS;
    const egress = egressChecker(DECLARED_ORIGINS);
    const budget = new ResponseBudget(undefined, undefined, await shellBudget.current());
    // One render opens at most REQUEST_CONCURRENCY connections to the instance at once.
    const fetches = createSemaphore(REQUEST_CONCURRENCY);
    await ctx.route('**/*', route => requests.track(async () => {
      const raw = route.request().url();
      const verdict = await egress(raw);
      if (!verdict.allow) { refused(raw, verdict.reason); await route.abort('blockedbyclient'); return; }
      signal.throwIfAborted();
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') { await route.continue(); return; }
      const readPath = /^(\/catalog\/|\/tools\/|\/api\/auth\/config$)/.test(url.pathname);
      const sameOrigin = url.origin === shellOrigin;
      const revisionPath = sameOrigin && job.brandRevision && /^\/(catalog|tools|api\/brand)(\/|$)/.test(url.pathname);
      const credentialPath = sameOrigin && job.readToken && (readPath || projectFileRead(route.request().method(), url.pathname));
      const release = await fetches.acquire();
      try { await deliverResponse(route, budget, signal, {
        timeout: Math.min(navMs, exportMs),
        headers: { ...route.request().headers(), ...(credentialPath ? { 'x-lw-render-read': job.readToken! } : {}),
          ...(revisionPath ? { 'x-lolly-brand-revision': job.brandRevision! } : {}) },
        onResponse: (status) => diagnostics.recordHttp(route.request().method(), raw, status),
        ...(revisionPath ? { verify: (response) => {
          if (response.headers()['x-lolly-brand-revision'] !== job.brandRevision || response.status() === 409) {
            throw requests.fail('The catalogue revision changed or the worker is not connected to this instance. Retry after refreshing.');
          }
          confirmedBrand = true;
        } } : {}),
      }); } finally { release(); }
    }, () => route.abort('failed')));
    signal.throwIfAborted();
    const page = await ctx.newPage();
    signal.throwIfAborted();
    const detachDiagnostics = diagnostics.attach(page);
    const observedInputs = await observeProductionInputs(page, job.toolId, job.evidence ? job.inputIds ?? [] : []);
    const finishEvidence = job.evidence ? observeWorkerResources(page) : undefined;
    const url = exportUrl(job.toolId, job.query, job.overrides, { format: job.format, watermark: job.watermark });

    let download: Download;
    try {
      if (!isMotion) {
        requests.setDeadline(Date.now() + exportMs);
        await page.exposeFunction?.('__lollyExportProgress', (report: unknown) => {
          if (report && typeof report === 'object') {
            const phase = (report as { phase?: unknown }).phase;
            if (phase === 'start' || phase === 'progress') diagnostics.noteExportStarted();
          }
        });
        const downloadP = page.waitForEvent('download', { timeout: exportMs });
        void downloadP.catch(() => {});
        // 'commit' returns once navigation starts; the export fires later, after the
        // tool mounts and its hooks settle. The download event is the real gate.
        try {
          await page.goto(url, { waitUntil: 'commit', timeout: navMs });
        } catch (err) {
          signal.throwIfAborted();
          throw await diagnostics.classifyAndWrap(err, page, 'navigation');
        }
        signal.throwIfAborted();
        diagnostics.startDomMonitor(page);
        try {
          download = await Promise.race([downloadP, diagnostics.terminalFailure]);
        } catch (err) {
          signal.throwIfAborted();
          throw await diagnostics.classifyAndWrap(err, page, 'wait');
        }
      } else {
        const idleMs = motionTimeoutsOverride?.idleMs ?? MOTION_IDLE_TIMEOUT_MS;
        const hardMs = motionTimeoutsOverride?.hardMs ?? MOTION_TIMEOUT_MS;
        const hardDeadline = Date.now() + hardMs;
        requests.setDeadline(hardDeadline);
        const advances = advancingExportProgress();
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let hardTimer: ReturnType<typeof setTimeout> | undefined;
        let rejectTimeout!: (error: Error) => void;
        const timeoutP = new Promise<never>((_, reject) => { rejectTimeout = reject; });
        void timeoutP.catch(() => {});
        const armIdle = () => {
          clearTimeout(idleTimer);
          const remaining = hardDeadline - Date.now();
          if (remaining <= 0) {
            rejectTimeout(new Error('Motion export exceeded its maximum duration ceiling.'));
            return;
          }
          const waitMs = Math.min(idleMs, remaining);
          idleTimer = setTimeout(() => {
            rejectTimeout(new Error(Date.now() >= hardDeadline
              ? 'Motion export exceeded its maximum duration ceiling.'
              : 'Motion export stalled without frame encoding progress.'));
          }, waitMs);
        };
        hardTimer = setTimeout(() => {
          rejectTimeout(new Error('Motion export exceeded its maximum duration ceiling.'));
        }, hardMs);
        armIdle();
        try {
          await page.exposeFunction?.('__lollyExportProgress', (report: unknown) => {
            if (advances(report)) {
              diagnostics.noteExportStarted();
              armIdle();
            }
          });
          const downloadP = page.waitForEvent('download', { timeout: hardMs });
          void downloadP.catch(() => {});
          try {
            await page.goto(url, { waitUntil: 'commit', timeout: navMs });
          } catch (err) {
            signal.throwIfAborted();
            throw await diagnostics.classifyAndWrap(err, page, 'navigation');
          }
          signal.throwIfAborted();
          diagnostics.startDomMonitor(page);
          try {
            download = await Promise.race([downloadP, timeoutP, diagnostics.terminalFailure]);
          } catch (err) {
            signal.throwIfAborted();
            throw await diagnostics.classifyAndWrap(err, page, 'wait');
          }
        } finally {
          clearTimeout(idleTimer);
          clearTimeout(hardTimer);
        }
      }
    } finally {
      detachDiagnostics();
    }

    if (job.brandRevision && !confirmedBrand) throw new Error('The worker could not verify the selected catalogue revision.');
    signal.throwIfAborted();
    const stream = await download.createReadStream();
    signal.throwIfAborted();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of stream) {
      size += (c as Buffer).length;
      if (size > MAX_BYTES) {
        throw await diagnostics.classifyAndWrap(new Error(isMotion ? 'Motion export exceeds 32 MiB.' : 'SVG export exceeds 32 MiB.'), null, 'container');
      }
      chunks.push(c as Buffer);
    }
    await download.delete().catch(() => {});
    const rawBytes = Buffer.concat(chunks);
    if (!isMotion) {
      const svg = rawBytes.toString('utf8');
      if (!/<svg[\s>]/i.test(svg)) {
        throw await diagnostics.classifyAndWrap(new Error('export did not produce an <svg>'), null, 'container');
      }
      const inputs = observedInputs(new TextEncoder().encode(svg));
      return { svg, ...(finishEvidence ? { evidence: { ...await finishEvidence(svg, job.requestSha256!), ...(inputs ? { inputs } : {}) } } : {}) };
    }
    if (job.format === 'mp4') {
      if (rawBytes.length < 12 || rawBytes.toString('ascii', 4, 8) !== 'ftyp') {
        throw await diagnostics.classifyAndWrap(new Error('export did not produce an MP4 container'), null, 'container');
      }
    } else if (rawBytes.length < 4 || rawBytes[0] !== 0x1a || rawBytes[1] !== 0x45 || rawBytes[2] !== 0xdf || rawBytes[3] !== 0xa3) {
      throw await diagnostics.classifyAndWrap(new Error('export did not produce a WebM container'), null, 'container');
    }
    const outputSha256 = createHash('sha256').update(rawBytes).digest('hex');
    const inputs = observedInputs(rawBytes);
    return {
      bytesB64: rawBytes.toString('base64'),
      mime: job.format === 'mp4' ? 'video/mp4' : 'video/webm',
      outputSha256,
      ...(finishEvidence ? { evidence: { ...await finishEvidence(rawBytes, job.requestSha256!), ...(inputs ? { inputs } : {}) } } : {}),
    };
  });
}

// Rasterise a FINISHED svg (already watermarked + provenance-islanded by the plane)
// to `format` bytes via Chromium - the single-rasteriser path replacing in-process
// resvg (plans/22). The plane keeps provenance + C2PA; the worker only turns pixels.
// NOTE: written to the worker-client contract but must be verified against a real
// Chromium before the plane removes its resvg fallback (see plans/22 phase 4).
const RASTER_MAX_EDGE = 10_000;
/**
 * Chromium's page.pdf stamps wall-clock CreationDate/ModDate into the document
 * info, so two renders of the SAME svg differ whenever the clock ticks a second
 * between them - measured in the 2026-08-11 fidelity audit (plans/22 §6.2), and
 * a direct break of "same inputs, same pixels" (cache re-fills would churn
 * ETags, and re-signed C2PA bytes would differ for no visual reason). Pin both
 * dates to the epoch by SAME-LENGTH byte splice - xref offsets stay valid
 * because nothing moves. A date whose length doesn't match is left alone
 * (defensive: a future Chromium format change must not corrupt the file).
 * Exported for its unit test.
 */
export function pinPdfDates(pdf: Buffer): Buffer {
  const out = Buffer.from(pdf); // copy - never mutate the caller's view
  const re = /\/(CreationDate|ModDate) \(D:([^)]*)\)/g;
  const text = out.toString('latin1');
  for (const m of text.matchAll(re)) {
    const stamp = m[2]!;
    const pinned = `19700101000000+00'00'`.slice(0, stamp.length);
    if (pinned.length !== stamp.length) continue;
    out.write(pinned, m.index! + m[0]!.indexOf('(D:') + 3, 'latin1');
  }
  return out;
}

async function rasterise(job: { svg: string; format: string; width?: number }, signal: AbortSignal): Promise<{ bytes: Buffer; mime: string }> {
  const fmt = job.format.toLowerCase();
  // This path receives a finished SVG, not an application: embedded scripts
  // must not execute, and model URLs must not acquire weights through markup.
  return withContext(signal, { serviceWorkers: 'block', deviceScaleFactor: 1, javaScriptEnabled: false }, async (ctx, requests) => {
    const egress = egressChecker(DECLARED_ORIGINS);
    const budget = new ResponseBudget();
    await ctx.route('**/*', route => requests.track(async () => {
      const raw = route.request().url();
      const verdict = await egress(raw);
      if (!verdict.allow) { refused(raw, verdict.reason); await route.abort('blockedbyclient'); return; }
      signal.throwIfAborted();
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') { await route.continue(); return; }
      await deliverResponse(route, budget, signal, { timeout: EXPORT_TIMEOUT_MS });
    }, () => route.abort('failed')));
    signal.throwIfAborted();
    const page = await ctx.newPage();
    signal.throwIfAborted();
    const w = job.width && job.width > 0 ? Math.min(Math.round(job.width), RASTER_MAX_EDGE) : 0;
    // Lay the SVG out at the requested width (height follows its aspect). Transparent
    // ground so PNG keeps alpha; the SVG's own background rect (if any) still paints.
    const html = `<!doctype html><meta charset="utf-8">`
      + `<style>*{margin:0;padding:0}html,body{background:transparent}`
      + `svg{display:block;${w ? `width:${w}px;height:auto;` : ''}}</style>${job.svg}`;
    requests.setDeadline(Date.now() + EXPORT_TIMEOUT_MS);
    await page.setContent(html, { waitUntil: 'networkidle', timeout: EXPORT_TIMEOUT_MS });
    signal.throwIfAborted();
    if (fmt === 'pdf') {
      const svg = await page.$('svg'), box = await svg?.boundingBox();
      if (!box || box.width <= 0 || box.height <= 0 || box.width > RASTER_MAX_EDGE || box.height > RASTER_MAX_EDGE || box.width * box.height > 16_000_000) throw new Error('PDF viewport is missing or exceeds the production budget.');
      const pdf = await page.pdf({ printBackground: true, width: `${box.width}px`, height: `${box.height}px`, margin: { top: 0, right: 0, bottom: 0, left: 0 }, pageRanges: '1' });
      return { bytes: pinPdfDates(Buffer.from(pdf)), mime: 'application/pdf' };
    }
    const el = await page.$('svg');
    signal.throwIfAborted();
    if (!el) throw new Error('no <svg> in raster payload');
    // Playwright screenshot emits png/jpeg only; jpg→jpeg, everything else→png.
    const type = fmt === 'jpg' || fmt === 'jpeg' ? 'jpeg' as const : 'png' as const;
    const buf = await el.screenshot({ type, ...(type === 'png' ? { omitBackground: true } : {}) });
    return { bytes: Buffer.from(buf), mime: type === 'jpeg' ? 'image/jpeg' : 'image/png' };
  });
}

// ── HTTP ──────────────────────────────────────────────────────────────────────
const json = (status: number, body: unknown, signed = false): JobReply => {
  const data = JSON.stringify(body);
  return { status, headers: { 'content-type': 'application/json; charset=utf-8', ...(signed ? { 'x-lw-output-sig': hmac(data) } : {}) }, body: data };
};
const failed = (status: number, code: string, message: string): JobReply => json(status, { error: { code, message } });
// Capacity refusal: immediate, no queueing (see `sem` above). Retry-After is a
// plain, deliberately-static hint (plans/23 §3.C) - the plane decides its own
// retry policy; this just says "not now, don't hammer it".
const busy = (): JobReply => ({ status: 503, headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '2' },
  body: JSON.stringify({ error: { code: 'RENDER_BUSY', message: 'render worker at capacity — retry shortly' } }) });
const send = (res: import('node:http').ServerResponse, reply: JobReply): void => {
  if (res.destroyed) return;
  res.writeHead(reply.status, reply.headers);
  res.end(reply.body);
};

type SignedJob = {
  toolId?: unknown;
  query?: unknown;
  overrides?: unknown;
  format?: unknown;
  watermark?: unknown;
  maxDurationSec?: unknown;
  ts?: unknown;
  evidence?: unknown;
  inputIds?: unknown;
  productionInputIds?: unknown;
  brandRevision?: unknown;
  readToken?: unknown;
  svg?: unknown;
  width?: unknown;
  bytesB64?: unknown;
};
/** Verify the HMAC over the exact raw bytes, then the timestamp freshness. */
function verifyJob(raw: string, sig: unknown): SignedJob | JobReply {
  if (typeof sig !== 'string' || !macEquals(sig, hmac(raw))) return failed(401, 'BAD_SIGNATURE', 'invalid or missing render signature');
  let job: SignedJob;
  try { job = parseBoundedJson(raw) as SignedJob; } catch { return failed(400, 'BAD_JSON', 'invalid JSON body'); }
  if (typeof job.ts !== 'number' || Math.abs(Date.now() - job.ts) > TS_SKEW_MS) return failed(401, 'STALE', 'request timestamp outside the accepted window');
  return job;
}
const isReply = (value: SignedJob | JobReply): value is JobReply => typeof (value as JobReply).status === 'number' && typeof (value as JobReply).body === 'string';

/**
 * One /render or /rasterise job, from its signed raw body to the reply. A
 * pushed POST and a pulled lease both come through here, so both get the same
 * signature, freshness and shape checks and the same browser code. `permit`
 * takes a browser slot: a POST takes one only if free (busy otherwise); a
 * pulled job waits for one, since the worker asked for it with a slot in hand.
 */
export async function runJob(path: '/render' | '/rasterise', raw: string, sig: unknown, signal: AbortSignal,
  permit: () => Promise<(() => void) | null>): Promise<JobReply> {
  const job = verifyJob(raw, sig);
  if (isReply(job)) return job;

  // /rasterise - a finished SVG → format bytes (the single-rasteriser path).
  if (path === '/rasterise') {
    if (typeof job.svg !== 'string' || !/<svg[\s>]/i.test(job.svg) || typeof job.format !== 'string') {
      return failed(400, 'BAD_REQUEST', 'expected { svg, format, width? }');
    }
    const width = typeof job.width === 'number' ? job.width : undefined;
    // No permit free ⇒ fail fast (503), don't wait in line - see `sem` above.
    const release = await permit();
    if (!release) return busy();
    try {
      const { bytes, mime } = await rasterise({ svg: job.svg, format: job.format, width }, signal);
      return json(200, { bytesB64: bytes.toString('base64'), mime });
    } catch (e) {
      return failed(502, 'RASTER_FAILED', `Chromium raster failed: ${(e as Error).message}`);
    } finally {
      release(); // always, including on the catch above - a failed raster must not leak capacity
    }
  }

  // /render - a toolId → SVG or bounded motion via the shell export.
  const format = job.format === undefined ? 'svg' : job.format;
  if (typeof job.toolId !== 'string' || typeof job.query !== 'string' || (format !== 'svg' && format !== 'mp4' && format !== 'webm')) {
    return failed(400, 'BAD_REQUEST', 'expected { toolId, query, format?:"svg"|"mp4"|"webm", overrides }');
  }
  if (job.watermark !== undefined && typeof job.watermark !== 'boolean') {
    return failed(400, 'BAD_REQUEST', 'invalid watermark flag');
  }
  const maxDurationSec = job.maxDurationSec === undefined ? MAX_MOTION_DURATION_SEC : job.maxDurationSec;
  if (typeof maxDurationSec !== 'number' || !Number.isFinite(maxDurationSec) || maxDurationSec <= 0 || maxDurationSec > MAX_MOTION_DURATION_SEC) {
    return failed(400, 'BAD_REQUEST', 'maxDurationSec must be greater than 0 and at most 120');
  }
  const rawInputIds = job.inputIds !== undefined ? job.inputIds : job.productionInputIds;
  if (rawInputIds !== undefined && (!Array.isArray(rawInputIds) || rawInputIds.length > 128 || rawInputIds.some(id => typeof id !== 'string' || !id || id.length > 4096))) return failed(400, 'BAD_REQUEST', 'invalid production input ids');
  if (job.readToken !== undefined && (typeof job.readToken !== 'string' || job.readToken.length > 8192)) return failed(400, 'BAD_REQUEST', 'invalid render read credential');
  const overrides = (job.overrides && typeof job.overrides === 'object' && !Array.isArray(job.overrides)) ? job.overrides as Record<string, unknown> : {};
  if (format === 'mp4' || format === 'webm') {
    const queryParams = new URLSearchParams(job.query);
    const rawSec = overrides.seconds !== undefined ? String(overrides.seconds) : queryParams.get('seconds');
    if (rawSec !== null) {
      const requestedSec = Number(rawSec);
      if (!Number.isFinite(requestedSec) || requestedSec <= 0 || requestedSec > maxDurationSec) {
        return failed(400, 'BAD_REQUEST', `motion duration must be greater than 0 and at most ${maxDurationSec}s`);
      }
    }
  }

  const release = await permit();
  if (!release) return busy();
  try {
    const brandRevision = typeof job.brandRevision === 'string' ? job.brandRevision : undefined;
    const output = await renderExport({
      toolId: job.toolId,
      query: job.query,
      overrides,
      format,
      watermark: job.watermark === true,
      brandRevision,
      readToken: job.readToken as string | undefined,
      evidence: job.evidence === true,
      inputIds: rawInputIds as string[] | undefined,
      requestSha256: createHash('sha256').update(raw).digest('hex'),
    }, signal);
    return json(200, { ...output, ...(brandRevision ? { brandRevision } : {}) }, true);
  } catch (e) {
    if (e instanceof ClassifiedRenderError) {
      return json(502, {
        error: {
          code: 'RENDER_FAILED',
          failureClass: e.failureClass,
          message: `Chromium render failed: ${e.message}`,
        },
      });
    }
    return failed(502, 'RENDER_FAILED', `Chromium render failed: ${(e as Error).message}`);
  } finally {
    release(); // always, including on the catch above - a failed render must not leak capacity
  }
}

// Exported so tests can listen on an OS-assigned port and drive real HTTP
// requests at it without launching Chromium (see __setBrowserGetterForTests).
const transport = workerTransport((req, res) => {
  void (async () => {
    if (req.method === 'GET' && req.url === '/healthz') return send(res, json(200, { ok: true }));
    // A process with no connected browser cannot take work. A full worker
    // stays ready: when readiness followed capacity, a lone worker left its
    // Service for every long render, and the plane's next call (the raster of
    // the SVG it had just rendered) found no endpoint at all. A full worker
    // answers each new job with 503 RENDER_BUSY instead; `atCapacity` carries
    // the full state for discovery and anything else that reads it.
    if (req.method === 'GET' && req.url === '/readyz') {
      const ok = !!browserGetterOverride || browserLifecycle.ready;
      return send(res, json(ok ? 200 : 503, { ok, active: sem.inUse, capacity: sem.limit, atCapacity: sem.atCapacity }));
    }
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST' || (path !== '/render' && path !== '/rasterise' && path !== '/file-preview')) {
      return send(res, failed(404, 'NOT_FOUND', `no route for ${req.method} ${req.url}`));
    }
    // Read the body (bounded: /render carries only a query + overrides envelope, while
    // /rasterise receives the finished SVG that /render produced up to MAX_BYTES).
    const bodyMaxBytes = path === '/rasterise'
      ? RASTER_BODY_MAX_BYTES
      : path === '/file-preview'
        ? 23 * 1024 * 1024
        : 256 * 1024;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of req) {
      total += (c as Buffer).length;
      if (total > bodyMaxBytes) return send(res, failed(413, 'TOO_LARGE', 'request body too large'));
      chunks.push(c as Buffer);
    }
    const raw = Buffer.concat(chunks).toString('utf8');

    const controller = new AbortController();
    const disconnected = () => { if (!res.writableFinished) controller.abort(new Error('render client disconnected')); };
    res.once('close', disconnected);
    try {
      if (path === '/file-preview') {
        const job = verifyJob(raw, req.headers['x-lw-render-sig']);
        if (isReply(job)) return send(res, job);
        if (typeof job.bytesB64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(job.bytesB64)) return send(res, failed(400, 'BAD_REQUEST', 'expected file bytes'));
        const release = previewSem.tryAcquire(); if (!release) return send(res, busy());
        try {
          const bytes = await convertFilePreview(Buffer.from(job.bytesB64, 'base64'), controller.signal);
          res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(bytes.length), 'cache-control': 'no-store' }); res.end(bytes); return;
        } catch { return send(res, failed(422, 'PREVIEW_FAILED', 'This file could not be converted within the preview limits.')); }
        finally { release(); }
      }
      return send(res, await runJob(path, raw, req.headers['x-lw-render-sig'], controller.signal, async () => sem.tryAcquire()));
    } finally {
      res.removeListener('close', disconnected);
    }
  })().catch((e) => {
    if (!res.headersSent) send(res, failed(500, 'INTERNAL', (e as Error).message));
  });
});
export const server = transport.server;

server.listen(PORT, transport.host, () => {
  const address = server.address();
  console.log(`[render-worker] listening on :${typeof address === 'object' && address ? address.port : PORT} → web shell ${WEB_BASE}`);
});
server.on('close', () => { void browserLifecycle.close().catch(() => {}); });

let pull: ReturnType<typeof startPull> | undefined;
let stopping = false;
function stopWorker(code: number): void {
  if (stopping) return;
  stopping = true;
  if (code) console.error('[render-worker] browser startup refused; check sandbox support, browser installation and startup timeout');
  void pull?.stop();
  server.close();
  const deadline = setTimeout(() => process.exit(code), 5000);
  void browserLifecycle.close().catch(() => {}).finally(() => {
    clearTimeout(deadline); process.exit(code);
  });
}

if (MAIN) void getBrowser().catch(() => stopWorker(1));
// Pull dispatch leases only once the browser is up (the same launch as above),
// so a job never waits on startup; a failed launch has already stopped the worker.
if (MAIN && PULL_BASE) void getBrowser().then(() => {
  if (stopping) return;
  pull = startPull({ base: PULL_BASE, secret: SECRET, slots: MAX_CONCURRENT, pools: ['tier-b'],
    run: (job, signal) => runJob(job.path, job.payload, job.signature, signal, () => sem.acquire()) });
  console.log(`[render-worker] pulling jobs from ${PULL_BASE} with ${MAX_CONCURRENT} slots`);
}, () => {});

// Graceful shutdown so Chromium is torn down (no leaked processes).
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => stopWorker(0));
}
