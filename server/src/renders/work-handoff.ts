// SPDX-License-Identifier: MPL-2.0
import type { IncomingMessage } from 'node:http';
import { readJson, sendError, sendJson, type createRouter, type Handler } from '../api/router.ts';
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { Store, UserRecord } from '../store/types.ts';
import { destinationAvailableTo, destinationVersion } from '../delivery/destinations.ts';
import type { ConfigDeliveryDestination, DeliveryRecord } from '../delivery/types.ts';
import { evaluate, type Role } from '../rbac/evaluate.ts';
import { newRender, parseRenderSpec } from './request.ts';
import type { DurableRenders } from './routes.ts';
import { RenderResourceError, type RenderRecord } from './types.ts';

type View = 'maker' | 'operator' | 'support';
interface Dependencies {
  store: Store;
  durable: DurableRenders;
  destinations: ReadonlyMap<string, ConfigDeliveryDestination>;
  configured(id: string): boolean;
  memberOf(req: IncomingMessage): Promise<UserRecord | null>;
  authorize(record: RenderRecord): Promise<unknown>;
  audit(actor: string, action: string, id: string): Promise<void>;
  enabled(): boolean;
  runner: boolean;
  instance: string;
  retentionDays: number;
  concurrency: number;
  now(): Date;
}

export const durability = (kind: Store['storageKind']) => kind === 'postgres' ? 'durable' : 'ephemeral';
export const publicationKey = (id: string) => 'work-publication:' + id;

// A lease increments attempt before it runs. Returning to the queue within
// that attempt must sort AFTER running, even on clocks with identical ticks.
export function workFact(r: RenderRecord, view: View, now: number, runner: boolean, context: {
  delivery?: DeliveryRecord; review?: string; reviewRevision?: number; retentionDays?: number;
  canDeliver?: boolean; canRetryDelivery?: boolean; verifiedReceipt?: boolean;
} = {}) {
  const { delivery: d, review, reviewRevision = 0, retentionDays = 0 } = context;
  const output = r.output;
  const unavailable = !!(output?.expiredAt || output?.revokedAt);
  const delayed = r.state === 'queued' && Date.parse(r.availableAt) > now;
  const blocked = r.state === 'failed' || ['failed','unresolved','awaiting-approval','rejected'].includes(d?.state ?? '');
  const scheduled = d?.state === 'queued' && d.deliverNotBefore && Date.parse(d.deliverNotBefore) > now;
  const group = blocked ? 'blocked' : delayed || scheduled ? 'delayed'
    : r.state === 'queued' || d?.state === 'queued' ? 'waiting'
    : r.state === 'running' || d?.state === 'delivering' ? 'running' : 'finished';
  const reason = d?.state === 'unresolved' ? 'The provider may have accepted the file. Check with the provider before any further action.'
    : r.state === 'failed' ? 'Rendering failed. Check the inputs and worker.'
    : delayed ? 'Waiting for the retry delay.' : r.state === 'queued' ? 'Waiting for a worker slot.'
    : d?.state === 'awaiting-approval' ? 'Waiting for review.' : d?.state === 'failed' ? 'Delivery stopped. Check permissions and destination.'
    : scheduled ? 'Waiting for scheduled delivery.' : d?.state === 'queued' ? 'Waiting for dispatch.'
    : d?.state === 'delivering' ? 'Waiting for the provider.' : d?.state === 'delivered' ? 'Provider accepted the file.'
    : d?.state === 'rejected' ? 'Review declined.' : r.state === 'running' ? 'Rendering.'
    : r.state === 'cancelled' || d?.state === 'cancelled' ? 'Cancelled.' : unavailable ? 'Output access ended.' : 'Ready to download.';
  const phase = r.state === 'running' ? 1 : r.state === 'queued' ? 2 : 3;
  const distribution = d ? 1 + d.attempt * 10 + ['awaiting-approval','queued','delivering','failed','cancelled','rejected','unresolved','delivered'].indexOf(d.state) : 0;
  const sequence = (r.attempt * 4 + phase) * 1_000_000_000 + distribution * 1024
    + Math.min(255, reviewRevision) * 4 + Number(!!output?.revokedAt) * 2 + Number(!!output?.expiredAt && !d);
  const maker = view === 'maker';
  return {
    id: r.id, sequence, attempt: r.attempt, rendering: r.state, group, reason,
    review: review ?? (d?.approvalId ? 'unknown' : d ? 'not-required' : 'not-requested'),
    distribution: d?.state ?? 'not-sent', receipt: context.verifiedReceipt && d?.deliveredSha256 === output?.sha256 && !!d?.deliveredSha256 && d.state === 'delivered' ? 'confirmed' : 'unconfirmed',
    ...(view !== 'support' ? { ageSeconds: Math.max(0, Math.floor((now - Date.parse(r.createdAt)) / 1000)),
      maxAttempts: r.request.maxAttempts, availableAt: r.availableAt, scheduled: d?.deliverNotBefore,
      capabilities: { cancel: maker && ['queued','running'].includes(r.state), retry: runner && r.state === 'failed',
        deliver: maker && !!context.canDeliver && !unavailable && !!output && !d,
        retryDelivery: maker && !!context.canRetryDelivery && !unavailable && d?.state === 'failed',
        download: maker && !!output && !unavailable, revoke: maker && !!output && !unavailable } } : {}),
    ...(maker ? {
      correlationId: r.request.work!.correlationId, retryOf: r.retryOf, format: r.request.format, toolId: r.request.toolId,
      inputRevision: sha256Hex(canonicalJson({ toolId: r.request.toolId, inputs: r.request.inputs })),
      renditionRevision: sha256Hex(canonicalJson({ toolId: r.request.toolId, format: r.request.format,
        production: r.request.production ?? null, verification: r.request.verification ?? null })),
      result: output && !unavailable ? { scope: 'owner', retentionDays,
        eligibleForExpiryAt: retentionDays && r.finishedAt && !d ? new Date(Date.parse(r.finishedAt) + retentionDays * 86_400_000).toISOString() : null, href: '/api/v1/renders/' + r.id + '/output/default', sha256: output.sha256 } : null,
      destination: d?.destinationId, deliveryId: d?.id,
    } : {}),
  };
}

