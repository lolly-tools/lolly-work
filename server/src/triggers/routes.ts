// SPDX-License-Identifier: MPL-2.0
import type { IncomingMessage, ServerResponse } from 'node:http';
import { JSON_BODY_CONTROL_BYTES, JSON_BODY_MEDIUM_BYTES } from '../api/body-limits.ts';
import { readJson, readRaw, sendError, sendJson, type createRouter } from '../api/router.ts';
import { parseBoundedJson } from '../lib/safe-json.ts';
import { openSecret, randomId, sealSecret, secretFingerprint, sha256Hex } from '../lib/crypto.ts';
import { batchWire, newRenderBatch, parseBatchBinding, parseRenderBatchSpec, rowsFromBinding } from '../renders/batch.ts';
import { parseRenderSpec, renderWire } from '../renders/request.ts';
import type { DurableRenders } from '../renders/routes.ts';
import { RenderResourceError, type RenderBatchRecord, type RenderSpec } from '../renders/types.ts';
import type { Store, UserRecord } from '../store/types.ts';
import type { CampaignService } from '../campaigns/routes.ts';
import { TRIGGER_ACTION_KINDS, type InboundTriggerRecord, type TriggerActionKind } from './types.ts';
import {
  DEFAULT_REPLAY_WINDOW_SEC,
  MAX_REPLAY_WINDOW_SEC,
  MIN_REPLAY_WINDOW_SEC,
  verifyTriggerRequest,
} from './verify.ts';

export interface TriggerRoutesDeps {
  store: Store;
  masterSecret: string;
  requireAdmin: (req: IncomingMessage, res: ServerResponse) => Promise<UserRecord | null>;
  verifyBoundPrincipal: (principal: string, actor: UserRecord) => Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }>;
  authorizePrincipalRender: (principal: string, request: RenderSpec) => Promise<void>;
  validatePrincipalRender: (principal: string, request: RenderSpec) => Promise<void>;
  resolveBindingForPrincipal: (principal: string, request: RenderSpec, binding: ReturnType<typeof parseBatchBinding>) => Promise<Record<string, unknown>[]>;
  chargeRenders?: (principal: string, count: number) => Promise<(() => Promise<void>) | undefined>;
  kickRenders?: () => void;
  durableRenders: DurableRenders;
  campaigns: CampaignService;
  audit: (principal: string, action: string, subject: string, facts: Record<string, unknown>) => Promise<void>;
  now?: () => Date;
}

function triggerWire(t: InboundTriggerRecord): Record<string, unknown> {
  return {
    id: t.id,
    label: t.label,
    principal: t.principal,
    actionKind: t.actionKind,
    actionSpec: t.actionSpec,
    secretFingerprint: t.secretFingerprint,
    replayWindowSec: t.replayWindowSec,
    enabled: t.enabled,
    createdBy: t.createdBy,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    lastFiredAt: t.lastFiredAt ?? null,
    urlPath: `/api/v1/triggers/${t.id}`,
  };
}

function sealTriggerSecret(id: string, plain: string, masterSecret: string): Uint8Array {
  return new Uint8Array(sealSecret(plain, masterSecret, `lw/trigger:${id}`));
}

function openTriggerSecret(id: string, sealed: Uint8Array, masterSecret: string): string {
  return openSecret(sealed, masterSecret, `lw/trigger:${id}`);
}

