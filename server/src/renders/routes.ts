import { INERT_BYTE_HEADERS } from '../api/file-delivery.ts';
import { renderLock } from '../render/lock.ts';
import type { IncomingMessage } from 'node:http';
import { readBlobBody, type BlobStore } from '../blobs/types.ts';
import { readJson, sendError, sendJson, type createRouter, type Handler } from '../api/router.ts';
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import { assertCallbackAllowed, newRender, parseRenderSpec, renderWire } from './request.ts';
import { RenderResourceError, type RenderBatchBinding, type RenderRecord, type RenderSpec, type RenderStore } from './types.ts';
import { registerRenderBatchRoutes } from './batch-routes.ts';
import { evidenceHash, renderIdentity } from '../render/evidence.ts';

export interface RoutesDeps {
  /** The record for a request's `intent`, worked out for this caller. Absent refuses the field. */
  intentRecord?: (req: IncomingMessage, render: { toolId: string; inputs: Record<string, unknown> }, raw: unknown) => Promise<NonNullable<RenderSpec['intent']>>;
  store: RenderStore & { ackMessage?: (messageId: string, userId: string) => Promise<void> };
  blobs: BlobStore;
  authenticate(req: IncomingMessage): Promise<string | null>;
  authorize(principal: string, request: RenderSpec): Promise<void>;
  checkWorkOutput?(record: RenderRecord): Promise<unknown>;
  validate(principal: string, request: RenderSpec): Promise<void>;
  /** Absent in function-only hosts, where no background execution is guaranteed. */
  kick?: () => void;
  cancel?: (id: string) => void;
  audit(principal: string, action: string, id: string, facts: Record<string, unknown>): Promise<void>;
  /** Whether this instance sends callbacks to a URL. Absent refuses every callback URL. */
  callbackAllowed?: (url: string) => boolean;
  /** A cancellation just stored a callback, so look for due callbacks now. */
  callbacksChanged?: () => void;
  /** Read a governed data source for a bound batch, under the caller's current groups. */
  resolveBinding?: (principal: string, request: RenderSpec, binding: RenderBatchBinding) => Promise<Record<string, unknown>[]>;
  /** The owner a callback's output token names for this subject, or null. */
  outputTokenPrincipal?: (req: IncomingMessage, id: string) => string | null;
  /** Count accepted renders against a token's budget (plans/82 M7). Throws the
   *  refusal when the budget has no room; `replay` answers true for a request an
   *  idempotency key already names, which counts nothing. The function it returns
   *  gives the renders back when the work turns out not to be accepted. */
  chargeRenders?: (principal: string, n: number, replay?: () => Promise<boolean>) => Promise<(() => Promise<void>) | undefined>;
}

/** Authenticate a route, optionally accepting the output token a callback carried.
 *  That token only names the owner: every handler still checks the owner's current grants. */
export function principalFor(deps: RoutesDeps) {
  return async (req: IncomingMessage, outputTokenId: string | undefined): Promise<string | null> => {
    const principal = await deps.authenticate(req);
    if (principal || outputTokenId === undefined) return principal;
    return deps.outputTokenPrincipal?.(req, outputTokenId) ?? null;
  };
}

/** What other server modules may do with the durable path once it is registered. */
export interface DurableRenders {
  /** `prepaid` says the caller already counted this render against the budget,
   *  for a request that submits several renders and counts them together. */
  submit(principal: string, request: RenderSpec, key?: string, retryOf?: string, options?: { prepaid?: boolean }): Promise<{ record: RenderRecord; reused: boolean }>;
}

