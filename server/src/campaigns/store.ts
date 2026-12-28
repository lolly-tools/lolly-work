// SPDX-License-Identifier: MPL-2.0
import { inTransaction, type RenderDatabase } from '../renders/batch-postgres.ts';
import type {
  CampaignCellEditorial,
  CampaignCellRecord,
  CampaignCellScheduleStatus,
  CampaignEditionRecord,
  CampaignRecord,
  CampaignSliceApprovalRecord,
} from './types.ts';
import type { InboundTriggerRecord } from '../triggers/types.ts';

export interface CampaignEditionWrite {
  campaign: CampaignRecord;
  edition: CampaignEditionRecord;
  cells: CampaignCellRecord[];
  sliceApprovals: CampaignSliceApprovalRecord[];
}

export interface CampaignAndTriggerStore {
  putCampaign(campaign: CampaignRecord): Promise<void>;
  getCampaign(id: string, principal?: string): Promise<CampaignRecord | null>;
  listCampaigns(principal?: string): Promise<CampaignRecord[]>;
  rotateCampaignCalendarRev(id: string, principal: string | undefined, updatedAt: string): Promise<CampaignRecord | null>;

  commitCampaignEdition(write: CampaignEditionWrite): Promise<{ edition: CampaignEditionRecord; reusedIdempotency: boolean }>;
  syncCampaignCoordination(write: CampaignEditionWrite): Promise<void>;
  getCampaignEdition(campaignId: string, editionIdOrNumber: string | number, principal?: string): Promise<CampaignEditionRecord | null>;
  listCampaignEditions(campaignId: string, principal?: string): Promise<CampaignEditionRecord[]>;
  findCampaignEditionByIdempotency(campaignId: string, key: string): Promise<CampaignEditionRecord | null>;

  listCampaignCells(editionId: string): Promise<CampaignCellRecord[]>;
  getCampaignCell(editionId: string, cellKey: string): Promise<CampaignCellRecord | null>;
  putCampaignCell(cell: CampaignCellRecord): Promise<void>;

  putCampaignSliceApproval(approval: CampaignSliceApprovalRecord): Promise<void>;
  getCampaignSliceApproval(editionId: string, sliceKey: string): Promise<CampaignSliceApprovalRecord | null>;
  findCampaignSliceApprovalByApprovalId(approvalId: string): Promise<CampaignSliceApprovalRecord | null>;
  listCampaignSliceApprovals(editionId: string): Promise<CampaignSliceApprovalRecord[]>;
  /** The slice records of every edition of a campaign. */
  listSliceApprovalsOfCampaign(campaignId: string): Promise<CampaignSliceApprovalRecord[]>;

  putInboundTrigger(trigger: InboundTriggerRecord): Promise<void>;
  getInboundTrigger(id: string): Promise<InboundTriggerRecord | null>;
  listInboundTriggers(principal?: string): Promise<InboundTriggerRecord[]>;
  deleteInboundTrigger(id: string): Promise<boolean>;
  touchInboundTrigger(id: string, firedAt: string): Promise<void>;
  recordTriggerNonce(triggerId: string, nonce: string, receivedAt: string, expiresAt: string): Promise<boolean>;
}

function normalizeStoredCell(cell: CampaignCellRecord): CampaignCellRecord {
  const cloned = structuredClone(cell);
  return {
    ...cloned,
    editorial: cloned.editorial ? structuredClone(cloned.editorial) : {},
    scheduleStatus: cloned.scheduleStatus ?? 'planned',
    updatedAt: cloned.updatedAt ?? cloned.createdAt,
  };
}

function cloneTrigger(record: InboundTriggerRecord): InboundTriggerRecord {
  return {
    ...structuredClone(record),
    secretCiphertext: new Uint8Array(record.secretCiphertext),
  };
}