export function registerTriggerRoutes(
  router: Pick<ReturnType<typeof createRouter>, 'add'>,
  deps: TriggerRoutesDeps,
): void {
  const nowDate = () => (deps.now ? deps.now() : new Date());
  const nowIso = () => nowDate().toISOString();

  router.add('POST', '/api/v1/triggers', async (req, res) => {
    const actor = await deps.requireAdmin(req, res);
    if (!actor) return;
    const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
    }

    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 120) : '';
    if (!label) return sendError(res, 400, 'INVALID_INPUT', 'label is required');

    const actionKind = body.actionKind as TriggerActionKind;
    if (!TRIGGER_ACTION_KINDS.includes(actionKind)) {
      return sendError(res, 400, 'INVALID_INPUT', `actionKind must be one of: ${TRIGGER_ACTION_KINDS.join(', ')}`);
    }

    const actionSpec = body.actionSpec;
    if (!actionSpec || typeof actionSpec !== 'object' || Array.isArray(actionSpec)) {
      return sendError(res, 400, 'INVALID_INPUT', 'actionSpec must be an object');
    }
    const specObj = actionSpec as Record<string, unknown>;
    if (actionKind === 'campaign-edition' && (typeof specObj.campaignId !== 'string' || !specObj.campaignId.trim())) {
      return sendError(res, 400, 'INVALID_INPUT', 'campaign-edition trigger requires actionSpec.campaignId');
    }
    if ((actionKind === 'render' || actionKind === 'render-batch') && (typeof specObj.toolId !== 'string' || typeof specObj.format !== 'string')) {
      return sendError(res, 400, 'INVALID_INPUT', `${actionKind} trigger requires actionSpec.toolId and actionSpec.format`);
    }

    const principal = typeof body.principal === 'string' && body.principal.trim()
      ? body.principal.trim()
      : `user:${actor.id}`;

    const principalVerdict = await deps.verifyBoundPrincipal(principal, actor);
    if (!principalVerdict.ok) {
      return sendError(res, principalVerdict.status, principalVerdict.code, principalVerdict.message);
    }

    let replayWindowSec = DEFAULT_REPLAY_WINDOW_SEC;
    if (body.replayWindowSec !== undefined) {
      const rw = Number(body.replayWindowSec);
      if (!Number.isInteger(rw) || rw < MIN_REPLAY_WINDOW_SEC || rw > MAX_REPLAY_WINDOW_SEC) {
        return sendError(res, 400, 'INVALID_INPUT', `replayWindowSec must be an integer from ${MIN_REPLAY_WINDOW_SEC} to ${MAX_REPLAY_WINDOW_SEC}`);
      }
      replayWindowSec = rw;
    }

    const enabled = body.enabled !== false;
    const id = `trg_${randomId(12)}`;
    const secret = `whsec_${randomId(24)}`;
    const at = nowIso();
    const record: InboundTriggerRecord = {
      id,
      label,
      principal,
      actionKind,
      actionSpec: structuredClone(specObj),
      secretCiphertext: sealTriggerSecret(id, secret, deps.masterSecret),
      secretFingerprint: secretFingerprint(secret),
      replayWindowSec,
      enabled,
      createdBy: actor.id,
      createdAt: at,
      updatedAt: at,
    };

    await deps.store.putInboundTrigger(record);
    await deps.audit(`user:${actor.id}`, 'trigger.created', `trigger:${id}`, {
      triggerId: id,
      actionKind,
      boundPrincipalKind: principal.startsWith('service:') ? 'service' : 'user',
      replayWindowSec,
      secretFingerprint: record.secretFingerprint,
    });

    sendJson(res, 201, { trigger: triggerWire(record), secret }, {
      location: `/api/v1/triggers/${id}`,
      'cache-control': 'private, no-store',
    });
  });

  router.add('GET', '/api/v1/triggers', async (req, res) => {
    const actor = await deps.requireAdmin(req, res);
    if (!actor) return;
    const list = await deps.store.listInboundTriggers(actor.role === 'owner' ? undefined : `user:${actor.id}`);
    sendJson(res, 200, { triggers: list.map(triggerWire) });
  }, { delivery: 'person-private' });

  router.add('GET', '/api/v1/triggers/:id', async (req, res, ctx) => {
    const actor = await deps.requireAdmin(req, res);
    if (!actor) return;
    const found = await deps.store.getInboundTrigger(ctx.params.id!);
    if (!found || (actor.role !== 'owner' && found.principal !== `user:${actor.id}`)) {
      return sendError(res, 404, 'NOT_FOUND', 'trigger not found');
    }
    sendJson(res, 200, { trigger: triggerWire(found) });
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/triggers/:id/rotate-secret', async (req, res, ctx) => {
    const actor = await deps.requireAdmin(req, res);
    if (!actor) return;
    await readJson(req, JSON_BODY_CONTROL_BYTES);
    const found = await deps.store.getInboundTrigger(ctx.params.id!);
    if (!found || (actor.role !== 'owner' && found.principal !== `user:${actor.id}`)) {
      return sendError(res, 404, 'NOT_FOUND', 'trigger not found');
    }
    const secret = `whsec_${randomId(24)}`;
    const at = nowIso();
    const updated: InboundTriggerRecord = {
      ...found,
      secretCiphertext: sealTriggerSecret(found.id, secret, deps.masterSecret),
      secretFingerprint: secretFingerprint(secret),
      updatedAt: at,
    };
    await deps.store.putInboundTrigger(updated);
    await deps.audit(`user:${actor.id}`, 'trigger.secret.rotated', `trigger:${found.id}`, {
      triggerId: found.id,
      secretFingerprint: updated.secretFingerprint,
    });
    sendJson(res, 200, { trigger: triggerWire(updated), secret }, { 'cache-control': 'private, no-store' });
  });

  router.add('DELETE', '/api/v1/triggers/:id', async (req, res, ctx) => {
    const actor = await deps.requireAdmin(req, res);
    if (!actor) return;
    const found = await deps.store.getInboundTrigger(ctx.params.id!);
    if (!found || (actor.role !== 'owner' && found.principal !== `user:${actor.id}`)) {
      return sendError(res, 404, 'NOT_FOUND', 'trigger not found');
    }
    await deps.store.deleteInboundTrigger(found.id);
    await deps.audit(`user:${actor.id}`, 'trigger.deleted', `trigger:${found.id}`, {
      triggerId: found.id,
      actionKind: found.actionKind,
    });
    sendJson(res, 200, { deleted: true, id: found.id }, { 'cache-control': 'private, no-store' });
  });

  router.add('POST', '/api/v1/triggers/:id', async (req, res, ctx) => {
    const rawBody = await readRaw(req, JSON_BODY_MEDIUM_BYTES);
    const trigger = await deps.store.getInboundTrigger(ctx.params.id!);
    if (!trigger) {
      return sendError(res, 404, 'NOT_FOUND', 'trigger not found');
    }
    if (!trigger.enabled) {
      return sendError(res, 403, 'TRIGGER_DISABLED', 'this inbound trigger is disabled');
    }

    let secret: string;
    try {
      secret = openTriggerSecret(trigger.id, trigger.secretCiphertext, deps.masterSecret);
    } catch {
      return sendError(res, 503, 'TRIGGER_SECRET_UNAVAILABLE', 'trigger signing secret could not be unsealed');
    }

    const currentMs = nowDate().getTime();
    const verified = verifyTriggerRequest({
      headers: req.headers,
      rawBody,
      secret,
      replayWindowSec: trigger.replayWindowSec,
      nowMs: currentMs,
    });
    if (!verified.ok) {
      return sendError(res, 401, verified.code, verified.message);
    }

    const receivedIso = new Date(currentMs).toISOString();
    const acceptedNonce = await deps.store.recordTriggerNonce(
      trigger.id,
      verified.nonce,
      receivedIso,
      verified.expiresAt,
    );
    if (!acceptedNonce) {
      return sendError(res, 409, 'TRIGGER_REPLAY', 'webhook delivery nonce has already been processed');
    }

    let payload: Record<string, unknown> = {};
    if (rawBody.byteLength > 0) {
      try {
        const parsed = parseBoundedJson(rawBody.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return sendError(res, 400, 'INVALID_INPUT', 'webhook body must be a JSON object or empty');
        }
        payload = parsed as Record<string, unknown>;
      } catch {
        return sendError(res, 400, 'INVALID_INPUT', 'webhook body is not valid JSON');
      }
    }

    try {
      let targetId: string;
      let responseDetail: Record<string, unknown>;

      if (trigger.actionKind === 'render') {
        const baseInputs = trigger.actionSpec.inputs && typeof trigger.actionSpec.inputs === 'object' && !Array.isArray(trigger.actionSpec.inputs)
          ? (trigger.actionSpec.inputs as Record<string, unknown>)
          : {};
        const payloadInputs = payload.inputs && typeof payload.inputs === 'object' && !Array.isArray(payload.inputs)
          ? (payload.inputs as Record<string, unknown>)
          : {};
        const spec = parseRenderSpec({
          toolId: trigger.actionSpec.toolId,
          format: trigger.actionSpec.format,
          inputs: { ...baseInputs, ...payloadInputs },
        });
        const submitted = await deps.durableRenders.submit(trigger.principal, spec);
        targetId = submitted.record.id;
        responseDetail = { render: renderWire(submitted.record) };
      } else if (trigger.actionKind === 'render-batch') {
        if (!deps.kickRenders) {
          return sendError(res, 503, 'RENDER_RUNNER_UNAVAILABLE', 'durable batches require the long-lived server');
        }
        const merged = {
          toolId: trigger.actionSpec.toolId,
          format: trigger.actionSpec.format,
          ...(trigger.actionSpec.inputs ? { inputs: trigger.actionSpec.inputs } : {}),
          ...(trigger.actionSpec.bind !== undefined ? { bind: trigger.actionSpec.bind } : {}),
          ...(trigger.actionSpec.rows !== undefined ? { rows: trigger.actionSpec.rows } : {}),
          ...(payload.rows !== undefined ? { rows: payload.rows } : {}),
          ...(payload.bind !== undefined ? { bind: payload.bind } : {}),
        } as Record<string, unknown>;

        let batchSpec;
        if (merged.bind !== undefined) {
          const { bind, rows: _ignored, ...base } = merged;
          const binding = parseBatchBinding(bind);
          const reqSpec = parseRenderSpec(base);
          await deps.authorizePrincipalRender(trigger.principal, reqSpec);
          const resolvedRows = await deps.resolveBindingForPrincipal(trigger.principal, reqSpec, binding);
          batchSpec = parseRenderBatchSpec({ ...base, bind: binding, rows: rowsFromBinding(resolvedRows, binding.keyField) });
        } else {
          batchSpec = parseRenderBatchSpec(merged);
          await deps.authorizePrincipalRender(trigger.principal, batchSpec);
        }

        for (const row of batchSpec.rows) {
          await deps.validatePrincipalRender(trigger.principal, {
            ...batchSpec,
            inputs: { ...batchSpec.inputs, ...row.inputs },
          });
        }
        const batch: RenderBatchRecord = newRenderBatch(trigger.principal, batchSpec);
        const giveBack = await deps.chargeRenders?.(trigger.principal, batch.rows.length);
        let saved: { record: RenderBatchRecord; reused: boolean };
        try {
          saved = await deps.store.insertRenderBatch(batch);
        } catch (err) {
          await giveBack?.();
          throw err;
        }
        if (saved.reused) await giveBack?.();
        deps.kickRenders();
        targetId = saved.record.id;
        responseDetail = { batch: batchWire(saved.record) };
      } else {
        const campaignId = String(trigger.actionSpec.campaignId);
        const editionSpec: Record<string, unknown> = {
          ...(trigger.actionSpec.edition && typeof trigger.actionSpec.edition === 'object' && !Array.isArray(trigger.actionSpec.edition)
            ? (trigger.actionSpec.edition as Record<string, unknown>)
            : {}),
          ...(payload.label !== undefined ? { label: payload.label } : {}),
          ...(payload.inputs !== undefined ? { inputs: payload.inputs } : {}),
          ...(payload.overrides !== undefined ? { overrides: payload.overrides } : {}),
          ...(payload.cells !== undefined ? { cells: payload.cells } : {}),
          ...(payload.bind !== undefined ? { bind: payload.bind } : {}),
        };
        const created = await deps.campaigns.createEditionForPrincipal(trigger.principal, campaignId, editionSpec);
        targetId = created.edition.id;
        responseDetail = {
          campaignId: created.campaign.id,
          editionId: created.edition.id,
          editionNumber: created.edition.editionNumber,
        };
      }

      await deps.store.touchInboundTrigger(trigger.id, receivedIso);
      await deps.audit(trigger.principal, 'trigger.fired', `trigger:${trigger.id}`, {
        triggerId: trigger.id,
        actionKind: trigger.actionKind,
        targetId,
        payloadSha256: sha256Hex(rawBody),
        secretFingerprint: trigger.secretFingerprint,
      });

      sendJson(res, 202, {
        ok: true,
        triggerId: trigger.id,
        actionKind: trigger.actionKind,
        targetId,
        ...responseDetail,
      }, { 'cache-control': 'private, no-store' });
    } catch (err) {
      if (err instanceof RenderResourceError) {
        return sendError(res, err.status, err.code, err.message, err.detail);
      }
      const typed = err as { status?: number; code?: string; message?: string };
      if (typeof typed.status === 'number' && typeof typed.code === 'string') {
        return sendError(res, typed.status, typed.code, typed.message ?? 'trigger execution failed');
      }
      throw err;
    }
  });
}