export function registerRenderRoutes(router: Pick<ReturnType<typeof createRouter>, 'add'>, deps: RoutesDeps): DurableRenders {
  registerRenderBatchRoutes(router, deps);
  const { store } = deps;
  const principalOf = principalFor(deps);
  const add = (method: string, path: string, handler: (principal: string, ...args: Parameters<Handler>) => Promise<void>, options: { outputToken?: boolean } = {}): void => {
    router.add(method, path, async (req, res, ctx) => {
      try {
        const principal = await principalOf(req, options.outputToken ? ctx.params.id : undefined);
        if (!principal) return sendError(res, 401, 'UNAUTHORIZED', 'an authenticated user or service token is required');
        await handler(principal, req, res, ctx);
      } catch (e) {
        if (e instanceof RenderResourceError) {
          if (e.retryAfterSec !== undefined) res.setHeader('retry-after', String(e.retryAfterSec));
          return sendError(res, e.status, e.code, e.message, e.detail);
        }
        throw e;
      }
    });
  };
  const find = async (id: string, principal: string): Promise<RenderRecord> => {
    const r = await store.getRender(id, principal);
    if (!r) throw new RenderResourceError('NOT_FOUND', 404, 'render not found');
    return r;
  };
  const submit = async (principal: string, request: RenderSpec, key?: string, retryOf?: string, options: { prepaid?: boolean } = {}) => {
    if (!deps.kick) throw new RenderResourceError('RENDER_RUNNER_UNAVAILABLE', 503, 'durable renders require the long-lived server');
    const proposed = newRender(principal, request, key, retryOf);
    await deps.authorize(principal, request);
    assertCallbackAllowed(request, deps.callbackAllowed);
    await deps.validate(principal, request);
    // Counted when accepted, after every check that could refuse the request.
    const giveBack = options.prepaid ? undefined
      : await deps.chargeRenders?.(principal, 1, key === undefined ? undefined : async () => !!(await store.findRenderByKey(principal, key)));
    let saved: { record: RenderRecord; reused: boolean };
    try { saved = await store.insertRender(proposed); }
    catch (error) { await giveBack?.(); throw error; }
    if (saved.reused) await giveBack?.();
    if (saved.record.requestHash !== proposed.requestHash) throw new RenderResourceError('IDEMPOTENCY_KEY_REUSED', 409, 'Idempotency-Key already identifies a different render request');
    if (!saved.reused) await deps.audit(principal, retryOf ? 'render.retry' : 'render.create', saved.record.id,
      { toolId: request.toolId, format: request.format, ...(retryOf ? { retryOf } : {}) });
    deps.kick();
    return saved;
  };

  add('POST', '/api/v1/renders', async (principal, req, res) => {
    const body = await readJson(req);
    // Two fields the server works out itself and stores in its own words.
    const given: unknown = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : body;
    const { intent, lockTo } = (given ?? {}) as { intent?: unknown; lockTo?: unknown };
    if (given && typeof given === 'object') { delete (given as Record<string, unknown>).intent; delete (given as Record<string, unknown>).lockTo; }
    const request = parseRenderSpec(given);
    if (intent !== undefined) {
      if (!deps.intentRecord) throw new RenderResourceError('INVALID_INPUT', 400, 'intent cannot be recorded here');
      request.intent = await deps.intentRecord(req, request, intent);
    }
    if (lockTo !== undefined) {
      if (typeof lockTo !== 'string') throw new RenderResourceError('INVALID_INPUT', 400, 'lockTo takes the id of one of your finished renders');
      const earlier = await find(lockTo, principal);
      await deps.authorize(principal, earlier.request);
      if (earlier.request.toolId !== request.toolId) throw new RenderResourceError('INVALID_INPUT', 400, `lockTo names a render of ${earlier.request.toolId}`);
      const lock = earlier.output?.evidence && renderLock(earlier.id, earlier.output.evidence);
      if (!lock) throw new RenderResourceError('LOCK_UNAVAILABLE', 409, 'that render has no receipt to compare with');
      request.lock = lock;
    }
    const key = req.headers['idempotency-key'];
    if (Array.isArray(key)) throw new RenderResourceError('INVALID_INPUT', 400, 'one Idempotency-Key required');
    const { record, reused } = await submit(principal, request, key);
    sendJson(res, reused ? 200 : 202, renderWire(record), { location: `/api/v1/renders/${record.id}` });
  });

  add('GET', '/api/v1/renders', async (principal, _req, res, ctx) => {
    const limit = Number(ctx.url.searchParams.get('limit') ?? 50);
    const offset = Number(ctx.url.searchParams.get('offset') ?? 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new RenderResourceError('INVALID_INPUT', 400, 'limit must be 1–100 and offset a non-negative integer');
    }
    const page = await store.listRenders(principal, limit, offset);
    const visible = [];
    for (const r of page) {
      try { await deps.authorize(principal, r.request); visible.push(renderWire(r)); }
      catch (e) { if (!(e instanceof RenderResourceError && e.status === 403)) throw e; }
    }
    sendJson(res, 200, { renders: visible, nextOffset: page.length === limit ? offset + limit : null });
  });

  add('GET', '/api/v1/renders/:id', async (principal, _req, res, ctx) => {
    const r = await find(ctx.params.id!, principal);
    await deps.authorize(principal, r.request);
    const callback = await store.renderCallbackSummary(r.id);
    sendJson(res, 200, { ...renderWire(r), ...(callback ? { callback } : {}) });
  });

  add('GET', '/api/v1/renders/:id/output/:name', async (principal, _req, res, ctx) => {
    const r = await find(ctx.params.id!, principal);
    await deps.authorize(principal, r.request);
    if (ctx.params.name !== 'default') throw new RenderResourceError('NOT_FOUND', 404, 'output not found');
    if (r.state !== 'succeeded' || !r.output) throw new RenderResourceError('RENDER_NOT_SUCCEEDED', 409, 'render has no successful output');
    if (r.output.revokedAt) throw new RenderResourceError('OUTPUT_REVOKED', 410, 'Output access was revoked');
    if (r.output.expiredAt) throw new RenderResourceError('OUTPUT_EXPIRED', 410, 'output retention has removed this output; its record and receipt remain');
    if (r.request.work) await deps.checkWorkOutput?.(r);
    const blob = await deps.blobs.get(r.output.ref);
    if (!blob) throw new RenderResourceError('OUTPUT_UNAVAILABLE', 410, 'retained render output is unavailable');
    let bytes: Buffer;
    try { bytes = await readBlobBody(blob.body, r.output.size); }
    catch { throw new RenderResourceError('OUTPUT_INTEGRITY', 409, 'retained output no longer matches its receipt'); }
    if (bytes.byteLength !== r.output.size || sha256Hex(bytes) !== r.output.sha256) {
      throw new RenderResourceError('OUTPUT_INTEGRITY', 409, 'retained output no longer matches its receipt');
    }
    if (r.request.work) {
      const fresh = await find(r.id, principal);
      if (!fresh.output || fresh.output.revokedAt || fresh.output.expiredAt)
        throw new RenderResourceError('OUTPUT_UNAVAILABLE', 410, 'Output access ended');
    }
    res.writeHead(200, { ...INERT_BYTE_HEADERS, 'content-type': r.output.mime, 'content-length': String(bytes.byteLength),
      'cache-control': 'private, no-store', etag: `"${r.output.sha256}"`, 'x-content-type-options': 'nosniff',
      'x-lolly-brand-check': r.output.evidence?.brandRules?.disposition ?? 'not-requested',
      ...(r.output.evidence?.intent ? { 'x-lolly-intent': r.output.evidence.intent.recorded ? 'recorded' : 'not-recorded' } : {}),
      ...(r.output.evidence?.untilApproved ? { 'x-lolly-watermark': r.output.evidence.untilApproved.note } : {}),
      'content-disposition': `attachment; filename="${r.id}${r.output.evidence?.brandRules?.disposition === 'draft' ? '-DRAFT' : ''}.${r.request.format}"` });
    res.end(bytes);
  }, { outputToken: true });

  add('GET', '/api/v1/renders/:id/evidence', async (principal, _req, res, ctx) => {
    const r = await find(ctx.params.id!, principal);
    await deps.authorize(principal, r.request);
    if (r.state !== 'succeeded') throw new RenderResourceError('RENDER_NOT_SUCCEEDED', 409, 'render has no successful output');
    const evidence = r.output?.evidence;
    if (!evidence) throw new RenderResourceError('EVIDENCE_UNAVAILABLE', 404, 'this output predates execution evidence or was produced without it');
    const { id, ...body } = evidence;
    if (body.outputSha256 !== r.output!.sha256 || id !== evidenceHash(body)) {
      throw new RenderResourceError('EVIDENCE_INTEGRITY', 409, 'retained evidence no longer matches its receipt');
    }
    // The identity is derived, so the retained request and receipt must still produce it.
    // Only the frozen v1 derivation is recomputed; another version is not tampering.
    const identity = r.output!.identity;
    if (identity) {
      const version: string = identity.apiVersion;
      if (version !== 'work/render-identity-v1') {
        throw new RenderResourceError('IDENTITY_VERSION_UNSUPPORTED', 409, `this server cannot check render identity version ${JSON.stringify(version)}`);
      }
      let expected: ReturnType<typeof renderIdentity> = null;
      try { expected = renderIdentity(r.request, evidence); } catch { /* reported below */ }
      if (!expected || canonicalJson(expected) !== canonicalJson(identity)) {
        throw new RenderResourceError('EVIDENCE_INTEGRITY', 409, 'retained identity no longer matches its request and receipt');
      }
    }
    sendJson(res, 200, { renderId: r.id, evidence, ...(identity ? { identity } : {}) }, {
      'content-disposition': `attachment; filename="${r.id}.evidence.json"`, 'cache-control': 'private, no-store',
    });
  }, { outputToken: true });

  add('DELETE', '/api/v1/renders/:id', async (principal, _req, res, ctx) => {
    // An owner may stop their work even after losing permission to render it.
    const r = await store.cancelRender(ctx.params.id!, principal);
    if (!r) throw new RenderResourceError('NOT_FOUND', 404, 'render not found');
    if (r.state !== 'cancelled') throw new RenderResourceError('RENDER_TERMINAL', 409, 'completed render history is retained');
    deps.cancel?.(r.id);
    deps.callbacksChanged?.();
    await deps.audit(principal, 'render.cancel', r.id, {});
    sendJson(res, 200, renderWire(r));
  });

  add('POST', '/api/v1/renders/:id/retry', async (principal, req, res, ctx) => {
    const old = await find(ctx.params.id!, principal);
    if (old.request.work) throw new RenderResourceError('WORK_RETRY_REQUIRED', 409, 'Retry failed items through the Work queue');
    if (old.state !== 'failed' && old.state !== 'cancelled') throw new RenderResourceError('RENDER_NOT_RETRYABLE', 409, 'only a failed or cancelled render can be retried');
    const key = req.headers['idempotency-key'];
    if (Array.isArray(key)) throw new RenderResourceError('INVALID_INPUT', 400, 'one Idempotency-Key required');
    const { record, reused } = await submit(principal, old.request, key, old.id);
    sendJson(res, reused ? 200 : 202, renderWire(record), { location: `/api/v1/renders/${record.id}` });
  });
  return { submit };
}
