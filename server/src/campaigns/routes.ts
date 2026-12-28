// SPDX-License-Identifier: MPL-2.0
import type { IncomingMessage, ServerResponse } from 'node:http';
import { INERT_BYTE_HEADERS } from '../api/file-delivery.ts';
import { JSON_BODY_CONTROL_BYTES, JSON_BODY_DEFAULT_BYTES, JSON_BODY_MEDIUM_BYTES } from '../api/body-limits.ts';
import { readJson, sendError, sendJson, type createRouter } from '../api/router.ts';
import {
  applyAction,
  createApproval,
  currentStep,
  isEligible,
  isTerminal,
  type Approval,
  type Chain,
} from '../approvals/engine.ts';
import { APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE, replaceApproval } from '../approvals/revision.ts';
import { resolveBindingWithSnapshot, type BindingResolverDeps } from '../automation/bindings.ts';
import { readBlobBody, type BlobStore } from '../blobs/types.ts';
import { verifyLollyExport } from '../catalog/publish.ts';
import { parseHostedProviderRef } from '../catalog/providers/asset-resolver.ts';
import { deliveryContentType, destinationAvailableTo, destinationVersion } from '../delivery/destinations.ts';
import type { ConfigDeliveryDestination, DeliveryRecord } from '../delivery/types.ts';
import { deliveryResultWire, type DeliveryResultWire } from '../delivery/results.ts';
import { canonicalJson, randomId, sha256Hex } from '../lib/crypto.ts';
import { evaluate, type Role } from '../rbac/evaluate.ts';
import { parseRenderSpec, renderWire } from '../renders/request.ts';
import type { DurableRenders } from '../renders/routes.ts';
import { RenderResourceError, type RenderRecord, type RenderSpec } from '../renders/types.ts';
import type { Store, UserRecord } from '../store/types.ts';
import {
  mintCampaignCalendarToken,
  serializeCampaignIcs,
  verifyCampaignCalendarToken,
} from './calendar.ts';
import type { CmpBriefSnapshot } from './types.ts';
import { computeCellDependencyHash, formatCellKey, planCellReuse } from './dependency.ts';
import { diffCampaignEditions } from './diff.ts';
import {
  buildReleasePacket,
  EditorialValidationError,
  normalizeCellEditorial,
  storeReleasePacket,
  validateUtmUrl,
} from './packet.ts';
import {
  carryForwardSliceApprovals,
  cellIsApproved,
  cellMatchesSelector,
  computeSliceDigest,
  formatSliceKey,
  matchSliceCells,
  normalizeSliceSelector,
  sliceCellsAmong,
  sliceCoversCell,
  sliceKeyForCells,
} from './slices.ts';
import {
  CAMPAIGN_CELL_SCHEDULE_STATUSES,
  type CampaignBindingSpec,
  type CampaignCellEditorial,
  type CampaignCellRecord,
  type CampaignCellScheduleStatus,
  type CampaignCellSeed,
  type CampaignEditionRecord,
  type CampaignMatrixOverride,
  type CampaignMilestone,
  type CampaignRecord,
  type CampaignSliceApprovalRecord,
  type CampaignSpec,
  type CmpBriefReference,
  type DataBindingSnapshot,
} from './types.ts';

export interface CampaignCaller {
  user: UserRecord;
  principal: string;
  groups: string[];
}

export interface CampaignRoutesDeps {
  store: Store;
  blobs: BlobStore;
  baseUrl: string;
  maxDeliveryBytes: number;
  linkSecret: string;
  linkVerifySecrets: readonly string[];
  authenticate: (req: IncomingMessage) => Promise<CampaignCaller | null>;
  resolveCallerByPrincipal: (principal: string) => Promise<CampaignCaller | null>;
  durableRenders: DurableRenders;
  bindingResolverFor: (groups: string[]) => BindingResolverDeps;
  readCmpBrief?: (ref: CmpBriefReference, groups: string[]) => Promise<CmpBriefSnapshot>;
  declaredToolInputIds?: (toolId: string, groups: string[]) => Promise<ReadonlySet<string> | null>;
  destinations: ReadonlyMap<string, ConfigDeliveryDestination>;
  destinationSecrets: ReadonlyMap<string, string>;
  runDelivery: (delivery: DeliveryRecord, supplied?: Uint8Array, nowIso?: string) => Promise<DeliveryRecord>;
  deliveryWire: (delivery: DeliveryRecord) => Record<string, unknown>;
  approvalAskingToken?: (req: IncomingMessage) => Promise<unknown>;
  audit: (principal: string, action: string, subject: string, facts: Record<string, unknown>) => Promise<void>;
  now?: () => Date;
}

export interface CampaignService {
  createEditionForPrincipal: (
    principal: string,
    campaignId: string,
    rawBody: Record<string, unknown>,
    idempotencyKey?: string,
  ) => Promise<{
    campaign: CampaignRecord;
    edition: CampaignEditionRecord;
    cells: CampaignCellRecord[];
    sliceApprovals: CampaignSliceApprovalRecord[];
    reusedIdempotency: boolean;
  }>;
  settleSliceApproval: (approval: Approval, actorId: string) => Promise<boolean>;
}

class CampaignHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (detail) this.detail = detail;
  }
}

const MAX_CAMPAIGN_CELLS = 200;
const CELL_KEY_SAFE = /^[A-Za-z0-9][A-Za-z0-9_.=&:-]{0,199}$/;

function parseIsoTimestamp(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new CampaignHttpError(400, 'INVALID_INPUT', `${fieldName} must be an ISO-8601 timestamp string`);
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', `${fieldName} is not a valid ISO-8601 timestamp`);
  }
  return new Date(ms).toISOString();
}

function parseCoordinates(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'coordinates must be an object of string pairs');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 16) throw new CampaignHttpError(400, 'INVALID_INPUT', 'at most 16 coordinates per cell');
  const out: Record<string, string> = {};
  for (const [k, v] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(k)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid coordinate key: ${k}`);
    }
    if (typeof v !== 'string' || !v.trim() || v.length > 200 || /[&=\r\n]/.test(v)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid coordinate value for ${k}`);
    }
    out[k] = v.trim();
  }
  return out;
}

function parseAxes(raw: unknown): Record<string, string[]> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'axes must map dimension names to non-empty string arrays');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length) return undefined;
  if (entries.length > 8) throw new CampaignHttpError(400, 'INVALID_INPUT', 'axes supports at most 8 dimensions');
  const axes: Record<string, string[]> = {};
  let product = 1;
  for (const [axis, values] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(axis)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid axis name: ${axis}`);
    }
    if (!Array.isArray(values) || !values.length || values.length > MAX_CAMPAIGN_CELLS) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `axis ${axis} must be a non-empty array`);
    }
    const clean = values.map((v) => {
      if (typeof v !== 'string' || !v.trim() || v.length > 200 || /[&=\r\n]/.test(v)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid axis value on ${axis}`);
      }
      return v.trim();
    });
    if (new Set(clean).size !== clean.length) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `duplicate axis values on ${axis}`);
    }
    product *= clean.length;
    if (product > MAX_CAMPAIGN_CELLS) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `campaign matrix exceeds ${MAX_CAMPAIGN_CELLS} cells`);
    }
    axes[axis] = clean;
  }
  return axes;
}

function parseMilestones(raw: unknown): CampaignMilestone[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > 50) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'milestones must be an array of at most 50 entries');
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `milestone ${idx} must be an object`);
    }
    const m = item as Record<string, unknown>;
    const id = typeof m.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(m.id) ? m.id : `m${idx + 1}`;
    const title = typeof m.title === 'string' && m.title.trim() ? m.title.trim().slice(0, 200) : '';
    const at = parseIsoTimestamp(m.at, `milestones[${idx}].at`);
    if (!title || !at) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `milestone ${idx} requires title and at`);
    }
    return { id, title, at };
  });
}

function parseCmpBriefRef(raw: unknown): CmpBriefReference | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'cmpBrief must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const providerId = typeof obj.providerId === 'string' && obj.providerId.trim() ? obj.providerId.trim() : undefined;
  const destinationId = typeof obj.destinationId === 'string' && obj.destinationId.trim() ? obj.destinationId.trim() : undefined;
  const campaignId = typeof obj.campaignId === 'string' && obj.campaignId.trim() ? obj.campaignId.trim() : undefined;
  const taskId = typeof obj.taskId === 'string' && obj.taskId.trim() ? obj.taskId.trim() : undefined;
  if (!campaignId && !taskId) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'cmpBrief requires campaignId or taskId');
  }
  return {
    ...(providerId ? { providerId } : {}),
    ...(destinationId ? { destinationId } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

function parseBindingSpec(raw: unknown): CampaignBindingSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'binding must be an object');
  }
  const b = raw as Record<string, unknown>;
  if (typeof b.source !== 'string' || !b.source.trim() || b.source.length > 2048) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'binding.source must be a data source URI');
  }
  if (b.sheet !== undefined && typeof b.sheet !== 'string' && (typeof b.sheet !== 'number' || !Number.isSafeInteger(b.sheet) || b.sheet < 0)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'binding.sheet must be a sheet name or non-negative index');
  }
  const coordinateFields = Array.isArray(b.coordinateFields)
    ? b.coordinateFields.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : undefined;
  return {
    source: b.source.trim(),
    ...(b.sheet !== undefined ? { sheet: b.sheet as string | number } : {}),
    ...(b.query && typeof b.query === 'object' && !Array.isArray(b.query) ? { query: structuredClone(b.query) as Record<string, unknown> } : {}),
    ...(b.as && typeof b.as === 'object' && !Array.isArray(b.as) ? { as: structuredClone(b.as) as Record<string, unknown> } : {}),
    ...(typeof b.keyField === 'string' && b.keyField.trim() ? { keyField: b.keyField.trim() } : {}),
    ...(coordinateFields?.length ? { coordinateFields } : {}),
    ...(typeof b.toolField === 'string' && b.toolField.trim() ? { toolField: b.toolField.trim() } : {}),
    ...(typeof b.formatField === 'string' && b.formatField.trim() ? { formatField: b.formatField.trim() } : {}),
  };
}

function parseCampaignSpec(raw: Record<string, unknown>): CampaignSpec {
  const axesSource = raw.axes ?? raw.matrix;
  const axes = parseAxes(axesSource);
  const cellsSource = raw.cells ?? raw.rows;
  let cells: CampaignCellSeed[] | undefined;
  if (cellsSource !== undefined) {
    if (!Array.isArray(cellsSource) || cellsSource.length > MAX_CAMPAIGN_CELLS) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `cells must be an array of at most ${MAX_CAMPAIGN_CELLS} items`);
    }
    cells = cellsSource.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `cell ${idx} must be an object`);
      }
      const c = item as Record<string, unknown>;
      const coordinates = parseCoordinates(c.coordinates);
      const explicitKey = typeof c.cellKey === 'string' ? c.cellKey : typeof c.key === 'string' ? c.key : undefined;
      if (explicitKey !== undefined && (!explicitKey.trim() || !CELL_KEY_SAFE.test(explicitKey.trim()))) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `cell ${idx} key is invalid`);
      }
      if (c.inputs !== undefined && (!c.inputs || typeof c.inputs !== 'object' || Array.isArray(c.inputs))) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `cell ${idx} inputs must be an object`);
      }
      return {
        ...(explicitKey ? { cellKey: explicitKey.trim() } : {}),
        ...(Object.keys(coordinates).length ? { coordinates } : {}),
        ...(typeof c.toolId === 'string' && c.toolId.trim() ? { toolId: c.toolId.trim() } : {}),
        ...(typeof c.format === 'string' && c.format.trim() ? { format: c.format.trim().toLowerCase() } : {}),
        ...(c.inputs ? { inputs: structuredClone(c.inputs) as Record<string, unknown> } : {}),
        ...(typeof c.watermark === 'boolean' ? { watermark: c.watermark } : {}),
        ...(c.targetAt !== undefined ? { targetAt: parseIsoTimestamp(c.targetAt, `cells[${idx}].targetAt`) } : {}),
        ...(c.publishAt !== undefined ? { publishAt: parseIsoTimestamp(c.publishAt, `cells[${idx}].publishAt`) } : {}),
      };
    });
  }

  let overrides: CampaignMatrixOverride[] | undefined;
  if (raw.overrides !== undefined) {
    if (!Array.isArray(raw.overrides) || raw.overrides.length > MAX_CAMPAIGN_CELLS * 2) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', 'overrides must be a bounded array');
    }
    overrides = raw.overrides.map((ov, idx) => {
      if (!ov || typeof ov !== 'object' || Array.isArray(ov)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `override ${idx} must be an object`);
      }
      const o = ov as Record<string, unknown>;
      const match = parseCoordinates(o.match ?? o.selector ?? {});
      if (o.inputs !== undefined && (!o.inputs || typeof o.inputs !== 'object' || Array.isArray(o.inputs))) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `override ${idx} inputs must be an object`);
      }
      return {
        match,
        ...(typeof o.toolId === 'string' && o.toolId.trim() ? { toolId: o.toolId.trim() } : {}),
        ...(typeof o.format === 'string' && o.format.trim() ? { format: o.format.trim().toLowerCase() } : {}),
        ...(o.inputs ? { inputs: structuredClone(o.inputs) as Record<string, unknown> } : {}),
        ...(typeof o.watermark === 'boolean' ? { watermark: o.watermark } : {}),
        ...(o.targetAt !== undefined ? { targetAt: parseIsoTimestamp(o.targetAt, `overrides[${idx}].targetAt`) } : {}),
        ...(o.publishAt !== undefined ? { publishAt: parseIsoTimestamp(o.publishAt, `overrides[${idx}].publishAt`) } : {}),
      };
    });
  }

  const bind = raw.bind !== undefined ? parseBindingSpec(raw.bind) : undefined;
  const bindings = Array.isArray(raw.bindings) ? raw.bindings.map(parseBindingSpec) : undefined;
  const cmpBrief = parseCmpBriefRef(raw.cmpBrief);
  const milestones = parseMilestones(raw.milestones);

  if (raw.inputs !== undefined && (!raw.inputs || typeof raw.inputs !== 'object' || Array.isArray(raw.inputs))) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'inputs must be an object');
  }

  return {
    schema: 'lolly/campaign-v1',
    ...(typeof raw.toolId === 'string' && raw.toolId.trim() ? { toolId: raw.toolId.trim() } : {}),
    ...(typeof raw.format === 'string' && raw.format.trim() ? { format: raw.format.trim().toLowerCase() } : {}),
    ...(raw.inputs ? { inputs: structuredClone(raw.inputs) as Record<string, unknown> } : {}),
    ...(typeof raw.watermark === 'boolean' ? { watermark: raw.watermark } : {}),
    ...(axes ? { axes } : {}),
    ...(overrides ? { overrides } : {}),
    ...(cells ? { cells } : {}),
    ...(bind ? { bind } : {}),
    ...(bindings ? { bindings } : {}),
    ...(cmpBrief ? { cmpBrief } : {}),
    ...(typeof raw.approvalChain === 'string' && raw.approvalChain.trim() ? { approvalChain: raw.approvalChain.trim() } : {}),
    ...(milestones ? { milestones } : {}),
  };
}