export function createMemoryCampaignAndTriggerStore(): CampaignAndTriggerStore {
  const campaigns = new Map<string, CampaignRecord>();
  const editions = new Map<string, CampaignEditionRecord>();
  const cellsByEdition = new Map<string, CampaignCellRecord[]>();
  const sliceApprovals = new Map<string, CampaignSliceApprovalRecord>();
  const triggers = new Map<string, InboundTriggerRecord>();
  const replays = new Map<string, { triggerId: string; nonce: string; receivedAt: string; expiresAt: string }>();

  const sliceMapKey = (editionId: string, sliceKey: string) => `${editionId}::${sliceKey}`;
  const replayKey = (triggerId: string, nonce: string) => `${triggerId}::${nonce}`;

  return {
    async putCampaign(campaign) {
      campaigns.set(campaign.id, structuredClone(campaign));
    },
    async getCampaign(id, principal) {
      const found = campaigns.get(id);
      if (!found) return null;
      if (principal !== undefined && found.principal !== principal) return null;
      return structuredClone(found);
    },
    async listCampaigns(principal) {
      return [...campaigns.values()]
        .filter((c) => principal === undefined || c.principal === principal)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map((c) => structuredClone(c));
    },
    async rotateCampaignCalendarRev(id, principal, updatedAt) {
      const found = campaigns.get(id);
      if (!found || (principal !== undefined && found.principal !== principal)) return null;
      const next: CampaignRecord = { ...found, calendarRev: found.calendarRev + 1, updatedAt };
      campaigns.set(id, structuredClone(next));
      return structuredClone(next);
    },

    async commitCampaignEdition(write) {
      if (write.edition.idempotencyKey) {
        const existing = [...editions.values()].find(
          (e) => e.campaignId === write.edition.campaignId && e.idempotencyKey === write.edition.idempotencyKey,
        );
        if (existing) return { edition: structuredClone(existing), reusedIdempotency: true };
      }
      campaigns.set(write.campaign.id, structuredClone(write.campaign));
      editions.set(write.edition.id, structuredClone(write.edition));
      cellsByEdition.set(
        write.edition.id,
        [...write.cells].sort((a, b) => a.cellKey.localeCompare(b.cellKey)).map(normalizeStoredCell),
      );
      for (const sa of write.sliceApprovals) {
        sliceApprovals.set(sliceMapKey(sa.editionId, sa.sliceKey), structuredClone(sa));
      }
      return { edition: structuredClone(write.edition), reusedIdempotency: false };
    },
    async syncCampaignCoordination(write) {
      campaigns.set(write.campaign.id, structuredClone(write.campaign));
      editions.set(write.edition.id, structuredClone(write.edition));
      cellsByEdition.set(
        write.edition.id,
        [...write.cells].sort((a, b) => a.cellKey.localeCompare(b.cellKey)).map(normalizeStoredCell),
      );
      for (const [k, sa] of sliceApprovals.entries()) {
        if (sa.editionId === write.edition.id) sliceApprovals.delete(k);
      }
      for (const sa of write.sliceApprovals) {
        sliceApprovals.set(sliceMapKey(sa.editionId, sa.sliceKey), structuredClone(sa));
      }
    },
    async getCampaignEdition(campaignId, editionIdOrNumber, principal) {
      const asNum = typeof editionIdOrNumber === 'number'
        ? editionIdOrNumber
        : /^\d+$/.test(editionIdOrNumber) ? Number(editionIdOrNumber) : null;
      for (const e of editions.values()) {
        if (e.campaignId !== campaignId) continue;
        if (principal !== undefined && e.principal !== principal) continue;
        if (e.id === editionIdOrNumber || (asNum !== null && e.editionNumber === asNum)) {
          return structuredClone(e);
        }
      }
      return null;
    },
    async listCampaignEditions(campaignId, principal) {
      return [...editions.values()]
        .filter((e) => e.campaignId === campaignId && (principal === undefined || e.principal === principal))
        .sort((a, b) => b.editionNumber - a.editionNumber)
        .map((e) => structuredClone(e));
    },
    async findCampaignEditionByIdempotency(campaignId, key) {
      const found = [...editions.values()].find((e) => e.campaignId === campaignId && e.idempotencyKey === key);
      return found ? structuredClone(found) : null;
    },

    async listCampaignCells(editionId) {
      return (cellsByEdition.get(editionId) ?? []).map(normalizeStoredCell);
    },
    async getCampaignCell(editionId, cellKey) {
      const found = (cellsByEdition.get(editionId) ?? []).find((c) => c.cellKey === cellKey);
      return found ? normalizeStoredCell(found) : null;
    },
    async putCampaignCell(cell) {
      const normalized = normalizeStoredCell(cell);
      const list = [...(cellsByEdition.get(normalized.editionId) ?? [])];
      const idx = list.findIndex((c) => c.cellKey === normalized.cellKey);
      if (idx >= 0) list[idx] = normalized;
      else list.push(normalized);
      list.sort((a, b) => a.cellKey.localeCompare(b.cellKey));
      cellsByEdition.set(normalized.editionId, list);
    },

    async putCampaignSliceApproval(approval) {
      sliceApprovals.set(sliceMapKey(approval.editionId, approval.sliceKey), structuredClone(approval));
    },
    async getCampaignSliceApproval(editionId, sliceKey) {
      const found = sliceApprovals.get(sliceMapKey(editionId, sliceKey));
      return found ? structuredClone(found) : null;
    },
    async findCampaignSliceApprovalByApprovalId(approvalId) {
      // The newest, as Postgres orders them: an open request carried into a new
      // edition is settled there.
      let newest: CampaignSliceApprovalRecord | null = null;
      for (const sa of sliceApprovals.values()) {
        if (sa.approvalId === approvalId && (!newest || sa.updatedAt >= newest.updatedAt)) newest = sa;
      }
      return newest ? structuredClone(newest) : null;
    },
    async listCampaignSliceApprovals(editionId) {
      return [...sliceApprovals.values()]
        .filter((sa) => sa.editionId === editionId)
        .sort((a, b) => a.sliceKey.localeCompare(b.sliceKey))
        .map((sa) => structuredClone(sa));
    },
    async listSliceApprovalsOfCampaign(campaignId) {
      return [...sliceApprovals.values()]
        .filter((sa) => sa.campaignId === campaignId)
        .sort((a, b) => a.sliceKey.localeCompare(b.sliceKey))
        .map((sa) => structuredClone(sa));
    },

    async putInboundTrigger(trigger) {
      triggers.set(trigger.id, cloneTrigger(trigger));
    },
    async getInboundTrigger(id) {
      const found = triggers.get(id);
      return found ? cloneTrigger(found) : null;
    },
    async listInboundTriggers(principal) {
      return [...triggers.values()]
        .filter((t) => principal === undefined || t.principal === principal)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map(cloneTrigger);
    },
    async deleteInboundTrigger(id) {
      const existed = triggers.delete(id);
      if (existed) {
        for (const [k, r] of replays.entries()) {
          if (r.triggerId === id) replays.delete(k);
        }
      }
      return existed;
    },
    async touchInboundTrigger(id, firedAt) {
      const found = triggers.get(id);
      if (found) triggers.set(id, { ...found, lastFiredAt: firedAt, updatedAt: firedAt });
    },
    async recordTriggerNonce(triggerId, nonce, receivedAt, expiresAt) {
      const nowMs = Date.parse(receivedAt);
      for (const [k, r] of replays.entries()) {
        if (Date.parse(r.expiresAt) <= nowMs) replays.delete(k);
      }
      const key = replayKey(triggerId, nonce);
      if (replays.has(key)) return false;
      replays.set(key, { triggerId, nonce, receivedAt, expiresAt });
      return true;
    },
  };
}

