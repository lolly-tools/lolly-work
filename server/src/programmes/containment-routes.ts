// SPDX-License-Identifier: MPL-2.0
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendError, sendJson, type createRouter } from '../api/router.ts';
import { canonicalJson, hmac, sameString } from '../lib/crypto.ts';
import type { UserRecord } from '../store/types.ts';
import { PROGRAMME_ID } from './types.ts';
import { authority, visibleReceipt, changeContainment, previewContainment, ReviewError, type Context } from './containment.ts';
import type { HoldScope, IncidentReceipt } from './hold.ts';

function target(raw: unknown): HoldScope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ReviewError(400, 'Choose a relationship.');
  const { programmeId, companyId, userId } = raw as Record<string, unknown>;
  if (Object.keys(raw).some(k => !['programmeId', 'companyId', 'userId'].includes(k))
    || typeof programmeId !== 'string' || !PROGRAMME_ID.test(programmeId)
    || (companyId !== undefined && (typeof companyId !== 'string' || !PROGRAMME_ID.test(companyId)))
    || (userId !== undefined && (typeof userId !== 'string' || !userId || companyId !== undefined))) {
    throw new ReviewError(400, 'Choose one exact relationship. A domain is for review only.');
  }
  return { programmeId, ...(companyId ? { companyId } : {}), ...(userId ? { userId } : {}) };
}

export function registerContainmentRoutes(router: ReturnType<typeof createRouter>, deps: Context & {
  session(req: IncomingMessage): Promise<UserRecord | null>;
  secret: string;
  recent(req: IncomingMessage): boolean;
}) {
  const base = '/api/v1/partner-containment';
  const respond = async (req: IncomingMessage, res: ServerResponse, work: (actor: UserRecord) => Promise<unknown>) => {
    try {
      const actor = await deps.session(req);
      if (!actor) return sendError(res, 401, 'UNAUTHORIZED', 'Use a signed-in administrator session.');
      sendJson(res, 200, await work(actor), { 'cache-control': 'no-store' });
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      sendError(res, error.status, error.status === 401 ? 'REAUTH_REQUIRED' : error.status === 409 ? 'REVIEW_REQUIRED' : error.status === 403 ? 'FORBIDDEN' : 'INVALID_TARGET', error.message);
    }
  };
  const proof = (user: UserRecord, scope: HoldScope, version: string, expires: number) =>
    hmac(canonicalJson(['partner-review', deps.instance, user.id, user.sessionEpoch, scope, version, expires]), deps.secret);

  router.add('GET', base, (req, res) => respond(req, res, async actor => {
    const grants = await deps.store.listGrants();
    if (!(await deps.store.listProgrammes()).some(p => authority(actor, p.id, grants).read)) {
      throw new ReviewError(403, 'Programme management required.');
    }
    const history = await deps.store.containmentHistory();
    const latest = new Map(history.filter(r => authority(actor, r.scope.programmeId, grants).read).map(r => [r.incident, visibleReceipt(r, actor, grants)]));
    return { receipts: [...latest.values()].reverse() };
  }), { delivery: 'person-private' });

  router.add('GET', base + '/preview', (req, res, ctx) => respond(req, res, async actor => {
    if (new Set(ctx.url.searchParams.keys()).size !== ctx.url.searchParams.size) throw new ReviewError(400, 'Choose a single scope.');
    const scope = target(Object.fromEntries(ctx.url.searchParams));
    const impact = await previewContainment(deps, actor, scope);
    const expires = Date.now() + 300_000;
    return { ...impact, expires, proof: proof(actor, scope, impact.version, expires) };
  }), { delivery: 'person-private' });

  router.add('POST', base + '/commit', (req, res) => respond(req, res, async actor => {
    const body = await readJson(req) as Record<string, unknown> | null;
    const scope = target(body?.scope);
    if (!authority(actor, scope.programmeId, await deps.store.listGrants()).change) {
      throw new ReviewError(403, 'Containment permission required.');
    }
    const { action, version, key, reason, reviewOwner, expires, proof: signature } = body!;
    if (typeof action !== 'string' || !['hold', 'lift', 'verify', 'retry'].includes(action)
      || typeof key !== 'string' || !/^[\w-]{8,128}$/.test(key)
      || typeof reason !== 'string' || !reason.trim() || reason.length > 500
      || typeof reviewOwner !== 'string' || !reviewOwner.trim() || reviewOwner.length > 128) {
      throw new ReviewError(400, 'Provide an action, unique request key, reason and review owner.');
    }
    if (typeof version !== 'string' || typeof expires !== 'number' || typeof signature !== 'string'
      || !sameString(proof(actor, scope, version, expires), signature)) {
      throw new ReviewError(409, 'Review this exact scope before confirming.');
    }
    if (!deps.recent(req)) throw new ReviewError(401, 'Sign in again before changing partner access.');
    const receipt = await changeContainment(deps, actor.id, scope, {
      key, action: action as IncidentReceipt['action'], version, reason: reason.trim(), reviewOwner: reviewOwner.trim(), expires,
    }, () => deps.session(req));
    return visibleReceipt(receipt, actor, await deps.store.listGrants());
  }));
}