function expandCartesianAxes(axes: Record<string, string[]>): Array<Record<string, string>> {
  const keys = Object.keys(axes).sort();
  let acc: Array<Record<string, string>> = [{}];
  for (const key of keys) {
    const next: Array<Record<string, string>> = [];
    for (const prefix of acc) {
      for (const val of axes[key]!) {
        next.push({ ...prefix, [key]: val });
      }
    }
    acc = next;
  }
  return acc;
}

function coordinatesMatch(coords: Record<string, string>, selector: Record<string, string>): boolean {
  for (const [k, v] of Object.entries(selector)) {
    if (coords[k] !== v) return false;
  }
  return true;
}

function campaignWire(
  campaign: CampaignRecord,
  extra?: {
    editions?: CampaignEditionRecord[];
    latestCells?: Array<Record<string, unknown>>;
    sliceApprovals?: CampaignSliceApprovalRecord[];
  },
): Record<string, unknown> {
  return {
    id: campaign.id,
    name: campaign.name,
    description: campaign.description ?? null,
    slug: campaign.slug ?? null,
    calendarRev: campaign.calendarRev,
    latestEdition: campaign.latestEdition,
    spec: campaign.spec,
    targetAt: campaign.targetAt ?? null,
    publishAt: campaign.publishAt ?? null,
    createdBy: campaign.createdBy,
    createdAt: campaign.createdAt,
    updatedAt: campaign.updatedAt,
    ...(extra?.editions ? { editions: extra.editions.map((e) => editionSummaryWire(e)) } : {}),
    ...(extra?.latestCells ? { cells: extra.latestCells } : {}),
    ...(extra?.sliceApprovals ? { sliceApprovals: extra.sliceApprovals } : {}),
  };
}

function editionSummaryWire(edition: CampaignEditionRecord): Record<string, unknown> {
  return {
    id: edition.id,
    campaignId: edition.campaignId,
    editionNumber: edition.editionNumber,
    parentEditionId: edition.parentEditionId ?? null,
    label: edition.label ?? null,
    sourceSnapshots: edition.sourceSnapshots,
    cmpBrief: edition.cmpBrief ?? null,
    targetAt: edition.targetAt ?? null,
    publishAt: edition.publishAt ?? null,
    createdBy: edition.createdBy,
    createdAt: edition.createdAt,
  };
}

function parseScheduleStatus(raw: unknown, fieldName: string): CampaignCellScheduleStatus | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !(CAMPAIGN_CELL_SCHEDULE_STATUSES as readonly string[]).includes(raw.trim())) {
    throw new CampaignHttpError(
      400,
      'INVALID_INPUT',
      `${fieldName} must be one of: ${CAMPAIGN_CELL_SCHEDULE_STATUSES.join(', ')}`,
    );
  }
  return raw.trim() as CampaignCellScheduleStatus;
}

function parseOptionalTimezone(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.trim().length > 64 || !/^[A-Za-z0-9_./+-]+$/.test(raw.trim())) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', `${fieldName} must be a valid timezone identifier`);
  }
  return raw.trim();
}

function parseOptionalDestinationId(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.trim().length > 128 || !/^[A-Za-z0-9_:.-]+$/.test(raw.trim())) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', `${fieldName} is invalid`);
  }
  return raw.trim();
}

function parseOptionalAssignee(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.trim().length > 200 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', `${fieldName} must be at most 200 printable characters`);
  }
  return raw.trim();
}

function parseCellEditorialOrThrow(raw: unknown, opts?: { allowEmptyClear?: boolean }): CampaignCellEditorial {
  try {
    return normalizeCellEditorial(raw, opts);
  } catch (err) {
    if (err instanceof EditorialValidationError) {
      throw new CampaignHttpError(400, err.code, err.message);
    }
    throw err;
  }
}

function validateCellScheduleWindows(params: {
  publishAt?: string;
  embargoUntil?: string;
  expiresAt?: string;
  label?: string;
}): void {
  const prefix = params.label ? `${params.label}: ` : '';
  if (params.embargoUntil && params.publishAt) {
    if (Date.parse(params.embargoUntil) > Date.parse(params.publishAt)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `${prefix}embargoUntil must be on or before publishAt`);
    }
  }
  if (params.expiresAt && params.publishAt) {
    if (Date.parse(params.expiresAt) <= Date.parse(params.publishAt)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `${prefix}expiresAt must be after publishAt`);
    }
  }
  if (params.embargoUntil && params.expiresAt) {
    if (Date.parse(params.expiresAt) <= Date.parse(params.embargoUntil)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `${prefix}expiresAt must be after embargoUntil`);
    }
  }
}

function editorialApprovalFingerprint(editorial: CampaignCellEditorial | undefined): string {
  const ed = editorial ?? {};
  return canonicalJson({
    title: ed.title ?? '',
    postCopy: ed.postCopy ?? '',
    altText: ed.altText ?? '',
    ctaLabel: ed.ctaLabel ?? '',
    utmUrl: ed.utmUrl ?? '',
    hashtags: ed.hashtags ?? [],
    ...(ed.contentWarning ? { contentWarning: ed.contentWarning } : {}),
    ...(ed.aiGenerated ? { aiGenerated: true } : {}),
  });
}

function cellWire(cell: CampaignCellRecord, render?: RenderRecord | null): Record<string, unknown> {
  return {
    id: cell.id,
    cellKey: cell.cellKey,
    coordinates: cell.coordinates,
    toolId: cell.toolId,
    format: cell.format,
    resolvedInputs: cell.resolvedInputs,
    bindingRowDigest: cell.bindingRowDigest ?? null,
    bindingSourceId: cell.bindingSourceId ?? null,
    bindingRecordKey: cell.bindingRecordKey ?? null,
    watermark: cell.watermark,
    dependencyHash: cell.dependencyHash,
    renderId: cell.renderId ?? null,
    reusedFromEditionId: cell.reusedFromEditionId ?? null,
    reused: Boolean(cell.reusedFromEditionId),
    targetAt: cell.targetAt ?? null,
    publishAt: cell.publishAt ?? null,
    editorial: cell.editorial ?? {},
    scheduleStatus: cell.scheduleStatus ?? 'planned',
    embargoUntil: cell.embargoUntil ?? null,
    expiresAt: cell.expiresAt ?? null,
    timezone: cell.timezone ?? null,
    destinationId: cell.destinationId ?? null,
    assignee: cell.assignee ?? null,
    publishedUrl: cell.publishedUrl ?? null,
    publishedAt: cell.publishedAt ?? null,
    lastDeliveryId: cell.lastDeliveryId ?? null,
    updatedAt: cell.updatedAt ?? cell.createdAt,
    ...(render ? { render: renderWire(render) } : {}),
  };
}

export interface WorkCalendarSlotWire {
  id: string;
  campaignId: string;
  campaignName: string;
  campaignSlug: string | null;
  editionId: string;
  editionNumber: number;
  cellKey: string;
  coordinates: Record<string, string>;
  toolId: string;
  format: string;
  inputs: Record<string, unknown>;
  resolvedInputs: Record<string, unknown>;
  title: string | null;
  channel: string | null;
  locale: string | null;
  editorial: CampaignCellEditorial;
  scheduleStatus: CampaignCellScheduleStatus;
  status: CampaignCellScheduleStatus;
  approvalState: 'none' | 'pending' | 'approved' | 'rejected' | 'stale' | 'withdrawn';
  coveringSlices: Array<{ sliceKey: string; state: string }>;
  targetAt: string | null;
  publishAt: string | null;
  embargoUntil: string | null;
  expiresAt: string | null;
  timezone: string | null;
  destinationId: string | null;
  assignee: string | null;
  renderId: string | null;
  deliveryState: string | null;
  publishedUrl: string | null;
  publishedAt: string | null;
  lastDeliveryId: string | null;
  /** Public totals for the published post, or null until they have been read. */
  results: DeliveryResultWire | null;
  updatedAt: string;
}

function resolveSlotApprovalState(
  cell: CampaignCellRecord,
  sliceApprovals: readonly CampaignSliceApprovalRecord[],
): { approvalState: WorkCalendarSlotWire['approvalState']; coveringSlices: Array<{ sliceKey: string; state: string }> } {
  const covering = sliceApprovals.filter((sa) => sliceCoversCell(sa, cell));
  if (!covering.length) return { approvalState: 'none', coveringSlices: [] };
  const coveringSlices = covering.map((sa) => ({ sliceKey: sa.sliceKey, state: sa.state }));
  const states = new Set(covering.map((sa) => sa.state));
  const approvalState: WorkCalendarSlotWire['approvalState'] = states.has('rejected')
    ? 'rejected'
    : states.has('stale')
      ? 'stale'
      : states.has('pending')
        ? 'pending'
        : states.has('withdrawn')
          ? 'withdrawn'
          : 'approved';
  return { approvalState, coveringSlices };
}

function matchLatestCellDelivery(
  cell: CampaignCellRecord,
  editionId: string,
  deliveries: readonly DeliveryRecord[],
): DeliveryRecord | undefined {
  if (cell.lastDeliveryId) {
    const exact = deliveries.find((d) => d.id === cell.lastDeliveryId);
    if (exact) return exact;
  }
  if (cell.renderId) {
    return deliveries.find((d) => d.editionId === editionId && d.sourceRenderId === cell.renderId);
  }
  return undefined;
}

function buildWorkCalendarSlotWire(params: {
  campaign: CampaignRecord;
  edition: CampaignEditionRecord;
  cell: CampaignCellRecord;
  sliceApprovals: readonly CampaignSliceApprovalRecord[];
  deliveries: readonly DeliveryRecord[];
}): WorkCalendarSlotWire {
  const { campaign, edition, cell, sliceApprovals, deliveries } = params;
  const { approvalState, coveringSlices } = resolveSlotApprovalState(cell, sliceApprovals);
  const latestDelivery = matchLatestCellDelivery(cell, edition.id, deliveries);
  const scheduleStatus = cell.scheduleStatus ?? 'planned';
  const editorial = cell.editorial ?? {};
  const channel = editorial.channel ?? cell.coordinates.channel ?? null;
  return {
    id: cell.id,
    campaignId: campaign.id,
    campaignName: campaign.name,
    campaignSlug: campaign.slug ?? null,
    editionId: edition.id,
    editionNumber: edition.editionNumber,
    cellKey: cell.cellKey,
    coordinates: cell.coordinates,
    toolId: cell.toolId,
    format: cell.format,
    inputs: cell.resolvedInputs,
    resolvedInputs: cell.resolvedInputs,
    title: editorial.title ?? null,
    channel,
    locale: cell.coordinates.locale ?? null,
    editorial,
    scheduleStatus,
    status: scheduleStatus,
    approvalState,
    coveringSlices,
    targetAt: cell.targetAt ?? edition.targetAt ?? campaign.targetAt ?? null,
    publishAt: cell.publishAt ?? edition.publishAt ?? campaign.publishAt ?? null,
    embargoUntil: cell.embargoUntil ?? null,
    expiresAt: cell.expiresAt ?? null,
    timezone: cell.timezone ?? null,
    destinationId: cell.destinationId ?? latestDelivery?.destinationId ?? null,
    assignee: cell.assignee ?? null,
    renderId: cell.renderId ?? null,
    deliveryState: latestDelivery?.state ?? null,
    publishedUrl: cell.publishedUrl ?? latestDelivery?.url ?? null,
    publishedAt: cell.publishedAt ?? latestDelivery?.deliveredAt ?? null,
    lastDeliveryId: cell.lastDeliveryId ?? latestDelivery?.id ?? null,
    results: null,
    updatedAt: cell.updatedAt ?? cell.createdAt,
  };
}