export function registerWorkHandoff(router: Pick<ReturnType<typeof createRouter>, 'add'>, deps: Dependencies) {
  const { store } = deps;
  const handle: Handler = async (req, res, ctx) => {
    const user = await deps.memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'Sign in to Work');
    const principal = 'user:' + user.id;
    const query = ctx.url.searchParams;
    const view = query.get('view') ?? 'maker';
    const actor = { userId: user.id, groups: user.groups, role: user.role as Role };
    const grants = await store.listGrants();
    const operator = ['owner','admin'].includes(user.role);
    const support = evaluate(actor, 'audit.export', ['*'], grants);
    const id = query.get('id') || undefined;
    if (!(view === 'maker' || (view === 'operator' && operator) || (view === 'support' && support && id && req.method === 'GET')))
      return sendError(res, 403, 'FORBIDDEN', 'This view is unavailable');
    const enabled = deps.runner && deps.enabled();
    const destinations = view === 'maker' ? [...deps.destinations.values()].filter(destination =>
      deps.configured(destination.id) && destinationAvailableTo(destination, actor, grants)) : [];
    const project = async (r: RenderRecord) => {
      if (view === 'maker') await deps.authorize(r);
      const delivery = r.output && await store.findDeliveryByIdempotency(r.principal, publicationKey(r.id));
      const d = delivery?.sourceRenderId === r.id ? delivery : undefined;
      const approval = d?.approvalId ? await store.getApproval(d.approvalId) : null;
      const target = d && deps.destinations.get(d.destinationId);
      const unchanged = !!target && destinationVersion(target) === d?.destinationVersion;
      const fact = workFact(r, view, deps.now().getTime(), deps.runner, {
        delivery: d, review: approval?.state, reviewRevision: approval?.revision, retentionDays: deps.retentionDays,
        canDeliver: destinations.some(destination => destination.formats.includes(r.request.format)),
        canRetryDelivery: unchanged && destinations.includes(target!) && (!d?.approvalId || approval?.state === 'approved'),
        // WebDAV reads the remote bytes back. Some other adapters simply echo the input digest.
        verifiedReceipt: unchanged && (target?.kind === 'webdav' || target?.kind === 'https'),
      });
      if (fact.capabilities?.retry && await store.findRenderByKey(r.principal, 'work-retry:' + r.id)) fact.capabilities.retry = false;
      return fact;
    };
    const info = { instance: deps.instance, durability: durability(store.storageKind), retentionDays: deps.retentionDays,
      delegation: enabled && view === 'maker' && evaluate(actor, 'export.server', ['*'], grants),
      operator, support, ...(view === 'operator' ? { concurrency: deps.concurrency } : {}) };
    try {
      if (req.method === 'POST' && !id) {
        if (view !== 'maker') return sendError(res, 403, 'FORBIDDEN', 'Use your own tray');
        const body = await readJson(req) as { correlationId?: unknown; request?: unknown } | null;
        const correlationId = body?.correlationId;
        if (typeof correlationId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(correlationId))
          return sendError(res, 400, 'INVALID_INPUT', 'Provide a local correlation ID');
        const request = parseRenderSpec(body?.request);
        if (request.callbackUrl) return sendError(res, 400, 'INVALID_INPUT', 'Callbacks are unavailable for Work handoffs');
        request.work = { correlationId };
        const key = 'work:' + correlationId;
        const existing = await store.findRenderByKey(principal, key);
        if (existing && existing.requestHash !== newRender(principal, request, key).requestHash)
          return sendError(res, 409, 'IDEMPOTENCY_KEY_REUSED', 'This ID belongs to a different request');
        if (!existing && !enabled) return sendError(res, 503, 'DELEGATION_PAUSED', 'New delegation is paused');
        const saved = existing ? { record: existing, reused: true } : await deps.durable.submit(principal, request, key);
        return sendJson(res, saved.reused ? 200 : 202, { ...info, job: await project(saved.record) });
      }
      const offset = Number(query.get('offset') ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return sendError(res, 400, 'INVALID_INPUT', 'Invalid offset');
      const correlation = query.get('correlationId');
      const byKey = correlation && view === 'maker' && !id ? await store.findRenderByKey(principal, 'work:' + correlation) : null;
      const rows = correlation ? (byKey?.request.work ? [byKey] : []) : await store.workRenders(view === 'maker' ? principal : undefined, id, offset);
      const old = rows[0];
      if ((id || correlation) && !old) return sendError(res, 404, 'NOT_FOUND', 'No matching job');
      if (req.method === 'POST' && old && id && old.id === id) {
        if (query.get('action') === 'revoke' && view === 'maker' && old.output) {
          const changed = await store.revokeWorkOutput(id, principal, deps.now().toISOString());
          if (changed) await deps.audit(principal, 'render.output.revoke', id);
          else if (!(await store.getRender(id, principal))?.output?.revokedAt)
            return sendError(res, 409, 'OUTPUT_UNAVAILABLE', 'No output to revoke');
          return sendJson(res, 200, { revoked: true });
        }
        if (query.get('action') !== 'retry' || old.state !== 'failed')
          return sendError(res, 409, 'NOT_RETRYABLE', 'Only failed items can be retried');
        const saved = await deps.durable.submit(old.principal, old.request, 'work-retry:' + id, id);
        if (view === 'operator' && !saved.reused) await deps.audit(principal, 'render.operator.retry', id);
        return sendJson(res, saved.reused ? 200 : 202, { ...info, job: await project(saved.record) });
      }
      const jobs = [];
      for (const row of rows) {
        try { jobs.push(await project(row)); }
        catch (e) {
          if (id || correlation || !(e instanceof RenderResourceError && e.status === 403)) throw e;
        }
      }
      return sendJson(res, 200, { ...info, jobs, nextOffset: rows.length === 50 ? offset + 50 : null });
    } catch (e) {
      if (e instanceof RenderResourceError) return sendError(res, e.status, e.code, view === 'maker' ? e.message : 'Unable to retry this item');
      throw e;
    }
  };
  router.add('GET', '/api/v1/work-renders', handle);
  router.add('POST', '/api/v1/work-renders', handle);
}