const iso = (value: unknown): string => new Date(value as string).toISOString();

function campaignFromRow(r: Record<string, unknown>): CampaignRecord {
  return {
    id: r.id as string,
    principal: r.principal as string,
    name: r.name as string,
    ...(r.description !== null && r.description !== undefined ? { description: r.description as string } : {}),
    ...(r.slug !== null && r.slug !== undefined ? { slug: r.slug as string } : {}),
    calendarRev: Number(r.calendar_rev ?? 1),
    latestEdition: Number(r.latest_edition ?? 0),
    spec: (r.spec as CampaignRecord['spec']) ?? {},
    ...(r.target_at ? { targetAt: iso(r.target_at) } : {}),
    ...(r.publish_at ? { publishAt: iso(r.publish_at) } : {}),
    createdBy: r.created_by as string,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function editionFromRow(r: Record<string, unknown>): CampaignEditionRecord {
  return {
    id: r.id as string,
    campaignId: r.campaign_id as string,
    principal: r.principal as string,
    editionNumber: Number(r.edition_number),
    ...(r.parent_edition_id ? { parentEditionId: r.parent_edition_id as string } : {}),
    ...(r.label !== null && r.label !== undefined ? { label: r.label as string } : {}),
    spec: (r.spec as CampaignEditionRecord['spec']) ?? {},
    sourceSnapshots: (r.source_snapshots as CampaignEditionRecord['sourceSnapshots']) ?? [],
    ...(r.cmp_brief ? { cmpBrief: r.cmp_brief as NonNullable<CampaignEditionRecord['cmpBrief']> } : {}),
    ...(r.target_at ? { targetAt: iso(r.target_at) } : {}),
    ...(r.publish_at ? { publishAt: iso(r.publish_at) } : {}),
    ...(r.idempotency_key ? { idempotencyKey: r.idempotency_key as string } : {}),
    createdBy: r.created_by as string,
    createdAt: iso(r.created_at),
  };
}

function cellFromRow(r: Record<string, unknown>): CampaignCellRecord {
  const createdAt = iso(r.created_at);
  const rawUpdated = r.updated_at ? iso(r.updated_at) : createdAt;
  const updatedAt = rawUpdated === '1970-01-01T00:00:00.000Z' ? createdAt : rawUpdated;
  return {
    id: r.id as string,
    campaignId: r.campaign_id as string,
    editionId: r.edition_id as string,
    cellKey: r.cell_key as string,
    coordinates: (r.coordinates as Record<string, string>) ?? {},
    toolId: r.tool_id as string,
    format: r.format as string,
    resolvedInputs: (r.resolved_inputs as Record<string, unknown>) ?? {},
    ...(r.binding_row_digest ? { bindingRowDigest: r.binding_row_digest as string } : {}),
    ...(r.binding_source_id ? { bindingSourceId: r.binding_source_id as string } : {}),
    ...(r.binding_record_key ? { bindingRecordKey: r.binding_record_key as string } : {}),
    watermark: r.watermark === true,
    dependencyHash: r.dependency_hash as string,
    ...(r.render_id ? { renderId: r.render_id as string } : {}),
    ...(r.reused_from_edition_id ? { reusedFromEditionId: r.reused_from_edition_id as string } : {}),
    ...(r.target_at ? { targetAt: iso(r.target_at) } : {}),
    ...(r.publish_at ? { publishAt: iso(r.publish_at) } : {}),
    editorial: (r.editorial && typeof r.editorial === 'object' && !Array.isArray(r.editorial)
      ? (r.editorial as CampaignCellEditorial)
      : {}),
    scheduleStatus: (typeof r.schedule_status === 'string' && r.schedule_status
      ? (r.schedule_status as CampaignCellScheduleStatus)
      : 'planned'),
    ...(r.embargo_until ? { embargoUntil: iso(r.embargo_until) } : {}),
    ...(r.expires_at ? { expiresAt: iso(r.expires_at) } : {}),
    ...(r.timezone !== null && r.timezone !== undefined ? { timezone: r.timezone as string } : {}),
    ...(r.destination_id !== null && r.destination_id !== undefined ? { destinationId: r.destination_id as string } : {}),
    ...(r.assignee !== null && r.assignee !== undefined ? { assignee: r.assignee as string } : {}),
    ...(r.published_url !== null && r.published_url !== undefined ? { publishedUrl: r.published_url as string } : {}),
    ...(r.published_at ? { publishedAt: iso(r.published_at) } : {}),
    ...(r.last_delivery_id !== null && r.last_delivery_id !== undefined ? { lastDeliveryId: r.last_delivery_id as string } : {}),
    createdAt,
    updatedAt,
  };
}

function sliceApprovalFromRow(r: Record<string, unknown>): CampaignSliceApprovalRecord {
  return {
    id: r.id as string,
    campaignId: r.campaign_id as string,
    editionId: r.edition_id as string,
    sliceKey: r.slice_key as string,
    selector: (r.selector as Record<string, string>) ?? {},
    cellKeys: (r.cell_keys as string[]) ?? [],
    cellsDigest: r.cells_digest as string,
    state: r.state as CampaignSliceApprovalRecord['state'],
    ...(r.approval_id ? { approvalId: r.approval_id as string } : {}),
    ...(r.carried_from_edition_id ? { carriedFromEditionId: r.carried_from_edition_id as string } : {}),
    ...(r.decided_by ? { decidedBy: r.decided_by as string } : {}),
    ...(r.comment !== null && r.comment !== undefined ? { comment: r.comment as string } : {}),
    ...(r.target_at ? { targetAt: iso(r.target_at) } : {}),
    createdBy: r.created_by as string,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function triggerFromRow(r: Record<string, unknown>): InboundTriggerRecord {
  return {
    id: r.id as string,
    label: r.label as string,
    principal: r.principal as string,
    actionKind: r.action_kind as InboundTriggerRecord['actionKind'],
    actionSpec: (r.action_spec as Record<string, unknown>) ?? {},
    secretCiphertext: new Uint8Array(r.secret_ciphertext as Buffer),
    secretFingerprint: r.secret_fingerprint as string,
    replayWindowSec: Number(r.replay_window_sec ?? 300),
    enabled: r.enabled === true,
    createdBy: r.created_by as string,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    ...(r.last_fired_at ? { lastFiredAt: iso(r.last_fired_at) } : {}),
  };
}

export function createPostgresCampaignAndTriggerStore(pool: RenderDatabase): CampaignAndTriggerStore {
  return {
    async putCampaign(c) {
      await pool.query(
        `insert into campaigns (
           id, principal, name, description, slug, calendar_rev, latest_edition,
           spec, target_at, publish_at, created_by, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)
         on conflict (id) do update set
           name=excluded.name, description=excluded.description, slug=excluded.slug,
           calendar_rev=excluded.calendar_rev, latest_edition=excluded.latest_edition,
           spec=excluded.spec, target_at=excluded.target_at, publish_at=excluded.publish_at,
           updated_at=excluded.updated_at`,
        [
          c.id, c.principal, c.name, c.description ?? null, c.slug ?? null,
          c.calendarRev, c.latestEdition, JSON.stringify(c.spec),
          c.targetAt ?? null, c.publishAt ?? null, c.createdBy, c.createdAt, c.updatedAt,
        ],
      );
    },
    async getCampaign(id, principal) {
      const { rows } = principal === undefined
        ? await pool.query('select * from campaigns where id = $1', [id])
        : await pool.query('select * from campaigns where id = $1 and principal = $2', [id, principal]);
      return rows[0] ? campaignFromRow(rows[0]) : null;
    },
    async listCampaigns(principal) {
      const { rows } = principal === undefined
        ? await pool.query('select * from campaigns order by created_at desc, id desc')
        : await pool.query('select * from campaigns where principal = $1 order by created_at desc, id desc', [principal]);
      return rows.map(campaignFromRow);
    },
    async rotateCampaignCalendarRev(id, principal, updatedAt) {
      const { rows } = principal === undefined
        ? await pool.query('update campaigns set calendar_rev = calendar_rev + 1, updated_at = $2 where id = $1 returning *', [id, updatedAt])
        : await pool.query('update campaigns set calendar_rev = calendar_rev + 1, updated_at = $3 where id = $1 and principal = $2 returning *', [id, principal, updatedAt]);
      return rows[0] ? campaignFromRow(rows[0]) : null;
    },

    async commitCampaignEdition(write) {
      return inTransaction(pool, async (client) => {
        if (write.edition.idempotencyKey) {
          const existing = await client.query(
            'select * from campaign_editions where campaign_id = $1 and idempotency_key = $2',
            [write.edition.campaignId, write.edition.idempotencyKey],
          );
          if (existing.rows[0]) {
            return { edition: editionFromRow(existing.rows[0]), reusedIdempotency: true };
          }
        }
        const c = write.campaign;
        await client.query(
          `insert into campaigns (
             id, principal, name, description, slug, calendar_rev, latest_edition,
             spec, target_at, publish_at, created_by, created_at, updated_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)
           on conflict (id) do update set
             latest_edition=excluded.latest_edition, spec=excluded.spec,
             target_at=excluded.target_at, publish_at=excluded.publish_at,
             updated_at=excluded.updated_at`,
          [
            c.id, c.principal, c.name, c.description ?? null, c.slug ?? null,
            c.calendarRev, c.latestEdition, JSON.stringify(c.spec),
            c.targetAt ?? null, c.publishAt ?? null, c.createdBy, c.createdAt, c.updatedAt,
          ],
        );
        const e = write.edition;
        await client.query(
          `insert into campaign_editions (
             id, campaign_id, principal, edition_number, parent_edition_id, label,
             spec, source_snapshots, cmp_brief, target_at, publish_at, idempotency_key,
             created_by, created_at)
           values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14)`,
          [
            e.id, e.campaignId, e.principal, e.editionNumber, e.parentEditionId ?? null,
            e.label ?? null, JSON.stringify(e.spec), JSON.stringify(e.sourceSnapshots),
            e.cmpBrief ? JSON.stringify(e.cmpBrief) : null,
            e.targetAt ?? null, e.publishAt ?? null, e.idempotencyKey ?? null,
            e.createdBy, e.createdAt,
          ],
        );
        for (const cell of write.cells) {
          await client.query(
            `insert into campaign_cells (
               id, campaign_id, edition_id, cell_key, coordinates, tool_id, format,
               resolved_inputs, binding_row_digest, binding_source_id, binding_record_key,
               watermark, dependency_hash, render_id, reused_from_edition_id,
               target_at, publish_at, editorial, schedule_status, embargo_until,
               expires_at, timezone, destination_id, assignee, published_url,
               published_at, last_delivery_id, created_at, updated_at)
             values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)`,
            [
              cell.id, cell.campaignId, cell.editionId, cell.cellKey,
              JSON.stringify(cell.coordinates), cell.toolId, cell.format,
              JSON.stringify(cell.resolvedInputs), cell.bindingRowDigest ?? null,
              cell.bindingSourceId ?? null, cell.bindingRecordKey ?? null,
              cell.watermark, cell.dependencyHash, cell.renderId ?? null,
              cell.reusedFromEditionId ?? null, cell.targetAt ?? null,
              cell.publishAt ?? null, JSON.stringify(cell.editorial ?? {}),
              cell.scheduleStatus ?? 'planned', cell.embargoUntil ?? null,
              cell.expiresAt ?? null, cell.timezone ?? null,
              cell.destinationId ?? null, cell.assignee ?? null,
              cell.publishedUrl ?? null, cell.publishedAt ?? null,
              cell.lastDeliveryId ?? null, cell.createdAt,
              cell.updatedAt ?? cell.createdAt,
            ],
          );
        }
        for (const sa of write.sliceApprovals) {
          await client.query(
            `insert into campaign_slice_approvals (
               id, campaign_id, edition_id, slice_key, selector, cell_keys, cells_digest,
               state, approval_id, carried_from_edition_id, decided_by, comment,
               target_at, created_by, created_at, updated_at)
             values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
             on conflict (edition_id, slice_key) do update set
               cell_keys=excluded.cell_keys, cells_digest=excluded.cells_digest,
               state=excluded.state, approval_id=excluded.approval_id,
               carried_from_edition_id=excluded.carried_from_edition_id,
               decided_by=excluded.decided_by, comment=excluded.comment,
               target_at=excluded.target_at, updated_at=excluded.updated_at`,
            [
              sa.id, sa.campaignId, sa.editionId, sa.sliceKey,
              JSON.stringify(sa.selector), JSON.stringify(sa.cellKeys), sa.cellsDigest,
              sa.state, sa.approvalId ?? null, sa.carriedFromEditionId ?? null,
              sa.decidedBy ?? null, sa.comment ?? null, sa.targetAt ?? null,
              sa.createdBy, sa.createdAt, sa.updatedAt,
            ],
          );
        }
        return { edition: structuredClone(write.edition), reusedIdempotency: false };
      });
    },
    async syncCampaignCoordination(write) {
      return inTransaction(pool, async (client) => {
        const c = write.campaign;
        await client.query(
          `insert into campaigns (
             id, principal, name, description, slug, calendar_rev, latest_edition,
             spec, target_at, publish_at, created_by, created_at, updated_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)
           on conflict (id) do update set
             name=excluded.name, description=excluded.description, slug=excluded.slug,
             latest_edition=excluded.latest_edition, spec=excluded.spec,
             target_at=excluded.target_at, publish_at=excluded.publish_at,
             updated_at=excluded.updated_at`,
          [
            c.id, c.principal, c.name, c.description ?? null, c.slug ?? null,
            c.calendarRev, c.latestEdition, JSON.stringify(c.spec),
            c.targetAt ?? null, c.publishAt ?? null, c.createdBy, c.createdAt, c.updatedAt,
          ],
        );
        const e = write.edition;
        await client.query(
          `insert into campaign_editions (
             id, campaign_id, principal, edition_number, parent_edition_id, label,
             spec, source_snapshots, cmp_brief, target_at, publish_at, idempotency_key,
             created_by, created_at)
           values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14)
           on conflict (id) do update set
             label=excluded.label, spec=excluded.spec,
             target_at=excluded.target_at, publish_at=excluded.publish_at`,
          [
            e.id, e.campaignId, e.principal, e.editionNumber, e.parentEditionId ?? null,
            e.label ?? null, JSON.stringify(e.spec), JSON.stringify(e.sourceSnapshots),
            e.cmpBrief ? JSON.stringify(e.cmpBrief) : null,
            e.targetAt ?? null, e.publishAt ?? null, e.idempotencyKey ?? null,
            e.createdBy, e.createdAt,
          ],
        );
        const keptKeys = write.cells.map((cell) => cell.cellKey);
        await client.query(
          'delete from campaign_cells where edition_id = $1 and not (cell_key = any($2::text[]))',
          [e.id, keptKeys],
        );
        for (const cell of write.cells) {
          await client.query(
            `insert into campaign_cells (
               id, campaign_id, edition_id, cell_key, coordinates, tool_id, format,
               resolved_inputs, binding_row_digest, binding_source_id, binding_record_key,
               watermark, dependency_hash, render_id, reused_from_edition_id,
               target_at, publish_at, editorial, schedule_status, embargo_until,
               expires_at, timezone, destination_id, assignee, published_url,
               published_at, last_delivery_id, created_at, updated_at)
             values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
             on conflict (edition_id, cell_key) do update set
               coordinates=excluded.coordinates, tool_id=excluded.tool_id, format=excluded.format,
               resolved_inputs=excluded.resolved_inputs, binding_row_digest=excluded.binding_row_digest,
               binding_source_id=excluded.binding_source_id, binding_record_key=excluded.binding_record_key,
               watermark=excluded.watermark, dependency_hash=excluded.dependency_hash,
               render_id=excluded.render_id, reused_from_edition_id=excluded.reused_from_edition_id,
               target_at=excluded.target_at, publish_at=excluded.publish_at,
               editorial=excluded.editorial, schedule_status=excluded.schedule_status,
               embargo_until=excluded.embargo_until, expires_at=excluded.expires_at,
               timezone=excluded.timezone, destination_id=excluded.destination_id,
               assignee=excluded.assignee, published_url=excluded.published_url,
               published_at=excluded.published_at, last_delivery_id=excluded.last_delivery_id,
               updated_at=excluded.updated_at`,
            [
              cell.id, cell.campaignId, cell.editionId, cell.cellKey,
              JSON.stringify(cell.coordinates), cell.toolId, cell.format,
              JSON.stringify(cell.resolvedInputs), cell.bindingRowDigest ?? null,
              cell.bindingSourceId ?? null, cell.bindingRecordKey ?? null,
              cell.watermark, cell.dependencyHash, cell.renderId ?? null,
              cell.reusedFromEditionId ?? null, cell.targetAt ?? null,
              cell.publishAt ?? null, JSON.stringify(cell.editorial ?? {}),
              cell.scheduleStatus ?? 'planned', cell.embargoUntil ?? null,
              cell.expiresAt ?? null, cell.timezone ?? null,
              cell.destinationId ?? null, cell.assignee ?? null,
              cell.publishedUrl ?? null, cell.publishedAt ?? null,
              cell.lastDeliveryId ?? null, cell.createdAt,
              cell.updatedAt ?? cell.createdAt,
            ],
          );
        }
        const keptSlices = write.sliceApprovals.map((sa) => sa.sliceKey);
        await client.query(
          'delete from campaign_slice_approvals where edition_id = $1 and not (slice_key = any($2::text[]))',
          [e.id, keptSlices],
        );
        for (const sa of write.sliceApprovals) {
          await client.query(
            `insert into campaign_slice_approvals (
               id, campaign_id, edition_id, slice_key, selector, cell_keys, cells_digest,
               state, approval_id, carried_from_edition_id, decided_by, comment,
               target_at, created_by, created_at, updated_at)
             values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
             on conflict (edition_id, slice_key) do update set
               cell_keys=excluded.cell_keys, cells_digest=excluded.cells_digest,
               state=excluded.state, approval_id=excluded.approval_id,
               carried_from_edition_id=excluded.carried_from_edition_id,
               decided_by=excluded.decided_by, comment=excluded.comment,
               target_at=excluded.target_at, updated_at=excluded.updated_at`,
            [
              sa.id, sa.campaignId, sa.editionId, sa.sliceKey,
              JSON.stringify(sa.selector), JSON.stringify(sa.cellKeys), sa.cellsDigest,
              sa.state, sa.approvalId ?? null, sa.carriedFromEditionId ?? null,
              sa.decidedBy ?? null, sa.comment ?? null, sa.targetAt ?? null,
              sa.createdBy, sa.createdAt, sa.updatedAt,
            ],
          );
        }
      });
    },
    async getCampaignEdition(campaignId, editionIdOrNumber, principal) {
      const asNum = typeof editionIdOrNumber === 'number'
        ? editionIdOrNumber
        : /^\d+$/.test(editionIdOrNumber) ? Number(editionIdOrNumber) : null;
      const params: unknown[] = [campaignId];
      let where = 'campaign_id = $1';
      if (principal !== undefined) {
        params.push(principal);
        where += ` and principal = $${params.length}`;
      }
      if (asNum !== null) {
        params.push(String(editionIdOrNumber), asNum);
        where += ` and (id = $${params.length - 1} or edition_number = $${params.length})`;
      } else {
        params.push(String(editionIdOrNumber));
        where += ` and id = $${params.length}`;
      }
      const { rows } = await pool.query(`select * from campaign_editions where ${where} limit 1`, params);
      return rows[0] ? editionFromRow(rows[0]) : null;
    },
    async listCampaignEditions(campaignId, principal) {
      const { rows } = principal === undefined
        ? await pool.query('select * from campaign_editions where campaign_id = $1 order by edition_number desc', [campaignId])
        : await pool.query('select * from campaign_editions where campaign_id = $1 and principal = $2 order by edition_number desc', [campaignId, principal]);
      return rows.map(editionFromRow);
    },
    async findCampaignEditionByIdempotency(campaignId, key) {
      const { rows } = await pool.query(
        'select * from campaign_editions where campaign_id = $1 and idempotency_key = $2',
        [campaignId, key],
      );
      return rows[0] ? editionFromRow(rows[0]) : null;
    },

    async listCampaignCells(editionId) {
      const { rows } = await pool.query(
        'select * from campaign_cells where edition_id = $1 order by cell_key asc',
        [editionId],
      );
      return rows.map(cellFromRow);
    },
    async getCampaignCell(editionId, cellKey) {
      const { rows } = await pool.query(
        'select * from campaign_cells where edition_id = $1 and cell_key = $2',
        [editionId, cellKey],
      );
      return rows[0] ? cellFromRow(rows[0]) : null;
    },
    async putCampaignCell(cell) {
      await pool.query(
        `insert into campaign_cells (
           id, campaign_id, edition_id, cell_key, coordinates, tool_id, format,
           resolved_inputs, binding_row_digest, binding_source_id, binding_record_key,
           watermark, dependency_hash, render_id, reused_from_edition_id,
           target_at, publish_at, editorial, schedule_status, embargo_until,
           expires_at, timezone, destination_id, assignee, published_url,
           published_at, last_delivery_id, created_at, updated_at)
         values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
         on conflict (edition_id, cell_key) do update set
           coordinates=excluded.coordinates, tool_id=excluded.tool_id, format=excluded.format,
           resolved_inputs=excluded.resolved_inputs, binding_row_digest=excluded.binding_row_digest,
           binding_source_id=excluded.binding_source_id, binding_record_key=excluded.binding_record_key,
           watermark=excluded.watermark, dependency_hash=excluded.dependency_hash,
           render_id=excluded.render_id, reused_from_edition_id=excluded.reused_from_edition_id,
           target_at=excluded.target_at, publish_at=excluded.publish_at,
           editorial=excluded.editorial, schedule_status=excluded.schedule_status,
           embargo_until=excluded.embargo_until, expires_at=excluded.expires_at,
           timezone=excluded.timezone, destination_id=excluded.destination_id,
           assignee=excluded.assignee, published_url=excluded.published_url,
           published_at=excluded.published_at, last_delivery_id=excluded.last_delivery_id,
           updated_at=excluded.updated_at`,
        [
          cell.id, cell.campaignId, cell.editionId, cell.cellKey,
          JSON.stringify(cell.coordinates), cell.toolId, cell.format,
          JSON.stringify(cell.resolvedInputs), cell.bindingRowDigest ?? null,
          cell.bindingSourceId ?? null, cell.bindingRecordKey ?? null,
          cell.watermark, cell.dependencyHash, cell.renderId ?? null,
          cell.reusedFromEditionId ?? null, cell.targetAt ?? null,
          cell.publishAt ?? null, JSON.stringify(cell.editorial ?? {}),
          cell.scheduleStatus ?? 'planned', cell.embargoUntil ?? null,
          cell.expiresAt ?? null, cell.timezone ?? null,
          cell.destinationId ?? null, cell.assignee ?? null,
          cell.publishedUrl ?? null, cell.publishedAt ?? null,
          cell.lastDeliveryId ?? null, cell.createdAt,
          cell.updatedAt ?? cell.createdAt,
        ],
      );
    },

    async putCampaignSliceApproval(sa) {
      await pool.query(
        `insert into campaign_slice_approvals (
           id, campaign_id, edition_id, slice_key, selector, cell_keys, cells_digest,
           state, approval_id, carried_from_edition_id, decided_by, comment,
           target_at, created_by, created_at, updated_at)
         values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         on conflict (edition_id, slice_key) do update set
           cell_keys=excluded.cell_keys, cells_digest=excluded.cells_digest,
           state=excluded.state, approval_id=excluded.approval_id,
           carried_from_edition_id=excluded.carried_from_edition_id,
           decided_by=excluded.decided_by, comment=excluded.comment,
           target_at=excluded.target_at, updated_at=excluded.updated_at`,
        [
          sa.id, sa.campaignId, sa.editionId, sa.sliceKey,
          JSON.stringify(sa.selector), JSON.stringify(sa.cellKeys), sa.cellsDigest,
          sa.state, sa.approvalId ?? null, sa.carriedFromEditionId ?? null,
          sa.decidedBy ?? null, sa.comment ?? null, sa.targetAt ?? null,
          sa.createdBy, sa.createdAt, sa.updatedAt,
        ],
      );
    },
    async getCampaignSliceApproval(editionId, sliceKey) {
      const { rows } = await pool.query(
        'select * from campaign_slice_approvals where edition_id = $1 and slice_key = $2',
        [editionId, sliceKey],
      );
      return rows[0] ? sliceApprovalFromRow(rows[0]) : null;
    },
    async findCampaignSliceApprovalByApprovalId(approvalId) {
      const { rows } = await pool.query(
        'select * from campaign_slice_approvals where approval_id = $1 order by updated_at desc limit 1',
        [approvalId],
      );
      return rows[0] ? sliceApprovalFromRow(rows[0]) : null;
    },
    async listCampaignSliceApprovals(editionId) {
      const { rows } = await pool.query(
        'select * from campaign_slice_approvals where edition_id = $1 order by slice_key asc',
        [editionId],
      );
      return rows.map(sliceApprovalFromRow);
    },
    async listSliceApprovalsOfCampaign(campaignId) {
      const { rows } = await pool.query(
        `select * from campaign_slice_approvals
          where edition_id in (select id from campaign_editions where campaign_id = $1) order by slice_key asc`,
        [campaignId],
      );
      return rows.map(sliceApprovalFromRow);
    },

    async putInboundTrigger(t) {
      await pool.query(
        `insert into inbound_triggers (
           id, label, principal, action_kind, action_spec, secret_ciphertext,
           secret_fingerprint, replay_window_sec, enabled, created_by,
           created_at, updated_at, last_fired_at)
         values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13)
         on conflict (id) do update set
           label=excluded.label, principal=excluded.principal,
           action_kind=excluded.action_kind, action_spec=excluded.action_spec,
           secret_ciphertext=excluded.secret_ciphertext,
           secret_fingerprint=excluded.secret_fingerprint,
           replay_window_sec=excluded.replay_window_sec,
           enabled=excluded.enabled, updated_at=excluded.updated_at,
           last_fired_at=coalesce(excluded.last_fired_at, inbound_triggers.last_fired_at)`,
        [
          t.id, t.label, t.principal, t.actionKind, JSON.stringify(t.actionSpec),
          Buffer.from(t.secretCiphertext), t.secretFingerprint, t.replayWindowSec,
          t.enabled, t.createdBy, t.createdAt, t.updatedAt, t.lastFiredAt ?? null,
        ],
      );
    },
    async getInboundTrigger(id) {
      const { rows } = await pool.query('select * from inbound_triggers where id = $1', [id]);
      return rows[0] ? triggerFromRow(rows[0]) : null;
    },
    async listInboundTriggers(principal) {
      const { rows } = principal === undefined
        ? await pool.query('select * from inbound_triggers order by created_at desc, id desc')
        : await pool.query('select * from inbound_triggers where principal = $1 order by created_at desc, id desc', [principal]);
      return rows.map(triggerFromRow);
    },
    async deleteInboundTrigger(id) {
      const res = await pool.query('delete from inbound_triggers where id = $1', [id]);
      return (res.rowCount ?? 0) > 0;
    },
    async touchInboundTrigger(id, firedAt) {
      await pool.query(
        'update inbound_triggers set last_fired_at = $2, updated_at = $2 where id = $1',
        [id, firedAt],
      );
    },
    async recordTriggerNonce(triggerId, nonce, receivedAt, expiresAt) {
      await pool.query('delete from inbound_trigger_replays where expires_at <= $1::timestamptz', [receivedAt]);
      const res = await pool.query(
        `insert into inbound_trigger_replays (trigger_id, nonce, received_at, expires_at)
         values ($1, $2, $3, $4)
         on conflict (trigger_id, nonce) do nothing`,
        [triggerId, nonce, receivedAt, expiresAt],
      );
      return (res.rowCount ?? 0) > 0;
    },
  };
}