export function registerCampaignRoutes(
  router: Pick<ReturnType<typeof createRouter>, 'add'>,
  deps: CampaignRoutesDeps,
): CampaignService {
  const nowDate = () => (deps.now ? deps.now() : new Date());
  const nowIso = () => nowDate().toISOString();

  const requireCaller = async (req: IncomingMessage, res: ServerResponse): Promise<CampaignCaller | null> => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      sendError(res, 401, 'UNAUTHORIZED', 'an authenticated user or service token is required');
      return null;
    }
    return caller;
  };

  const canSeeCampaign = (caller: CampaignCaller, campaign: CampaignRecord): boolean => {
    if (campaign.principal === caller.principal) return true;
    return caller.user.role === 'owner' || caller.user.role === 'admin' || caller.user.role === 'approver';
  };

  const loadVisibleCampaign = async (caller: CampaignCaller, id: string, res: ServerResponse): Promise<CampaignRecord | null> => {
    const campaign = await deps.store.getCampaign(id);
    if (!campaign || !canSeeCampaign(caller, campaign)) {
      sendError(res, 404, 'NOT_FOUND', 'campaign not found');
      return null;
    }
    return campaign;
  };

  const filterAutoInputs = async (
    toolId: string,
    autoFields: Record<string, unknown>,
    explicitInputs: Record<string, unknown>,
    groups: string[],
  ): Promise<Record<string, unknown>> => {
    if (!Object.keys(autoFields).length) return { ...explicitInputs };
    const allowed = deps.declaredToolInputIds ? await deps.declaredToolInputIds(toolId, groups) : null;
    if (!allowed) return { ...autoFields, ...explicitInputs };
    const filtered: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(autoFields)) {
      if (allowed.has(k)) filtered[k] = v;
    }
    return { ...filtered, ...explicitInputs };
  };

  const createEditionForCaller = async (
    caller: CampaignCaller,
    campaignId: string,
    rawBody: Record<string, unknown>,
    idempotencyKey?: string,
  ) => {
    const campaign = await deps.store.getCampaign(campaignId);
    if (!campaign || (campaign.principal !== caller.principal && caller.user.role !== 'owner' && caller.user.role !== 'admin')) {
      throw new CampaignHttpError(404, 'NOT_FOUND', 'campaign not found');
    }
    if (idempotencyKey) {
      const existing = await deps.store.findCampaignEditionByIdempotency(campaign.id, idempotencyKey);
      if (existing) {
        const cells = await deps.store.listCampaignCells(existing.id);
        const sliceApprovals = await deps.store.listCampaignSliceApprovals(existing.id);
        return { campaign, edition: existing, cells, sliceApprovals, reusedIdempotency: true };
      }
    }

    const overlaySpec = parseCampaignSpec(rawBody);
    const mergedSpec: CampaignSpec = {
      ...campaign.spec,
      ...overlaySpec,
      inputs: { ...(campaign.spec.inputs ?? {}), ...(overlaySpec.inputs ?? {}) },
      ...(overlaySpec.cells ? { cells: overlaySpec.cells } : {}),
      ...(overlaySpec.axes ? { axes: overlaySpec.axes } : {}),
      ...(overlaySpec.overrides ? { overrides: overlaySpec.overrides } : {}),
      ...(overlaySpec.bind ? { bind: overlaySpec.bind } : {}),
      ...(overlaySpec.bindings ? { bindings: overlaySpec.bindings } : {}),
      ...(overlaySpec.cmpBrief ? { cmpBrief: overlaySpec.cmpBrief } : {}),
    };

    const at = nowIso();
    const label = typeof rawBody.label === 'string' && rawBody.label.trim() ? rawBody.label.trim().slice(0, 200) : undefined;
    let targetAt = parseIsoTimestamp(rawBody.targetAt, 'targetAt') ?? campaign.targetAt;
    let publishAt = parseIsoTimestamp(rawBody.publishAt, 'publishAt') ?? campaign.publishAt;

    let cmpBrief: CmpBriefSnapshot | undefined;
    if (mergedSpec.cmpBrief) {
      if (!deps.readCmpBrief) {
        throw new CampaignHttpError(400, 'CMP_BRIEF_UNAVAILABLE', 'Optimizely CMP brief ingestion is not configured');
      }
      try {
        cmpBrief = await deps.readCmpBrief(mergedSpec.cmpBrief, caller.groups);
      } catch (err) {
        throw new CampaignHttpError(502, 'CMP_BRIEF_FAILED', (err as Error).message);
      }
      if (!targetAt && cmpBrief.targetAt) targetAt = cmpBrief.targetAt;
      if (!publishAt && cmpBrief.publishAt) publishAt = cmpBrief.publishAt;
    }

    const sourceSnapshots: DataBindingSnapshot[] = [];
    const activeBindings: CampaignBindingSpec[] = overlaySpec.bindings
      ?? (overlaySpec.bind ? [overlaySpec.bind] : undefined)
      ?? (overlaySpec.cells || overlaySpec.axes ? [] : (mergedSpec.bindings ?? (mergedSpec.bind ? [mergedSpec.bind] : [])));

    interface DraftCell {
      cellKey: string;
      coordinates: Record<string, string>;
      toolId: string;
      format: string;
      resolvedInputs: Record<string, unknown>;
      bindingRowDigest?: string;
      bindingSourceId?: string;
      bindingRecordKey?: string;
      watermark: boolean;
      targetAt?: string;
      publishAt?: string;
    }

    const drafts: DraftCell[] = [];
    const defaultToolId = mergedSpec.toolId;
    const defaultFormat = mergedSpec.format ?? 'svg';
    const defaultWatermark = mergedSpec.watermark === true;
    const baseExplicitInputs = mergedSpec.inputs ?? {};
    const cmpFields = cmpBrief?.fields ?? {};

    if (activeBindings.length > 0) {
      const resolver = deps.bindingResolverFor(caller.groups);
      for (const bindSpec of activeBindings) {
        let resolved;
        try {
          resolved = await resolveBindingWithSnapshot(bindSpec, resolver);
        } catch (err) {
          throw new CampaignHttpError(400, 'DATA_BINDING_ERROR', (err as Error).message);
        }
        sourceSnapshots.push(resolved.snapshot);
        const parsedRef = parseHostedProviderRef(bindSpec.source);
        const sourceId = parsedRef && (parsedRef.provider === 'sheets' || parsedRef.provider === 'airtable')
          ? `${parsedRef.provider}://${parsedRef.scope}/${parsedRef.path}`
          : undefined;

        for (let idx = 0; idx < resolved.rows.length; idx++) {
          const row = resolved.rows[idx]!;
          const recordKey = typeof row._recordId === 'string'
            ? row._recordId
            : typeof row._rowNumber === 'number'
              ? String(row._rowNumber)
              : undefined;
          const cleanRow = Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith('_')));
          const rowDigest = sha256Hex(canonicalJson(cleanRow));

          const coordFields = bindSpec.coordinateFields ?? ['locale', 'channel', 'market', 'variant'].filter((f) => typeof cleanRow[f] === 'string' && String(cleanRow[f]).trim() !== '');
          const coords: Record<string, string> = {};
          for (const cf of coordFields) {
            const val = cleanRow[cf];
            if (typeof val === 'string' && val.trim() && !/[&=\r\n]/.test(val)) {
              coords[cf] = val.trim();
            }
          }

          const explicitKey = bindSpec.keyField && cleanRow[bindSpec.keyField] !== undefined
            ? String(cleanRow[bindSpec.keyField]).trim()
            : Object.keys(coords).length > 0
              ? undefined
              : `row-${idx + 1}`;
          const cellKey = formatCellKey(coords, explicitKey);
          const cellToolId = (bindSpec.toolField && typeof cleanRow[bindSpec.toolField] === 'string'
            ? String(cleanRow[bindSpec.toolField]).trim()
            : defaultToolId) ?? '';
          const cellFormat = (bindSpec.formatField && typeof cleanRow[bindSpec.formatField] === 'string'
            ? String(cleanRow[bindSpec.formatField]).trim().toLowerCase()
            : defaultFormat);
          if (!cellToolId) {
            throw new CampaignHttpError(400, 'INVALID_INPUT', `bound row ${idx} has no toolId`);
          }

          const rowCandidateInputs = { ...cmpFields, ...cleanRow };
          for (const cf of bindSpec.coordinateFields ?? []) delete rowCandidateInputs[cf];
          if (bindSpec.keyField) delete rowCandidateInputs[bindSpec.keyField];
          if (bindSpec.toolField) delete rowCandidateInputs[bindSpec.toolField];
          if (bindSpec.formatField) delete rowCandidateInputs[bindSpec.formatField];

          let extraOverrideInputs: Record<string, unknown> = {};
          let cellWatermark = defaultWatermark;
          let cellTargetAt: string | undefined;
          let cellPublishAt: string | undefined;
          for (const ov of mergedSpec.overrides ?? []) {
            if (coordinatesMatch(coords, ov.match)) {
              if (ov.inputs) extraOverrideInputs = { ...extraOverrideInputs, ...ov.inputs };
              if (ov.watermark !== undefined) cellWatermark = ov.watermark;
              if (ov.targetAt !== undefined) cellTargetAt = ov.targetAt;
              if (ov.publishAt !== undefined) cellPublishAt = ov.publishAt;
            }
          }

          const resolvedInputs = await filterAutoInputs(
            cellToolId,
            rowCandidateInputs,
            { ...baseExplicitInputs, ...extraOverrideInputs },
            caller.groups,
          );

          drafts.push({
            cellKey,
            coordinates: coords,
            toolId: cellToolId,
            format: cellFormat,
            resolvedInputs,
            bindingRowDigest: rowDigest,
            ...(sourceId ? { bindingSourceId: sourceId } : {}),
            ...(recordKey ? { bindingRecordKey: recordKey } : {}),
            watermark: cellWatermark,
            ...(cellTargetAt ? { targetAt: cellTargetAt } : {}),
            ...(cellPublishAt ? { publishAt: cellPublishAt } : {}),
          });
        }
      }
    } else if (mergedSpec.cells && mergedSpec.cells.length > 0) {
      for (let idx = 0; idx < mergedSpec.cells.length; idx++) {
        const seed = mergedSpec.cells[idx]!;
        const coords = seed.coordinates ?? {};
        const cellKey = formatCellKey(coords, seed.cellKey ?? seed.key ?? (Object.keys(coords).length ? undefined : `cell-${idx + 1}`));
        const cellToolId = seed.toolId ?? defaultToolId ?? '';
        const cellFormat = seed.format ?? defaultFormat;
        if (!cellToolId) throw new CampaignHttpError(400, 'INVALID_INPUT', `cell ${cellKey} requires toolId`);
        const resolvedInputs = await filterAutoInputs(
          cellToolId,
          cmpFields,
          { ...baseExplicitInputs, ...(seed.inputs ?? {}) },
          caller.groups,
        );
        drafts.push({
          cellKey,
          coordinates: coords,
          toolId: cellToolId,
          format: cellFormat,
          resolvedInputs,
          watermark: seed.watermark ?? defaultWatermark,
          ...(seed.targetAt ? { targetAt: seed.targetAt } : {}),
          ...(seed.publishAt ? { publishAt: seed.publishAt } : {}),
        });
      }
    } else if (mergedSpec.axes && Object.keys(mergedSpec.axes).length > 0) {
      for (const coords of expandCartesianAxes(mergedSpec.axes)) {
        let cellToolId = defaultToolId ?? '';
        let cellFormat = defaultFormat;
        let cellWatermark = defaultWatermark;
        let cellTargetAt: string | undefined;
        let cellPublishAt: string | undefined;
        let cellOverrideInputs: Record<string, unknown> = {};
        for (const ov of mergedSpec.overrides ?? []) {
          if (coordinatesMatch(coords, ov.match)) {
            if (ov.toolId) cellToolId = ov.toolId;
            if (ov.format) cellFormat = ov.format;
            if (ov.watermark !== undefined) cellWatermark = ov.watermark;
            if (ov.targetAt !== undefined) cellTargetAt = ov.targetAt;
            if (ov.publishAt !== undefined) cellPublishAt = ov.publishAt;
            if (ov.inputs) cellOverrideInputs = { ...cellOverrideInputs, ...ov.inputs };
          }
        }
        if (!cellToolId) throw new CampaignHttpError(400, 'INVALID_INPUT', 'campaign axes require a default or overridden toolId');
        const resolvedInputs = await filterAutoInputs(
          cellToolId,
          cmpFields,
          { ...baseExplicitInputs, ...cellOverrideInputs },
          caller.groups,
        );
        drafts.push({
          cellKey: formatCellKey(coords),
          coordinates: coords,
          toolId: cellToolId,
          format: cellFormat,
          resolvedInputs,
          watermark: cellWatermark,
          ...(cellTargetAt ? { targetAt: cellTargetAt } : {}),
          ...(cellPublishAt ? { publishAt: cellPublishAt } : {}),
        });
      }
    } else if (defaultToolId) {
      const resolvedInputs = await filterAutoInputs(defaultToolId, cmpFields, baseExplicitInputs, caller.groups);
      drafts.push({
        cellKey: 'default',
        coordinates: {},
        toolId: defaultToolId,
        format: defaultFormat,
        resolvedInputs,
        watermark: defaultWatermark,
      });
    } else {
      throw new CampaignHttpError(400, 'INVALID_INPUT', 'edition requires cells, axes, bind, or a default toolId');
    }

    if (!drafts.length || drafts.length > MAX_CAMPAIGN_CELLS) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `edition must expand to 1..${MAX_CAMPAIGN_CELLS} cells`);
    }
    const seenCellKeys = new Set<string>();
    for (const d of drafts) {
      if (!CELL_KEY_SAFE.test(d.cellKey)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid cellKey: ${d.cellKey}`);
      }
      if (seenCellKeys.has(d.cellKey)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `duplicate cellKey in edition: ${d.cellKey}`);
      }
      seenCellKeys.add(d.cellKey);
    }

    const priorEditions = await deps.store.listCampaignEditions(campaign.id);
    const parentEditionIdReq = typeof rawBody.parentEditionId === 'string' && rawBody.parentEditionId.trim()
      ? rawBody.parentEditionId.trim()
      : undefined;
    const priorEdition = parentEditionIdReq
      ? priorEditions.find((e) => e.id === parentEditionIdReq) ?? null
      : priorEditions[0] ?? null;

    const priorCells = priorEdition ? await deps.store.listCampaignCells(priorEdition.id) : [];
    const priorCellsByKey = new Map(priorCells.map((c) => [c.cellKey, c]));
    const priorSliceApprovals = priorEdition ? await deps.store.listCampaignSliceApprovals(priorEdition.id) : [];

    const editionNumber = campaign.latestEdition + 1;
    const editionId = `ced_${randomId(12)}`;

    const builtCells: CampaignCellRecord[] = [];
    for (const draft of drafts) {
      const dependencyHash = computeCellDependencyHash({
        toolId: draft.toolId,
        format: draft.format,
        resolvedInputs: draft.resolvedInputs,
        bindingRowDigest: draft.bindingRowDigest ?? null,
        watermark: draft.watermark,
      });

      const reuse = priorEdition
        ? await planCellReuse(
            { cellKey: draft.cellKey, dependencyHash },
            priorCellsByKey,
            (renderId) => deps.store.getRender(renderId, campaign.principal),
          )
        : { reused: false };

      let renderId = reuse.renderId;
      let reusedFromEditionId = reuse.reusedFromEditionId;

      if (!reuse.reused) {
        let renderSpec: RenderSpec;
        try {
          renderSpec = parseRenderSpec({
            toolId: draft.toolId,
            format: draft.format,
            inputs: draft.resolvedInputs,
          });
        } catch (err) {
          if (err instanceof RenderResourceError) {
            throw new CampaignHttpError(err.status, err.code, `cell ${draft.cellKey}: ${err.message}`, err.detail);
          }
          throw err;
        }
        try {
          const submitted = await deps.durableRenders.submit(campaign.principal, renderSpec);
          renderId = submitted.record.id;
          reusedFromEditionId = undefined;
        } catch (err) {
          if (err instanceof RenderResourceError) {
            throw new CampaignHttpError(err.status, err.code, `cell ${draft.cellKey}: ${err.message}`, err.detail);
          }
          throw err;
        }
      }

      const priorCell = priorCellsByKey.get(draft.cellKey);
      builtCells.push({
        id: `ccl_${randomId(12)}`,
        campaignId: campaign.id,
        editionId,
        cellKey: draft.cellKey,
        coordinates: draft.coordinates,
        toolId: draft.toolId,
        format: draft.format,
        resolvedInputs: draft.resolvedInputs,
        ...(draft.bindingRowDigest ? { bindingRowDigest: draft.bindingRowDigest } : {}),
        ...(draft.bindingSourceId ? { bindingSourceId: draft.bindingSourceId } : {}),
        ...(draft.bindingRecordKey ? { bindingRecordKey: draft.bindingRecordKey } : {}),
        watermark: draft.watermark,
        dependencyHash,
        ...(renderId ? { renderId } : {}),
        ...(reusedFromEditionId ? { reusedFromEditionId } : {}),
        ...(draft.targetAt ?? priorCell?.targetAt ? { targetAt: draft.targetAt ?? priorCell?.targetAt } : {}),
        ...(draft.publishAt ?? priorCell?.publishAt ? { publishAt: draft.publishAt ?? priorCell?.publishAt } : {}),
        editorial: priorCell?.editorial ? structuredClone(priorCell.editorial) : {},
        scheduleStatus: priorCell?.scheduleStatus ?? 'planned',
        ...(priorCell?.embargoUntil ? { embargoUntil: priorCell.embargoUntil } : {}),
        ...(priorCell?.expiresAt ? { expiresAt: priorCell.expiresAt } : {}),
        ...(priorCell?.timezone ? { timezone: priorCell.timezone } : {}),
        ...(priorCell?.destinationId ? { destinationId: priorCell.destinationId } : {}),
        ...(priorCell?.assignee ? { assignee: priorCell.assignee } : {}),
        ...(reuse.reused && priorCell?.publishedUrl ? { publishedUrl: priorCell.publishedUrl } : {}),
        ...(reuse.reused && priorCell?.publishedAt ? { publishedAt: priorCell.publishedAt } : {}),
        ...(reuse.reused && priorCell?.lastDeliveryId ? { lastDeliveryId: priorCell.lastDeliveryId } : {}),
        createdAt: at,
        updatedAt: at,
      });
    }

    const carriedSliceApprovals = priorSliceApprovals.length
      ? carryForwardSliceApprovals({
          priorApprovals: priorSliceApprovals,
          nextCells: builtCells,
          campaignId: campaign.id,
          nextEditionId: editionId,
          now: at,
        })
      : [];

    const nextCampaign: CampaignRecord = {
      ...campaign,
      latestEdition: editionNumber,
      spec: mergedSpec,
      ...(targetAt ? { targetAt } : {}),
      ...(publishAt ? { publishAt } : {}),
      updatedAt: at,
    };

    const nextEdition: CampaignEditionRecord = {
      id: editionId,
      campaignId: campaign.id,
      principal: campaign.principal,
      editionNumber,
      ...(priorEdition ? { parentEditionId: priorEdition.id } : {}),
      ...(label ? { label } : {}),
      spec: mergedSpec,
      sourceSnapshots,
      ...(cmpBrief ? { cmpBrief } : {}),
      ...(targetAt ? { targetAt } : {}),
      ...(publishAt ? { publishAt } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      createdBy: caller.user.id,
      createdAt: at,
    };

    const committed = await deps.store.commitCampaignEdition({
      campaign: nextCampaign,
      edition: nextEdition,
      cells: builtCells,
      sliceApprovals: carriedSliceApprovals,
    });

    if (!committed.reusedIdempotency) {
      await deps.audit(caller.principal, 'campaign.edition.created', `campaign:${campaign.id}`, {
        editionId,
        editionNumber,
        cells: builtCells.length,
        reusedCells: builtCells.filter((c) => Boolean(c.reusedFromEditionId)).length,
        queuedCells: builtCells.filter((c) => !c.reusedFromEditionId).length,
      });
    }

    const finalCells = committed.reusedIdempotency
      ? await deps.store.listCampaignCells(committed.edition.id)
      : builtCells;
    const finalApprovals = committed.reusedIdempotency
      ? await deps.store.listCampaignSliceApprovals(committed.edition.id)
      : carriedSliceApprovals;

    return {
      campaign: nextCampaign,
      edition: committed.edition,
      cells: finalCells,
      sliceApprovals: finalApprovals,
      reusedIdempotency: committed.reusedIdempotency,
    };
  };

  const hydrateCells = async (cells: readonly CampaignCellRecord[], principal: string) => {
    const out: Array<Record<string, unknown>> = [];
    for (const c of cells) {
      const render = c.renderId ? await deps.store.getRender(c.renderId, principal) : null;
      out.push(cellWire(c, render));
    }
    return out;
  };

  const settleSliceApproval = async (approval: Approval, actorId: string): Promise<boolean> => {
    if (approval.subjectType !== 'campaign-slice') return false;
    const slice = await deps.store.findCampaignSliceApprovalByApprovalId(approval.id);
    if (!slice) return true;
    const at = nowIso();
    const nextState: CampaignSliceApprovalRecord['state'] = approval.state === 'approved'
      ? 'approved'
      : approval.state === 'withdrawn'
        ? 'withdrawn'
        : approval.state === 'rejected'
          ? 'rejected'
          : 'pending';
    const currentCells = await deps.store.listCampaignCells(slice.editionId);
    const matched = currentCells.filter((c) => sliceCoversCell(slice, c));
    const currentDigest = computeSliceDigest(matched);
    const finalState = nextState === 'approved' && (matched.length === 0 || currentDigest !== slice.cellsDigest)
      ? 'stale'
      : nextState;
    await deps.store.putCampaignSliceApproval({
      ...slice,
      state: finalState,
      ...(isTerminal(approval.state) ? { decidedBy: actorId } : {}),
      updatedAt: at,
    });
    return true;
  };

  router.add('POST', '/api/v1/campaigns', async (req, res) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
      if (!name) return sendError(res, 400, 'INVALID_INPUT', 'campaign name is required');
      const description = typeof body.description === 'string' && body.description.trim()
        ? body.description.trim().slice(0, 2000)
        : undefined;
      const slug = typeof body.slug === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(body.slug.trim())
        ? body.slug.trim()
        : undefined;
      const targetAt = parseIsoTimestamp(body.targetAt, 'targetAt');
      const publishAt = parseIsoTimestamp(body.publishAt, 'publishAt');
      const specRaw = body.spec && typeof body.spec === 'object' && !Array.isArray(body.spec)
        ? (body.spec as Record<string, unknown>)
        : body;
      const spec = parseCampaignSpec(specRaw);
      const at = nowIso();
      const campaign: CampaignRecord = {
        id: `cmp_${randomId(12)}`,
        principal: caller.principal,
        name,
        ...(description ? { description } : {}),
        ...(slug ? { slug } : {}),
        calendarRev: 1,
        latestEdition: 0,
        spec,
        ...(targetAt ? { targetAt } : {}),
        ...(publishAt ? { publishAt } : {}),
        createdBy: caller.user.id,
        createdAt: at,
        updatedAt: at,
      };
      await deps.store.putCampaign(campaign);
      await deps.audit(caller.principal, 'campaign.created', `campaign:${campaign.id}`, {
        campaignId: campaign.id,
        slug: campaign.slug ?? null,
      });
      sendJson(res, 201, { campaign: campaignWire(campaign) }, {
        location: `/api/v1/campaigns/${campaign.id}`,
        'cache-control': 'private, no-store',
      });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  router.add('GET', '/api/v1/campaigns', async (req, res) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const isAdmin = caller.user.role === 'owner' || caller.user.role === 'admin';
    const list = await deps.store.listCampaigns(isAdmin ? undefined : caller.principal);
    sendJson(res, 200, { campaigns: list.map((c) => campaignWire(c)) });
  }, { delivery: 'person-private' });

  router.add('GET', '/api/v1/campaigns/calendar', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const canSeeAll = caller.user.role === 'owner' || caller.user.role === 'admin' || caller.user.role === 'approver';
      const allCampaigns = await deps.store.listCampaigns(canSeeAll ? undefined : caller.principal);

      const campaignIdFilter = ctx.url.searchParams.get('campaignId')?.trim() || undefined;
      const channelFilter = ctx.url.searchParams.get('channel')?.trim().toLowerCase() || undefined;
      const statusFilterRaw = ctx.url.searchParams.get('status')?.trim() || undefined;
      const statusFilter = statusFilterRaw ? parseScheduleStatus(statusFilterRaw, 'status') : undefined;
      const fromIso = parseIsoTimestamp(ctx.url.searchParams.get('from'), 'from');
      const toIso = parseIsoTimestamp(ctx.url.searchParams.get('to'), 'to');
      const fromMs = fromIso ? Date.parse(fromIso) : undefined;
      const toMs = toIso ? Date.parse(toIso) : undefined;

      const selectedCampaigns = campaignIdFilter
        ? allCampaigns.filter((c) => c.id === campaignIdFilter)
        : allCampaigns;

      const items: WorkCalendarSlotWire[] = [];
      for (const campaign of selectedCampaigns) {
        if (!campaign.latestEdition) continue;
        const editions = await deps.store.listCampaignEditions(campaign.id);
        const latest = editions[0] ?? null;
        if (!latest) continue;
        const [cells, sliceApprovals, deliveries] = await Promise.all([
          deps.store.listCampaignCells(latest.id),
          deps.store.listCampaignSliceApprovals(latest.id),
          deps.store.listCampaignDeliveries(campaign.id),
        ]);
        for (const cell of cells) {
          const wire = buildWorkCalendarSlotWire({
            campaign,
            edition: latest,
            cell,
            sliceApprovals,
            deliveries,
          });
          if (channelFilter) {
            const slotCh = (wire.channel ?? '').toLowerCase();
            const normalizedSlotCh = slotCh === 'twitter' ? 'x' : slotCh;
            const normalizedFilterCh = channelFilter === 'twitter' ? 'x' : channelFilter;
            if (normalizedSlotCh !== normalizedFilterCh) continue;
          }
          if (statusFilter && wire.scheduleStatus !== statusFilter) continue;
          if (fromMs !== undefined || toMs !== undefined) {
            const anchor = wire.publishAt ?? wire.targetAt;
            if (!anchor) continue;
            const anchorMs = Date.parse(anchor);
            if (fromMs !== undefined && anchorMs < fromMs) continue;
            if (toMs !== undefined && anchorMs > toMs) continue;
          }
          items.push(wire);
        }
      }

      const published = items.flatMap((item) => (item.lastDeliveryId ? [item.lastDeliveryId] : []));
      const results = new Map((await deps.store.listDeliveryResults(published)).map((r) => [r.deliveryId, r]));
      for (const item of items) {
        const found = item.lastDeliveryId ? results.get(item.lastDeliveryId) : undefined;
        if (found?.checkedAt) item.results = deliveryResultWire(found);
      }

      items.sort((a, b) => {
        const aWhen = a.publishAt ?? a.targetAt;
        const bWhen = b.publishAt ?? b.targetAt;
        if (aWhen && bWhen) return aWhen.localeCompare(bWhen) || a.campaignId.localeCompare(b.campaignId) || a.cellKey.localeCompare(b.cellKey);
        if (aWhen) return -1;
        if (bWhen) return 1;
        return b.updatedAt.localeCompare(a.updatedAt) || a.campaignId.localeCompare(b.campaignId) || a.cellKey.localeCompare(b.cellKey);
      });

      sendJson(res, 200, {
        items,
        campaigns: allCampaigns.map((c) => ({
          id: c.id,
          name: c.name,
          slug: c.slug ?? null,
          calendarRev: c.calendarRev,
          latestEdition: c.latestEdition,
          publishAt: c.publishAt ?? null,
          updatedAt: c.updatedAt,
        })),
      }, { 'cache-control': 'private, no-store' });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/campaigns/sync-calendar', async (req, res) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
      if (!name) return sendError(res, 400, 'INVALID_INPUT', 'campaign name is required');
      const slug = typeof body.slug === 'string' && body.slug.trim()
        ? (/^[a-z0-9][a-z0-9-]{0,79}$/.test(body.slug.trim())
            ? body.slug.trim()
            : (() => { throw new CampaignHttpError(400, 'INVALID_INPUT', 'slug must be lowercase alphanumeric with hyphens'); })())
        : undefined;
      const description = typeof body.description === 'string' && body.description.trim()
        ? body.description.trim().slice(0, 2000)
        : undefined;

      if (!Array.isArray(body.slots) || body.slots.length < 1 || body.slots.length > MAX_CAMPAIGN_CELLS) {
        return sendError(res, 400, 'INVALID_INPUT', `slots must be an array of 1..${MAX_CAMPAIGN_CELLS} items`);
      }

      const at = nowIso();
      let existingCampaign: CampaignRecord | null = null;
      if (typeof body.campaignId === 'string' && body.campaignId.trim()) {
        const found = await deps.store.getCampaign(body.campaignId.trim());
        if (!found || (found.principal !== caller.principal && caller.user.role !== 'owner' && caller.user.role !== 'admin')) {
          return sendError(res, 404, 'NOT_FOUND', 'campaign not found');
        }
        existingCampaign = found;
      } else if (slug) {
        const callerCampaigns = await deps.store.listCampaigns(caller.principal);
        existingCampaign = callerCampaigns.find((c) => c.slug === slug) ?? null;
      }

      const campaignId = existingCampaign?.id ?? `cmp_${randomId(12)}`;
      const campaignPrincipal = existingCampaign?.principal ?? caller.principal;
      const editions = existingCampaign ? await deps.store.listCampaignEditions(campaignId) : [];
      const priorEdition = editions[0] ?? null;
      const priorCells = priorEdition ? await deps.store.listCampaignCells(priorEdition.id) : [];
      const priorByKey = new Map(priorCells.map((c) => [c.cellKey, c]));
      const priorApprovals = priorEdition ? await deps.store.listCampaignSliceApprovals(priorEdition.id) : [];

      const editionId = priorEdition?.id ?? `ced_${randomId(12)}`;
      const editionNumber = priorEdition?.editionNumber ?? 1;

      const builtCells: CampaignCellRecord[] = [];
      const builtSeeds: CampaignCellSeed[] = [];
      const seenKeys = new Set<string>();

      for (let idx = 0; idx < body.slots.length; idx++) {
        const rawSlot = body.slots[idx];
        if (!rawSlot || typeof rawSlot !== 'object' || Array.isArray(rawSlot)) {
          throw new CampaignHttpError(400, 'INVALID_INPUT', `slots[${idx}] must be an object`);
        }
        const slot = rawSlot as Record<string, unknown>;
        const coords = parseCoordinates(slot.coordinates);
        if (typeof slot.channel === 'string' && slot.channel.trim() && !coords.channel && !/[&=\r\n]/.test(slot.channel.trim())) {
          coords.channel = slot.channel.trim().toLowerCase();
        }
        if (typeof slot.locale === 'string' && slot.locale.trim() && !coords.locale && !/[&=\r\n]/.test(slot.locale.trim())) {
          coords.locale = slot.locale.trim();
        }

        const rawCellKey = typeof slot.cellKey === 'string' && slot.cellKey.trim()
          ? slot.cellKey.trim()
          : typeof slot.uid === 'string' && slot.uid.trim()
            ? slot.uid.trim()
            : undefined;
        const cellKey = rawCellKey ?? formatCellKey(coords, Object.keys(coords).length ? undefined : `slot-${idx + 1}`);
        if (!CELL_KEY_SAFE.test(cellKey)) {
          throw new CampaignHttpError(400, 'INVALID_INPUT', `slots[${idx}] cellKey "${cellKey}" is invalid`);
        }
        if (seenKeys.has(cellKey)) {
          throw new CampaignHttpError(400, 'INVALID_INPUT', `duplicate slot cellKey "${cellKey}"`);
        }
        seenKeys.add(cellKey);

        const toolId = typeof slot.toolId === 'string' ? slot.toolId.trim() : '';
        const format = typeof slot.format === 'string' ? slot.format.trim().toLowerCase() : '';
        if (!toolId || !/^[A-Za-z0-9_.-]{1,128}$/.test(toolId)) {
          throw new CampaignHttpError(400, 'INVALID_INPUT', `slots[${idx}] requires a valid toolId`);
        }
        if (!format || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(format)) {
          throw new CampaignHttpError(400, 'INVALID_INPUT', `slots[${idx}] requires a valid format`);
        }

        const rawInputs = slot.inputs ?? slot.values ?? {};
        if (typeof rawInputs !== 'object' || rawInputs === null || Array.isArray(rawInputs)) {
          throw new CampaignHttpError(400, 'INVALID_INPUT', `slots[${idx}] inputs must be an object`);
        }
        const resolvedInputs = structuredClone(rawInputs) as Record<string, unknown>;
        const watermark = slot.watermark === true;

        const publishAt = parseIsoTimestamp(slot.publishAt, `slots[${idx}].publishAt`);
        const targetAt = parseIsoTimestamp(slot.targetAt, `slots[${idx}].targetAt`);
        const embargoUntil = parseIsoTimestamp(slot.embargoUntil, `slots[${idx}].embargoUntil`);
        const expiresAt = parseIsoTimestamp(slot.expiresAt, `slots[${idx}].expiresAt`);
        validateCellScheduleWindows({ publishAt, embargoUntil, expiresAt, label: `slots[${idx}]` });

        const timezone = parseOptionalTimezone(slot.timezone, `slots[${idx}].timezone`);
        const scheduleStatus = parseScheduleStatus(slot.scheduleStatus ?? slot.status, `slots[${idx}].scheduleStatus`);
        const destinationId = parseOptionalDestinationId(slot.destinationId, `slots[${idx}].destinationId`);
        const assignee = parseOptionalAssignee(slot.assignee, `slots[${idx}].assignee`);

        let explicitPublishedUrl: string | undefined;
        if (slot.publishedUrl !== undefined && slot.publishedUrl !== null && slot.publishedUrl !== '') {
          try {
            explicitPublishedUrl = validateUtmUrl(slot.publishedUrl, `slots[${idx}].publishedUrl`);
          } catch (err) {
            throw new CampaignHttpError(400, 'INVALID_INPUT', (err as Error).message);
          }
        }

        const parsedEditorial = parseCellEditorialOrThrow(slot.editorial);
        if (typeof slot.title === 'string' && slot.title.trim() && !parsedEditorial.title) {
          parsedEditorial.title = slot.title.trim().slice(0, 300);
        }
        if (typeof slot.channel === 'string' && slot.channel.trim() && !parsedEditorial.channel) {
          parsedEditorial.channel = slot.channel.trim().toLowerCase().slice(0, 64);
        }

        const dependencyHash = computeCellDependencyHash({
          toolId,
          format,
          resolvedInputs,
          bindingRowDigest: null,
          watermark,
        });

        const prior = priorByKey.get(cellKey);
        const effectiveStatus = scheduleStatus ?? prior?.scheduleStatus ?? 'planned';
        const effectivePublishedUrl = explicitPublishedUrl ?? prior?.publishedUrl;

        builtCells.push({
          id: prior?.id ?? `ccl_${randomId(12)}`,
          campaignId,
          editionId,
          cellKey,
          coordinates: coords,
          toolId,
          format,
          resolvedInputs,
          watermark,
          dependencyHash,
          ...(prior?.renderId ? { renderId: prior.renderId } : {}),
          ...(prior?.reusedFromEditionId ? { reusedFromEditionId: prior.reusedFromEditionId } : {}),
          ...(targetAt ? { targetAt } : {}),
          ...(publishAt ? { publishAt } : {}),
          editorial: parsedEditorial,
          scheduleStatus: effectiveStatus,
          ...(embargoUntil ? { embargoUntil } : {}),
          ...(expiresAt ? { expiresAt } : {}),
          ...(timezone ? { timezone } : {}),
          ...(destinationId ? { destinationId } : {}),
          ...(assignee ? { assignee } : {}),
          ...(effectivePublishedUrl ? { publishedUrl: effectivePublishedUrl } : {}),
          ...(prior?.publishedAt ? { publishedAt: prior.publishedAt } : {}),
          ...(prior?.lastDeliveryId ? { lastDeliveryId: prior.lastDeliveryId } : {}),
          createdAt: prior?.createdAt ?? at,
          updatedAt: at,
        });

        builtSeeds.push({
          cellKey,
          ...(Object.keys(coords).length ? { coordinates: coords } : {}),
          toolId,
          format,
          inputs: resolvedInputs,
          ...(watermark ? { watermark: true } : {}),
          ...(targetAt ? { targetAt } : {}),
          ...(publishAt ? { publishAt } : {}),
          ...(embargoUntil ? { embargoUntil } : {}),
          ...(expiresAt ? { expiresAt } : {}),
          ...(timezone ? { timezone } : {}),
          scheduleStatus: effectiveStatus,
          ...(destinationId ? { destinationId } : {}),
          ...(assignee ? { assignee } : {}),
          ...(Object.keys(parsedEditorial).length ? { editorial: parsedEditorial } : {}),
        });
      }

      const nextApprovals: CampaignSliceApprovalRecord[] = [];
      for (const priorSa of priorApprovals) {
        const matched = sliceCellsAmong(builtCells, priorSa);
        const nextDigest = computeSliceDigest(matched);
        const anyCellChanged = matched.length === 0
          || nextDigest !== priorSa.cellsDigest
          || matched.some((nextCell) => {
            const oldCell = priorByKey.get(nextCell.cellKey);
            if (!oldCell) return true;
            if (oldCell.dependencyHash !== nextCell.dependencyHash) return true;
            if (editorialApprovalFingerprint(oldCell.editorial) !== editorialApprovalFingerprint(nextCell.editorial)) return true;
            if ((oldCell.publishAt ?? null) !== (nextCell.publishAt ?? null)) return true;
            return false;
          });
        if ((priorSa.state === 'approved' || priorSa.state === 'rejected') && anyCellChanged) {
          nextApprovals.push({
            ...priorSa,
            cellKeys: matched.map((c) => c.cellKey),
            cellsDigest: nextDigest,
            state: 'stale',
            updatedAt: at,
          });
        } else if (priorSa.state === 'pending') {
          // An open request keeps the digest of what was sent for review, so an
          // approval of cells that changed meanwhile settles as stale.
          nextApprovals.push({ ...priorSa, cellKeys: matched.map((c) => c.cellKey) });
        } else {
          nextApprovals.push({
            ...priorSa,
            cellKeys: matched.map((c) => c.cellKey),
            cellsDigest: nextDigest,
          });
        }
      }

      const nextSpec: CampaignSpec = {
        ...(existingCampaign?.spec ?? { schema: 'lolly/campaign-v1' }),
        schema: 'lolly/campaign-v1',
        cells: builtSeeds,
      };

      const earliestPublishAt = builtCells
        .map((c) => c.publishAt)
        .filter((v): v is string => Boolean(v))
        .sort()[0] ?? existingCampaign?.publishAt;

      const nextCampaign: CampaignRecord = {
        id: campaignId,
        principal: campaignPrincipal,
        name,
        ...(description ?? existingCampaign?.description ? { description: description ?? existingCampaign?.description } : {}),
        ...(slug ?? existingCampaign?.slug ? { slug: slug ?? existingCampaign?.slug } : {}),
        calendarRev: existingCampaign?.calendarRev ?? 1,
        latestEdition: editionNumber,
        spec: nextSpec,
        ...(existingCampaign?.targetAt ? { targetAt: existingCampaign.targetAt } : {}),
        ...(earliestPublishAt ? { publishAt: earliestPublishAt } : {}),
        createdBy: existingCampaign?.createdBy ?? caller.user.id,
        createdAt: existingCampaign?.createdAt ?? at,
        updatedAt: at,
      };

      const nextEdition: CampaignEditionRecord = {
        id: editionId,
        campaignId,
        principal: campaignPrincipal,
        editionNumber,
        ...(priorEdition?.parentEditionId ? { parentEditionId: priorEdition.parentEditionId } : {}),
        label: priorEdition?.label ?? 'Calendar coordination',
        spec: nextSpec,
        sourceSnapshots: priorEdition?.sourceSnapshots ?? [],
        ...(priorEdition?.cmpBrief ? { cmpBrief: priorEdition.cmpBrief } : {}),
        ...(priorEdition?.targetAt ? { targetAt: priorEdition.targetAt } : {}),
        ...(earliestPublishAt ? { publishAt: earliestPublishAt } : {}),
        createdBy: priorEdition?.createdBy ?? caller.user.id,
        createdAt: priorEdition?.createdAt ?? at,
      };

      await deps.store.syncCampaignCoordination({
        campaign: nextCampaign,
        edition: nextEdition,
        cells: builtCells,
        sliceApprovals: nextApprovals,
      });

      await deps.audit(caller.principal, 'campaign.calendar.synced', `campaign:${campaignId}`, {
        editionId,
        editionNumber,
        slots: builtCells.length,
        created: !existingCampaign,
      });

      const deliveries = await deps.store.listCampaignDeliveries(campaignId);
      const items = builtCells.map((cell) =>
        buildWorkCalendarSlotWire({
          campaign: nextCampaign,
          edition: nextEdition,
          cell,
          sliceApprovals: nextApprovals,
          deliveries,
        }));

      sendJson(res, existingCampaign ? 200 : 201, {
        campaign: {
          id: nextCampaign.id,
          name: nextCampaign.name,
          slug: nextCampaign.slug ?? null,
          calendarRev: nextCampaign.calendarRev,
          latestEdition: nextCampaign.latestEdition,
          editionId: nextEdition.id,
          editionNumber: nextEdition.editionNumber,
          publishAt: nextCampaign.publishAt ?? null,
          updatedAt: nextCampaign.updatedAt,
        },
        items,
      }, { 'cache-control': 'private, no-store' });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  router.add('GET', '/api/v1/campaigns/:id', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
    if (!campaign) return;
    const editions = await deps.store.listCampaignEditions(campaign.id);
    const latest = editions[0] ?? null;
    const latestCells = latest ? await hydrateCells(await deps.store.listCampaignCells(latest.id), campaign.principal) : [];
    const sliceApprovals = latest ? await deps.store.listCampaignSliceApprovals(latest.id) : [];
    sendJson(res, 200, {
      campaign: campaignWire(campaign, { editions, latestCells, sliceApprovals }),
    });
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/campaigns/:id/editions', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const body = ((await readJson(req, JSON_BODY_DEFAULT_BYTES)) ?? {}) as Record<string, unknown>;
      if (typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }
      const rawKey = req.headers['idempotency-key'];
      if (Array.isArray(rawKey)) return sendError(res, 400, 'INVALID_INPUT', 'one Idempotency-Key required');
      const idempotencyKey = rawKey?.trim() || undefined;
      if (idempotencyKey && idempotencyKey.length > 200) {
        return sendError(res, 400, 'INVALID_INPUT', 'Idempotency-Key must be at most 200 characters');
      }
      const created = await createEditionForCaller(caller, ctx.params.id!, body, idempotencyKey);
      const hydratedCells = await hydrateCells(created.cells, created.campaign.principal);
      const reusedCells = created.cells.filter((c) => Boolean(c.reusedFromEditionId)).length;
      const queuedRenders = created.cells.length - reusedCells;
      sendJson(res, created.reusedIdempotency ? 200 : 202, {
        edition: {
          ...editionSummaryWire(created.edition),
          reusedCells,
          queuedRenders,
          cells: hydratedCells,
          sliceApprovals: created.sliceApprovals,
        },
        reusedCells,
        queuedRenders,
        cells: hydratedCells,
        sliceApprovals: created.sliceApprovals,
      }, {
        location: `/api/v1/campaigns/${created.campaign.id}/editions/${created.edition.id}`,
        'cache-control': 'private, no-store',
      });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  router.add('GET', '/api/v1/campaigns/:id/editions/:editionId', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
    if (!campaign) return;
    const edition = await deps.store.getCampaignEdition(campaign.id, ctx.params.editionId!);
    if (!edition) return sendError(res, 404, 'NOT_FOUND', 'campaign edition not found');
    const cells = await hydrateCells(await deps.store.listCampaignCells(edition.id), campaign.principal);
    const sliceApprovals = await deps.store.listCampaignSliceApprovals(edition.id);
    sendJson(res, 200, {
      edition: {
        ...editionSummaryWire(edition),
        cells,
        sliceApprovals,
      },
      cells,
      sliceApprovals,
    });
  }, { delivery: 'person-private' });

  router.add('GET', '/api/v1/campaigns/:id/diff', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
    if (!campaign) return;
    const fromParam = ctx.url.searchParams.get('from')?.trim();
    const toParam = ctx.url.searchParams.get('to')?.trim();
    if (!fromParam || !toParam) {
      return sendError(res, 400, 'INVALID_INPUT', 'both ?from=<editionA>&to=<editionB> query parameters are required');
    }
    const [editionA, editionB] = await Promise.all([
      deps.store.getCampaignEdition(campaign.id, fromParam),
      deps.store.getCampaignEdition(campaign.id, toParam),
    ]);
    if (!editionA || !editionB) {
      return sendError(res, 404, 'NOT_FOUND', 'one or both editions were not found on this campaign');
    }
    const diff = await diffCampaignEditions(editionA, editionB, { store: deps.store, blobs: deps.blobs });
    sendJson(res, 200, diff);
  }, { delivery: 'person-private' });

  router.add('PATCH', '/api/v1/campaigns/:id/cells/:cellKey', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const campaign = await deps.store.getCampaign(ctx.params.id!);
      if (!campaign || (campaign.principal !== caller.principal && caller.user.role !== 'owner' && caller.user.role !== 'admin')) {
        return sendError(res, 404, 'NOT_FOUND', 'campaign not found');
      }
      const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }

      const queryEdition = ctx.url.searchParams.get('editionId')?.trim();
      const editionRef = queryEdition
        ? queryEdition
        : body.editionId !== undefined
          ? (typeof body.editionId === 'number' || typeof body.editionId === 'string' ? body.editionId : '')
          : campaign.latestEdition;
      if (!editionRef) return sendError(res, 409, 'NO_EDITION', 'campaign has no editions');
      const edition = await deps.store.getCampaignEdition(campaign.id, editionRef);
      if (!edition) return sendError(res, 404, 'NOT_FOUND', 'campaign edition not found');

      const cellKey = ctx.params.cellKey!;
      const existing = await deps.store.getCampaignCell(edition.id, cellKey);
      if (!existing) return sendError(res, 404, 'NOT_FOUND', `cell "${cellKey}" not found in edition`);

      const resolveNullableTimestamp = (key: string, currentVal: string | undefined): string | undefined => {
        if (!Object.hasOwn(body, key)) return currentVal;
        const raw = body[key];
        if (raw === null || raw === '') return undefined;
        return parseIsoTimestamp(raw, key);
      };

      const nextPublishAt = resolveNullableTimestamp('publishAt', existing.publishAt);
      const nextTargetAt = resolveNullableTimestamp('targetAt', existing.targetAt);
      const nextEmbargoUntil = resolveNullableTimestamp('embargoUntil', existing.embargoUntil);
      const nextExpiresAt = resolveNullableTimestamp('expiresAt', existing.expiresAt);
      validateCellScheduleWindows({
        publishAt: nextPublishAt,
        embargoUntil: nextEmbargoUntil,
        expiresAt: nextExpiresAt,
      });

      const nextTimezone = Object.hasOwn(body, 'timezone')
        ? (body.timezone === null || body.timezone === '' ? undefined : parseOptionalTimezone(body.timezone, 'timezone'))
        : existing.timezone;
      const nextDestinationId = Object.hasOwn(body, 'destinationId')
        ? (body.destinationId === null || body.destinationId === '' ? undefined : parseOptionalDestinationId(body.destinationId, 'destinationId'))
        : existing.destinationId;
      const nextAssignee = Object.hasOwn(body, 'assignee')
        ? (body.assignee === null || body.assignee === '' ? undefined : parseOptionalAssignee(body.assignee, 'assignee'))
        : existing.assignee;

      let nextPublishedUrl = existing.publishedUrl;
      if (Object.hasOwn(body, 'publishedUrl')) {
        if (body.publishedUrl === null || body.publishedUrl === '') {
          nextPublishedUrl = undefined;
        } else {
          try {
            nextPublishedUrl = validateUtmUrl(body.publishedUrl, 'publishedUrl');
          } catch (err) {
            throw new CampaignHttpError(400, 'INVALID_INPUT', (err as Error).message);
          }
        }
      }

      const rawStatus = Object.hasOwn(body, 'scheduleStatus')
        ? body.scheduleStatus
        : Object.hasOwn(body, 'status')
          ? body.status
          : undefined;
      const nextScheduleStatus = rawStatus !== undefined
        ? (parseScheduleStatus(rawStatus, 'scheduleStatus') ?? existing.scheduleStatus ?? 'planned')
        : (existing.scheduleStatus ?? 'planned');

      const mergedEditorial: CampaignCellEditorial = { ...(existing.editorial ?? {}) };
      if (Object.hasOwn(body, 'editorial')) {
        if (body.editorial === null) {
          for (const k of Object.keys(mergedEditorial) as Array<keyof CampaignCellEditorial>) {
            delete mergedEditorial[k];
          }
        } else {
          const patchEd = parseCellEditorialOrThrow(body.editorial, { allowEmptyClear: true });
          const rawEd = body.editorial as Record<string, unknown>;
          for (const key of ['title', 'postCopy', 'altText', 'ctaLabel', 'utmUrl', 'firstComment', 'channel', 'contentWarning'] as const) {
            if (!Object.hasOwn(rawEd, key)) continue;
            if (rawEd[key] === null || patchEd[key] === '') {
              delete mergedEditorial[key];
            } else if (patchEd[key] !== undefined) {
              mergedEditorial[key] = patchEd[key];
            }
          }
          if (Object.hasOwn(rawEd, 'aiGenerated')) {
            if (patchEd.aiGenerated) mergedEditorial.aiGenerated = true;
            else delete mergedEditorial.aiGenerated;
          }
          if (Object.hasOwn(rawEd, 'hashtags')) {
            if (rawEd.hashtags === null || (patchEd.hashtags && patchEd.hashtags.length === 0)) {
              delete mergedEditorial.hashtags;
            } else if (patchEd.hashtags) {
              mergedEditorial.hashtags = patchEd.hashtags;
            }
          }
        }
      }
      if (Object.hasOwn(body, 'channel')) {
        if (body.channel === null || body.channel === '') {
          delete mergedEditorial.channel;
        } else if (typeof body.channel === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(body.channel.trim())) {
          mergedEditorial.channel = body.channel.trim().toLowerCase();
        } else {
          throw new CampaignHttpError(400, 'INVALID_INPUT', 'channel is invalid');
        }
      }

      let nextResolvedInputs = existing.resolvedInputs;
      let nextDependencyHash = existing.dependencyHash;
      if (Object.hasOwn(body, 'inputs')) {
        if (!body.inputs || typeof body.inputs !== 'object' || Array.isArray(body.inputs)) {
          throw new CampaignHttpError(400, 'INVALID_INPUT', 'inputs must be an object');
        }
        nextResolvedInputs = structuredClone(body.inputs) as Record<string, unknown>;
        nextDependencyHash = computeCellDependencyHash({
          toolId: existing.toolId,
          format: existing.format,
          resolvedInputs: nextResolvedInputs,
          bindingRowDigest: existing.bindingRowDigest ?? null,
          watermark: existing.watermark,
        });
      }

      const at = nowIso();
      const nextCell: CampaignCellRecord = {
        id: existing.id,
        campaignId: existing.campaignId,
        editionId: existing.editionId,
        cellKey: existing.cellKey,
        coordinates: existing.coordinates,
        toolId: existing.toolId,
        format: existing.format,
        resolvedInputs: nextResolvedInputs,
        ...(existing.bindingRowDigest ? { bindingRowDigest: existing.bindingRowDigest } : {}),
        ...(existing.bindingSourceId ? { bindingSourceId: existing.bindingSourceId } : {}),
        ...(existing.bindingRecordKey ? { bindingRecordKey: existing.bindingRecordKey } : {}),
        watermark: existing.watermark,
        dependencyHash: nextDependencyHash,
        ...(existing.renderId ? { renderId: existing.renderId } : {}),
        ...(existing.reusedFromEditionId ? { reusedFromEditionId: existing.reusedFromEditionId } : {}),
        ...(nextTargetAt ? { targetAt: nextTargetAt } : {}),
        ...(nextPublishAt ? { publishAt: nextPublishAt } : {}),
        editorial: mergedEditorial,
        scheduleStatus: nextScheduleStatus,
        ...(nextEmbargoUntil ? { embargoUntil: nextEmbargoUntil } : {}),
        ...(nextExpiresAt ? { expiresAt: nextExpiresAt } : {}),
        ...(nextTimezone ? { timezone: nextTimezone } : {}),
        ...(nextDestinationId ? { destinationId: nextDestinationId } : {}),
        ...(nextAssignee ? { assignee: nextAssignee } : {}),
        ...(nextPublishedUrl ? { publishedUrl: nextPublishedUrl } : {}),
        ...(existing.publishedAt ? { publishedAt: existing.publishedAt } : {}),
        ...(existing.lastDeliveryId ? { lastDeliveryId: existing.lastDeliveryId } : {}),
        createdAt: existing.createdAt,
        updatedAt: at,
      };

      await deps.store.putCampaignCell(nextCell);
      await deps.store.putCampaign({ ...campaign, updatedAt: at });

      const editorialChanged = editorialApprovalFingerprint(existing.editorial) !== editorialApprovalFingerprint(nextCell.editorial);
      const publishMoved = (existing.publishAt ?? null) !== (nextCell.publishAt ?? null);
      const inputsChanged = existing.dependencyHash !== nextCell.dependencyHash;

      const allCells = await deps.store.listCampaignCells(edition.id);
      let sliceApprovals = await deps.store.listCampaignSliceApprovals(edition.id);
      const invalidatedSlices: string[] = [];

      if (editorialChanged || publishMoved || inputsChanged) {
        for (const sa of sliceApprovals) {
          if (!sliceCoversCell(sa, nextCell) || sa.state !== 'approved') continue;
          const matched = allCells.filter((c) => sliceCoversCell(sa, c));
          const updatedSa: CampaignSliceApprovalRecord = {
            ...sa,
            cellsDigest: computeSliceDigest(matched),
            state: 'stale',
            updatedAt: at,
          };
          await deps.store.putCampaignSliceApproval(updatedSa);
          invalidatedSlices.push(sa.sliceKey);
        }
        if (invalidatedSlices.length) {
          sliceApprovals = await deps.store.listCampaignSliceApprovals(edition.id);
        }
      }

      await deps.audit(caller.principal, 'campaign.cell.updated', `campaign:${campaign.id}`, {
        editionId: edition.id,
        cellKey: nextCell.cellKey,
        scheduleStatus: nextCell.scheduleStatus,
        invalidatedSlices,
      });

      const deliveries = await deps.store.listCampaignDeliveries(campaign.id);
      const wire = buildWorkCalendarSlotWire({
        campaign: { ...campaign, updatedAt: at },
        edition,
        cell: nextCell,
        sliceApprovals,
        deliveries,
      });
      sendJson(res, 200, { cell: wire, invalidatedSlices }, { 'cache-control': 'private, no-store' });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  const handleApproveSlice: Parameters<typeof router.add>[2] = async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
      if (!campaign) return;
      const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }

      let rawSelectorSource: unknown = body.selector;
      if (rawSelectorSource === undefined && typeof body.sliceKey === 'string' && body.sliceKey.includes('=')) {
        const parsedFromKey: Record<string, string> = {};
        for (const pair of body.sliceKey.split('&')) {
          const eq = pair.indexOf('=');
          if (eq > 0) parsedFromKey[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
        }
        rawSelectorSource = parsedFromKey;
      }

      let selector: Record<string, string>;
      try {
        selector = normalizeSliceSelector(rawSelectorSource ?? {});
      } catch (err) {
        return sendError(res, 400, 'INVALID_INPUT', (err as Error).message);
      }

      const editionRef = body.editionId !== undefined
        ? (typeof body.editionId === 'number' || typeof body.editionId === 'string' ? body.editionId : '')
        : campaign.latestEdition;
      if (!editionRef) return sendError(res, 409, 'NO_EDITION', 'campaign has no editions to approve');
      const edition = await deps.store.getCampaignEdition(campaign.id, editionRef);
      if (!edition) return sendError(res, 404, 'NOT_FOUND', 'campaign edition not found');

      const cells = await deps.store.listCampaignCells(edition.id);
      const explicitCellKeys = Array.isArray(body.cellKeys)
        ? new Set(body.cellKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0))
        : null;
      const matched = Object.keys(selector).length === 0 && explicitCellKeys && explicitCellKeys.size > 0
        ? cells.filter((c) => explicitCellKeys.has(c.cellKey)).sort((a, b) => a.cellKey.localeCompare(b.cellKey))
        : matchSliceCells(cells, selector);
      if (!matched.length) {
        return sendError(res, 422, 'EMPTY_SLICE', 'no cells in this edition match the slice selector');
      }

      const explicitSliceName = Object.keys(selector).length === 0
        && typeof body.sliceKey === 'string'
        && /^[A-Za-z0-9_.*=&:-]{1,200}$/.test(body.sliceKey.trim())
        ? body.sliceKey.trim()
        : undefined;
      // '*' says every cell, so a shorter list does not get to use that name.
      const named = explicitSliceName === '*' && matched.length < cells.length ? undefined : explicitSliceName;
      const sliceKey = named ?? (Object.keys(selector).length ? formatSliceKey(selector) : sliceKeyForCells(matched, cells));
      const cellsDigest = computeSliceDigest(matched);
      const targetAt = parseIsoTimestamp(body.targetAt, 'targetAt');
      const comment = typeof body.comment === 'string' && body.comment.trim() ? body.comment.trim().slice(0, 1000) : undefined;
      const chainId = typeof body.chainId === 'string' && body.chainId.trim() ? body.chainId.trim() : undefined;
      const at = nowIso();
      const existing = await deps.store.getCampaignSliceApproval(edition.id, sliceKey);
      // A name that went to an approval chain keeps its cells, so its decision
      // cannot be replaced by one about other work.
      if (existing?.approvalId && existing.cellKeys.slice().sort().join('\n') !== matched.map((c) => c.cellKey).sort().join('\n')) {
        return sendError(res, 409, 'SLICE_NAME_IN_USE', `slice ${sliceKey} went to an approval chain for other cells, so choose another name`);
      }

      if (existing?.state === 'pending' && existing.approvalId && !caller.user.id.startsWith('svc_')) {
        const storedApproval = await deps.store.getApproval(existing.approvalId);
        if (storedApproval && !isTerminal(storedApproval.state)) {
          // The same question the approvals route asks, so a grant that takes
          // the right to approve away counts here too.
          const mayActOnChain = evaluate(
            { userId: caller.user.id, groups: caller.groups, role: caller.user.role as Role },
            'approval.act',
            [`approval:${storedApproval.id}`, `chain:${storedApproval.chainId}`, storedApproval.subjectRef, `campaign:${campaign.id}`, '*'],
            await deps.store.listGrants(),
          );
          if (!mayActOnChain) return sendError(res, 403, 'FORBIDDEN', 'approval.act is required to approve a campaign slice');
          let nextApproval: Approval;
          try {
            nextApproval = applyAction(
              storedApproval,
              { id: caller.user.id, groups: caller.groups },
              'approve',
              comment,
              at,
            );
          } catch (err) {
            const code = (err as { code?: string }).code ?? 'FORBIDDEN';
            return sendError(res, code === 'TERMINAL' ? 409 : 403, code, (err as Error).message);
          }
          const replaced = await replaceApproval(deps.store, storedApproval, nextApproval);
          if (!replaced) return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
          const nextSlice: CampaignSliceApprovalRecord = {
            ...existing,
            cellsDigest,
            cellKeys: matched.map((c) => c.cellKey),
            state: replaced.state === 'approved' ? 'approved' : 'pending',
            ...(replaced.state === 'approved' ? { decidedBy: caller.user.id } : {}),
            ...(comment ? { comment } : {}),
            ...(targetAt ? { targetAt } : {}),
            updatedAt: at,
          };
          await deps.store.putCampaignSliceApproval(nextSlice);
          await deps.audit(caller.principal, 'campaign.slice.approved', `campaign:${campaign.id}`, {
            editionId: edition.id,
            sliceKey,
            cellsDigest,
            state: nextSlice.state,
            approvalId: replaced.id,
          });
          return sendJson(res, 200, { sliceApproval: nextSlice, approvalId: replaced.id });
        }
      }

      if (chainId || caller.user.id.startsWith('svc_')) {
        const effectiveChainId = chainId ?? campaign.spec.approvalChain;
        if (!effectiveChainId) {
          return sendError(res, 403, 'HUMAN_APPROVER_REQUIRED', 'a service token may request slice review on a configured chainId, not sign off directly');
        }
        const chain: Chain | null = await deps.store.getChain(effectiveChainId);
        if (!chain) return sendError(res, 404, 'CHAIN_NOT_FOUND', `no approval chain named ${effectiveChainId}`);
        const approvalId = `apr_${randomId(8)}`;
        const approval = createApproval({
          id: approvalId,
          subjectType: 'campaign-slice',
          subjectRef: `${campaign.id}:${edition.id}:${sliceKey}`,
          title: `Approve slice ${sliceKey} on ${campaign.name} (v${edition.editionNumber})`,
          chain,
          nominees: [],
          createdBy: caller.user.id,
          now: at,
        });
        approval.campaignSlice = {
          campaignId: campaign.id,
          editionId: edition.id,
          sliceKey,
          selector,
          cellsDigest,
          cellCount: matched.length,
        };
        await deps.store.putApproval(approval);
        const sliceRecord: CampaignSliceApprovalRecord = {
          id: existing?.id ?? `csa_${randomId(12)}`,
          campaignId: campaign.id,
          editionId: edition.id,
          sliceKey,
          selector,
          cellKeys: matched.map((c) => c.cellKey),
          cellsDigest,
          state: approval.state === 'approved' ? 'approved' : 'pending',
          approvalId,
          ...(comment ? { comment } : {}),
          ...(targetAt ? { targetAt } : {}),
          createdBy: caller.user.id,
          createdAt: existing?.createdAt ?? at,
          updatedAt: at,
        };
        await deps.store.putCampaignSliceApproval(sliceRecord);
        await deps.audit(caller.principal, 'campaign.slice.requested', `campaign:${campaign.id}`, {
          editionId: edition.id,
          sliceKey,
          cellsDigest,
          approvalId,
          chainId: chain.id,
        });
        return sendJson(res, 202, { sliceApproval: sliceRecord, approvalId });
      }

      const grants = await deps.store.listGrants();
      const mayAct = evaluate(
        { userId: caller.user.id, groups: caller.groups, role: caller.user.role as Role },
        'approval.act',
        [`campaign:${campaign.id}`, '*'],
        grants,
      );
      if (!mayAct) {
        return sendError(res, 403, 'FORBIDDEN', 'approval.act is required to approve a campaign slice directly');
      }
      // With an approval chain in place, whoever made the work or sent the slice
      // to review does not sign it off alone. The chain is the campaign's, or
      // one that these cells went to in this edition or an earlier one.
      const sent = (await deps.store.listSliceApprovalsOfCampaign(campaign.id))
        .filter((sa) => sa.approvalId && matched.some((c) => sliceCoversCell(sa, c)));
      const isMaker = caller.user.id === campaign.createdBy || caller.user.id === edition.createdBy;
      if ((isMaker && (campaign.spec.approvalChain || sent.length)) || sent.some((sa) => sa.createdBy === caller.user.id)) {
        return sendError(res, 403, 'SEPARATION_OF_DUTIES',
          'this work goes through an approval chain, so someone else approves your slice; send chainId to ask for that review');
      }

      const sliceRecord: CampaignSliceApprovalRecord = {
        id: existing?.id ?? `csa_${randomId(12)}`,
        campaignId: campaign.id,
        editionId: edition.id,
        sliceKey,
        selector,
        cellKeys: matched.map((c) => c.cellKey),
        cellsDigest,
        state: 'approved',
        decidedBy: caller.user.id,
        ...(comment ? { comment } : {}),
        ...(targetAt ? { targetAt } : {}),
        createdBy: existing?.createdBy ?? caller.user.id,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      };
      await deps.store.putCampaignSliceApproval(sliceRecord);
      await deps.audit(caller.principal, 'campaign.slice.approved', `campaign:${campaign.id}`, {
        editionId: edition.id,
        sliceKey,
        cellsDigest,
        cellCount: matched.length,
      });
      sendJson(res, 200, { sliceApproval: sliceRecord });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  };
  router.add('POST', '/api/v1/campaigns/:id/slices/approve', handleApproveSlice);
  router.add('POST', '/api/v1/campaigns/:id/approvals', handleApproveSlice);

  router.add('POST', '/api/v1/campaigns/:id/deliveries', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
      if (!campaign) return;
      const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }
      const rawDest = typeof body.destinationId === 'string' ? body.destinationId.trim() : '';
      const destinationId = rawDest.startsWith('org:') ? rawDest.slice(4) : rawDest;
      if (!destinationId) return sendError(res, 400, 'INVALID_INPUT', 'destinationId is required');

      const grants = await deps.store.listGrants();
      const destination = deps.destinations.get(destinationId);
      const mayCreate = evaluate(
        { userId: caller.user.id, groups: caller.groups, role: caller.user.role as Role },
        'delivery.create',
        [`destination:${destinationId}`, '*'],
        grants,
      );
      if (!mayCreate) return sendError(res, 403, 'FORBIDDEN', 'delivery.create is required');
      if (!destination || !destinationAvailableTo(destination, { userId: caller.user.id, groups: caller.groups, role: caller.user.role as Role }, grants)) {
        return sendError(res, 404, 'NOT_FOUND', 'no such delivery destination');
      }
      if (!deps.destinationSecrets.has(destination.id)) {
        return sendError(res, 503, 'DESTINATION_UNAVAILABLE', 'delivery destination credential is not configured');
      }

      const approvalChain = destination.approvalChain ? await deps.store.getChain(destination.approvalChain) : null;
      if (destination.approvalChain && !approvalChain) {
        return sendError(res, 503, 'APPROVAL_CHAIN_UNAVAILABLE', 'the destination approval chain is not configured');
      }
      if (approvalChain && caller.user.id.startsWith('svc_') && !(await deps.approvalAskingToken?.(req))) {
        return sendError(res, 403, 'HUMAN_APPROVAL_REQUIRED', 'this destination requires approvals.request or a member');
      }

      const editionRef = body.editionId !== undefined
        ? (typeof body.editionId === 'number' || typeof body.editionId === 'string' ? body.editionId : '')
        : campaign.latestEdition;
      if (!editionRef) return sendError(res, 409, 'NO_EDITION', 'campaign has no editions to deliver');
      const edition = await deps.store.getCampaignEdition(campaign.id, editionRef);
      if (!edition) return sendError(res, 404, 'NOT_FOUND', 'campaign edition not found');

      const allCells = await deps.store.listCampaignCells(edition.id);
      const selector = body.selector !== undefined ? normalizeSliceSelector(body.selector) : undefined;
      const cellKeysFilter = Array.isArray(body.cellKeys)
        ? new Set(body.cellKeys.filter((k): k is string => typeof k === 'string'))
        : null;

      const selectedCells = allCells.filter((cell) => {
        if (selector && !cellMatchesSelector(cell, selector)) return false;
        if (cellKeysFilter && !cellKeysFilter.has(cell.cellKey)) return false;
        return true;
      });
      if (!selectedCells.length) {
        return sendError(res, 422, 'NO_MATCHING_CELLS', 'no cells in this edition match the delivery selection');
      }

      // Slice review holds cells back once there is any: the campaign names a
      // chain, or this edition or an earlier one has a slice record.
      // `requireApprovedSlice` asks for the same on a campaign that has none.
      const sliceApprovals = await deps.store.listCampaignSliceApprovals(edition.id);
      const reviewed = body.requireApprovedSlice === true || !!campaign.spec.approvalChain || sliceApprovals.length > 0
        || (await deps.store.listSliceApprovalsOfCampaign(campaign.id)).length > 0;
      if (reviewed) {
        const unapproved = selectedCells.find((cell) => !cellIsApproved(cell, sliceApprovals));
        if (unapproved) {
          const refused = sliceApprovals.find((sa) => sa.state === 'rejected' && sliceCoversCell(sa, unapproved));
          return sendError(res, 409, 'SLICE_APPROVAL_REQUIRED', refused
            ? `cell ${unapproved.cellKey} is in slice ${refused.sliceKey}, which was rejected`
            : `cell ${unapproved.cellKey} does not hold a current approved slice`);
        }
      }

      const explicitNotBefore = parseIsoTimestamp(body.deliverNotBefore, 'deliverNotBefore');
      const useCellSchedule = body.useCellSchedule === true;
      const namePrefix = typeof body.namePrefix === 'string' && body.namePrefix.trim()
        ? body.namePrefix.trim().slice(0, 80)
        : (campaign.slug ?? (campaign.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'campaign'));

      const maxBytes = Math.min(deps.maxDeliveryBytes, destination.maxBytes ?? deps.maxDeliveryBytes);
      const version = destinationVersion(destination);
      const deliveryPrincipal = `user:${caller.user.id}`;
      const at = nowIso();
      const nowMs = Date.parse(at);

      const stagedItems: Array<{ cell: CampaignCellRecord; delivery: DeliveryRecord; bytes: Uint8Array; futureScheduled: boolean }> = [];

      for (const cell of selectedCells) {
        const cellScheduleAt = useCellSchedule ? cell.publishAt : undefined;
        const deliverNotBefore = explicitNotBefore ?? cellScheduleAt;

        if (cell.embargoUntil) {
          const embargoMs = Date.parse(cell.embargoUntil);
          if (!deliverNotBefore) {
            if (nowMs < embargoMs) {
              return sendError(
                res,
                409,
                'EMBARGO_ACTIVE',
                `cell ${cell.cellKey} is under embargo until ${cell.embargoUntil}`,
              );
            }
          } else if (Date.parse(deliverNotBefore) < embargoMs) {
            return sendError(
              res,
              409,
              'EMBARGO_ACTIVE',
              `deliverNotBefore (${deliverNotBefore}) precedes cell ${cell.cellKey} embargo (${cell.embargoUntil})`,
            );
          }
        }
        if (cell.expiresAt) {
          const expiresMs = Date.parse(cell.expiresAt);
          const effectiveSendMs = deliverNotBefore ? Date.parse(deliverNotBefore) : nowMs;
          if (effectiveSendMs >= expiresMs) {
            return sendError(
              res,
              409,
              'CELL_EXPIRED',
              `cell ${cell.cellKey} expired at ${cell.expiresAt}`,
            );
          }
        }
        if (!cell.renderId) {
          return sendError(res, 409, 'RENDER_NOT_SUCCEEDED', `cell ${cell.cellKey} has no render`);
        }
        const render = await deps.store.getRender(cell.renderId, campaign.principal);
        if (!render || render.state !== 'succeeded' || !render.output) {
          return sendError(res, 409, 'RENDER_NOT_SUCCEEDED', `render for cell ${cell.cellKey} has not succeeded`);
        }
        if (render.output.revokedAt) return sendError(res, 410, 'OUTPUT_REVOKED', 'Output access ended');
        if (render.output.expiredAt) {
          return sendError(res, 410, 'OUTPUT_EXPIRED', `render output for cell ${cell.cellKey} has expired`);
        }
        const format = render.request.format.toLowerCase();
        if (!destination.formats.includes(format)) {
          return sendError(res, 415, 'FORMAT_NOT_ALLOWED', `${format} is not allowed for destination ${destinationId}`);
        }
        const stored = await deps.blobs.get(render.output.ref);
        if (!stored || !stored.stat.size) {
          return sendError(res, 410, 'OUTPUT_UNAVAILABLE', `retained output for cell ${cell.cellKey} is unavailable`);
        }
        if (stored.stat.size > maxBytes) {
          return sendError(res, 413, 'PAYLOAD_TOO_LARGE', `cell ${cell.cellKey} exceeds the ${maxBytes} byte cap`);
        }
        const buf = await readBlobBody(stored.body, maxBytes);
        const bytes = new Uint8Array(buf);
        const sha256 = sha256Hex(bytes);
        if (bytes.byteLength !== stored.stat.size || sha256 !== render.output.sha256) {
          return sendError(res, 409, 'OUTPUT_INTEGRITY', `cell ${cell.cellKey} output failed integrity verification`);
        }
        const gate = await verifyLollyExport(Buffer.from(bytes), format);
        if (!gate.ok) {
          return sendError(res, 422, 'NOT_LOLLY_EXPORT', gate.detail ?? 'only Lolly exports may be delivered');
        }

        const safeCellLabel = cell.cellKey.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'cell';
        const itemName = selectedCells.length === 1 && typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, 200)
          : `${namePrefix}-v${edition.editionNumber}-${safeCellLabel}`.slice(0, 200);
        const mime = deliveryContentType(format);

        const futureScheduled = Boolean(deliverNotBefore && Date.parse(deliverNotBefore) > nowMs);
        const deliveryId = `del_${randomId(16)}`;
        const approvalId = approvalChain ? `apr_${randomId(8)}` : undefined;

        const packetBuilt = buildReleasePacket({
          deliveryId,
          createdAt: at,
          campaign,
          edition,
          cell,
          render,
          name: itemName,
          format,
          contentType: mime,
          size: bytes.byteLength,
          sha256,
          sliceApprovals,
          deliverNotBefore,
          destinationId,
        });
        await storeReleasePacket(deps.blobs, packetBuilt);

        const requestHash = sha256Hex(canonicalJson({
          destinationId,
          version,
          name: itemName,
          format,
          contentType: mime,
          size: bytes.byteLength,
          sha256,
          sourceRenderId: render.id,
          campaignId: campaign.id,
          editionId: edition.id,
          packetSha256: packetBuilt.sha256,
          deliverNotBefore: deliverNotBefore ?? null,
        }));

        const delivery: DeliveryRecord = {
          id: deliveryId,
          principal: deliveryPrincipal,
          destinationId,
          destinationVersion: version,
          name: itemName,
          format,
          contentType: mime,
          size: bytes.byteLength,
          sha256,
          requestHash,
          sourceRef: render.output.ref,
          sourceRenderId: render.id,
          state: approvalChain ? 'awaiting-approval' : 'queued',
          attempt: 0,
          ...(approvalId ? { approvalId } : {}),
          createdAt: at,
          updatedAt: at,
          ...(deliverNotBefore ? { deliverNotBefore } : {}),
          packetBlobKey: packetBuilt.blobKey,
          packetSha256: packetBuilt.sha256,
          campaignId: campaign.id,
          editionId: edition.id,
        };

        await deps.store.putDelivery(delivery);
        if (approvalChain && approvalId) {
          const approval = createApproval({
            id: approvalId,
            subjectType: 'delivery',
            subjectRef: deliveryId,
            title: `Deliver ${itemName} to ${destination.label}`,
            chain: approvalChain,
            nominees: [],
            createdBy: caller.user.id,
            now: at,
          });
          await deps.store.putApproval(approval);
          const step = currentStep(approval);
          if (step) {
            const users = await deps.store.listUsers();
            void users.filter((u) => !u.disabledAt && u.id !== caller.user.id && isEligible(step, u.groups));
          }
        }
        await deps.audit(deliveryPrincipal, 'delivery.created', `delivery:${deliveryId}`, {
          destinationId,
          campaignId: campaign.id,
          editionId: edition.id,
          cellKey: cell.cellKey,
          size: bytes.byteLength,
          sha256,
          packetSha256: packetBuilt.sha256,
          deliverNotBefore: deliverNotBefore ?? null,
        });

        stagedItems.push({ cell, delivery, bytes, futureScheduled: Boolean(approvalChain) || futureScheduled });
      }

      const results: DeliveryRecord[] = [];
      for (const item of stagedItems) {
        if (item.futureScheduled) {
          await deps.store.putCampaignCell({
            ...item.cell,
            scheduleStatus: 'scheduled',
            destinationId: item.cell.destinationId ?? destinationId,
            lastDeliveryId: item.delivery.id,
            updatedAt: at,
          });
          results.push(item.delivery);
        } else {
          const settled = await deps.runDelivery(item.delivery, item.bytes, at);
          if (settled.state === 'delivered') {
            await deps.store.putCampaignCell({
              ...item.cell,
              scheduleStatus: 'published',
              destinationId: item.cell.destinationId ?? destinationId,
              ...(settled.url ? { publishedUrl: settled.url } : {}),
              publishedAt: settled.deliveredAt ?? at,
              lastDeliveryId: settled.id,
              updatedAt: settled.updatedAt,
            });
          } else {
            await deps.store.putCampaignCell({
              ...item.cell,
              lastDeliveryId: settled.id,
              updatedAt: settled.updatedAt,
            });
          }
          results.push(settled);
        }
      }

      const anyQueued = results.some((r) => r.state === 'queued' || r.state === 'awaiting-approval');
      const allFailed = results.every((r) => r.state === 'failed');
      if (allFailed && results.length === 1) {
        return sendError(res, 502, 'DELIVERY_FAILED', results[0]!.error ?? 'delivery failed', {
          delivery: deps.deliveryWire(results[0]!),
        });
      }
      sendJson(res, anyQueued ? 202 : 201, {
        campaignId: campaign.id,
        editionId: edition.id,
        deliveries: results.map((r) => deps.deliveryWire(r)),
      }, { 'cache-control': 'private, no-store' });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  router.add('POST', '/api/v1/campaigns/:id/calendar-token', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const campaign = await deps.store.getCampaign(ctx.params.id!);
    if (!campaign || (campaign.principal !== caller.principal && caller.user.role !== 'owner' && caller.user.role !== 'admin')) {
      return sendError(res, 404, 'NOT_FOUND', 'campaign not found');
    }
    const body = ((await readJson(req, JSON_BODY_CONTROL_BYTES)) ?? {}) as { ttlDays?: unknown; rotate?: unknown };
    let ttlSec = 90 * 24 * 3600;
    if (body && typeof body === 'object' && body.ttlDays !== undefined) {
      const days = Number(body.ttlDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        return sendError(res, 400, 'INVALID_INPUT', 'ttlDays must be an integer from 1 to 365');
      }
      ttlSec = days * 24 * 3600;
    }
    const at = nowIso();
    const shouldRotate = !(body && typeof body === 'object' && body.rotate === false);
    const updated = shouldRotate
      ? (await deps.store.rotateCampaignCalendarRev(campaign.id, undefined, at)) ?? campaign
      : campaign;
    const token = mintCampaignCalendarToken(updated, deps.linkSecret, ttlSec, Date.parse(at));
    await deps.audit(caller.principal, 'campaign.calendar_token.minted', `campaign:${campaign.id}`, {
      calendarRev: updated.calendarRev,
      rotated: shouldRotate,
    });
    const base = deps.baseUrl.replace(/\/+$/, '');
    sendJson(res, 200, {
      campaignId: updated.id,
      calendarRev: updated.calendarRev,
      token,
      url: `${base}/api/v1/campaigns/${encodeURIComponent(updated.id)}/calendar.ics?token=${encodeURIComponent(token)}`,
    }, { 'cache-control': 'private, no-store' });
  });

  router.add('GET', '/api/v1/campaigns/:id/calendar.ics', async (req, res, ctx) => {
    const campaignId = ctx.params.id!;
    const caller = await deps.authenticate(req);
    let campaign: CampaignRecord | null = null;

    if (caller) {
      const found = await deps.store.getCampaign(campaignId);
      if (!found || !canSeeCampaign(caller, found)) {
        return sendError(res, 404, 'NOT_FOUND', 'campaign not found');
      }
      campaign = found;
    } else {
      const token = ctx.url.searchParams.get('token')?.trim() ?? '';
      if (!token) {
        return sendError(res, 401, 'UNAUTHORIZED', 'authentication or a valid calendar token is required');
      }
      const found = await deps.store.getCampaign(campaignId);
      if (!found || !verifyCampaignCalendarToken(token, found, deps.linkVerifySecrets, nowDate().getTime())) {
        return sendError(res, 401, 'UNAUTHORIZED', 'invalid, expired, or revoked calendar token');
      }
      campaign = found;
    }

    const editions = await deps.store.listCampaignEditions(campaign.id);
    const latest = editions[0] ?? null;
    const cells = latest ? await deps.store.listCampaignCells(latest.id) : [];
    const sliceApprovals = latest ? await deps.store.listCampaignSliceApprovals(latest.id) : [];
    const deliveries = await deps.store.listCampaignDeliveries(campaign.id);
    const ics = serializeCampaignIcs({
      campaign,
      editions,
      cells,
      sliceApprovals,
      deliveries,
      generatedAt: nowIso(),
    });
    const bytes = Buffer.from(ics, 'utf8');
    res.writeHead(200, {
      ...INERT_BYTE_HEADERS,
      'content-type': 'text/calendar; charset=utf-8',
      'content-length': String(bytes.byteLength),
      'content-disposition': `inline; filename="${campaign.slug ?? campaign.id}.ics"`,
    });
    res.end(bytes);
  }, { delivery: 'person-private' });

  return {
    createEditionForPrincipal: async (principal, campaignId, rawBody, idempotencyKey) => {
      const caller = await deps.resolveCallerByPrincipal(principal);
      if (!caller) {
        throw new CampaignHttpError(403, 'PRINCIPAL_UNAVAILABLE', 'bound principal is no longer active');
      }
      return createEditionForCaller(caller, campaignId, rawBody, idempotencyKey);
    },
    settleSliceApproval,
  };
}
