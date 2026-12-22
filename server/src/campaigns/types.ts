// SPDX-License-Identifier: MPL-2.0
import type { DataBinding } from '../automation/bindings.ts';

export interface DataBindingSnapshot {
  source: string;
  provider: string;
  sheet?: string | number;
  sha256: string;
  rowCount: number;
  fetchedAt: string;
}

export interface CmpBriefReference {
  providerId?: string;
  destinationId?: string;
  campaignId?: string;
  taskId?: string;
}

export interface CmpBriefSnapshot {
  campaignId?: string;
  taskId?: string;
  title?: string;
  description?: string;
  fields: Record<string, unknown>;
  targetAt?: string;
  publishAt?: string;
  sha256: string;
  fetchedAt: string;
}

export interface CampaignMatrixOverride {
  match: Record<string, string>;
  toolId?: string;
  format?: string;
  inputs?: Record<string, unknown>;
  watermark?: boolean;
  targetAt?: string;
  publishAt?: string;
}

export const CAMPAIGN_CELL_SCHEDULE_STATUSES = [
  'planned',
  'ready',
  'needs-fix',
  'in-review',
  'approved',
  'scheduled',
  'published',
  'expired',
  'withdrawn',
] as const;

export type CampaignCellScheduleStatus = (typeof CAMPAIGN_CELL_SCHEDULE_STATUSES)[number];

export interface CampaignCellEditorial {
  title?: string;
  postCopy?: string;
  altText?: string;
  ctaLabel?: string;
  utmUrl?: string;
  hashtags?: string[];
  firstComment?: string;
  channel?: string;
  /** The maker states that AI made or changed this piece. Sent as the platform's own label. */
  aiGenerated?: boolean;
  contentWarning?: string;
}

export interface CampaignCellSeed {
  key?: string;
  cellKey?: string;
  coordinates?: Record<string, string>;
  toolId?: string;
  format?: string;
  inputs?: Record<string, unknown>;
  watermark?: boolean;
  targetAt?: string;
  publishAt?: string;
  embargoUntil?: string;
  expiresAt?: string;
  timezone?: string;
  scheduleStatus?: CampaignCellScheduleStatus;
  destinationId?: string;
  assignee?: string;
  editorial?: CampaignCellEditorial;
}

export interface CampaignBindingSpec extends DataBinding {
  keyField?: string;
  coordinateFields?: string[];
  toolField?: string;
  formatField?: string;
}

export interface CampaignMilestone {
  id: string;
  title: string;
  at: string;
}

export interface CampaignSpec {
  schema?: 'lolly/campaign-v1';
  toolId?: string;
  format?: string;
  inputs?: Record<string, unknown>;
  watermark?: boolean;
  axes?: Record<string, string[]>;
  overrides?: CampaignMatrixOverride[];
  cells?: CampaignCellSeed[];
  bind?: CampaignBindingSpec;
  bindings?: CampaignBindingSpec[];
  cmpBrief?: CmpBriefReference;
  approvalChain?: string;
  milestones?: CampaignMilestone[];
}

export interface CampaignRecord {
  id: string;
  principal: string;
  name: string;
  description?: string;
  slug?: string;
  calendarRev: number;
  latestEdition: number;
  spec: CampaignSpec;
  targetAt?: string;
  publishAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CampaignEditionRecord {
  id: string;
  campaignId: string;
  principal: string;
  editionNumber: number;
  parentEditionId?: string;
  label?: string;
  spec: CampaignSpec;
  sourceSnapshots: DataBindingSnapshot[];
  cmpBrief?: CmpBriefSnapshot;
  targetAt?: string;
  publishAt?: string;
  idempotencyKey?: string;
  createdBy: string;
  createdAt: string;
}

export interface CampaignCellRecord {
  id: string;
  campaignId: string;
  editionId: string;
  cellKey: string;
  coordinates: Record<string, string>;
  toolId: string;
  format: string;
  resolvedInputs: Record<string, unknown>;
  bindingRowDigest?: string;
  bindingSourceId?: string;
  bindingRecordKey?: string;
  watermark: boolean;
  dependencyHash: string;
  renderId?: string;
  reusedFromEditionId?: string;
  targetAt?: string;
  publishAt?: string;
  editorial?: CampaignCellEditorial;
  scheduleStatus?: CampaignCellScheduleStatus;
  embargoUntil?: string;
  expiresAt?: string;
  timezone?: string;
  destinationId?: string;
  assignee?: string;
  publishedUrl?: string;
  publishedAt?: string;
  lastDeliveryId?: string;
  createdAt: string;
  updatedAt?: string;
}

export type CampaignSliceApprovalState = 'pending' | 'approved' | 'rejected' | 'stale' | 'withdrawn';

export interface CampaignSliceApprovalRecord {
  id: string;
  campaignId: string;
  editionId: string;
  sliceKey: string;
  selector: Record<string, string>;
  cellKeys: string[];
  cellsDigest: string;
  state: CampaignSliceApprovalState;
  approvalId?: string;
  carriedFromEditionId?: string;
  decidedBy?: string;
  comment?: string;
  targetAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
