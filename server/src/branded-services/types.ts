// SPDX-License-Identifier: MPL-2.0
/**
 * Isolated public branded services for NGOs and open source projects (Plan 91).
 *
 * Opt-in and disabled by default so the standard SUSE rollout is completely
 * unaffected. Keeps all organisation content, domains, settings, assets, and
 * permissions outside shared engine code.
 */

export const BRANDED_SERVICE_SCHEMA_VERSION = '1.0' as const;

export const UNCOMMITTED_PILOT_NOTICE =
  'Possible 2027 pilot only. No organisation, date, or donation is committed.';

export const ALLOWED_SUBMISSION_FORMATS = ['svg', 'png', 'pdf', 'webp'] as const;
export type SubmissionFormat = (typeof ALLOWED_SUBMISSION_FORMATS)[number];

export const ALLOWED_ASSET_MIME_TYPES = [
  'image/svg+xml',
  'image/png',
  'image/webp',
  'image/jpeg',
  'application/pdf',
] as const;
export type AssetMimeType = (typeof ALLOWED_ASSET_MIME_TYPES)[number];

export interface BrandedServicesConfig {
  /** Disabled by default. While false, no branded service routes or console entries are registered. */
  enabled: boolean;
  /** Default per-organisation submission count ceiling. */
  defaultMaxSubmissionsPerOrg: number;
  /** Default maximum size in bytes for one public submission. */
  defaultMaxSubmissionBytes: number;
  /** Default maximum cumulative submission bytes per organisation. */
  defaultMaxOrgStorageBytes: number;
  /** Default retention window in days for public submissions. */
  defaultRetentionDays: number;
  /** Maximum submission attempts per client key inside the rate window. */
  rateLimitMaxPerWindow: number;
  /** Rate limit window length in seconds. */
  rateLimitWindowSec: number;
  /** Optional directory for persisted branded-services state. */
  stateDir?: string;
}

export const BRANDED_SERVICES_DEFAULTS: BrandedServicesConfig = {
  enabled: false,
  defaultMaxSubmissionsPerOrg: 50,
  defaultMaxSubmissionBytes: 2 * 1024 * 1024,
  defaultMaxOrgStorageBytes: 25 * 1024 * 1024,
  defaultRetentionDays: 30,
  rateLimitMaxPerWindow: 10,
  rateLimitWindowSec: 60,
};

export function brandedServicesConfig(
  config: { brandedServices?: Partial<BrandedServicesConfig> } | undefined,
): BrandedServicesConfig {
  return { ...BRANDED_SERVICES_DEFAULTS, ...(config?.brandedServices ?? {}) };
}

function positiveInt(value: unknown, name: string, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) {
    throw new Error(`brandedServices.${name} must be a whole number from 1 to ${max}`);
  }
  return value as number;
}

export function checkBrandedServicesConfig(value: unknown): BrandedServicesConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('brandedServices must be an object');
  }
  const raw = value as Record<string, unknown>;
  const allowed = new Set([
    'enabled',
    'defaultMaxSubmissionsPerOrg',
    'defaultMaxSubmissionBytes',
    'defaultMaxOrgStorageBytes',
    'defaultRetentionDays',
    'rateLimitMaxPerWindow',
    'rateLimitWindowSec',
    'stateDir',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`brandedServices has an unknown key: ${key}`);
  }
  if (typeof raw.enabled !== 'boolean') {
    throw new Error('brandedServices.enabled must be true or false');
  }
  const defaults = BRANDED_SERVICES_DEFAULTS;
  const defaultMaxSubmissionsPerOrg =
    raw.defaultMaxSubmissionsPerOrg !== undefined
      ? positiveInt(raw.defaultMaxSubmissionsPerOrg, 'defaultMaxSubmissionsPerOrg', 10000)
      : defaults.defaultMaxSubmissionsPerOrg;
  const defaultMaxSubmissionBytes =
    raw.defaultMaxSubmissionBytes !== undefined
      ? positiveInt(raw.defaultMaxSubmissionBytes, 'defaultMaxSubmissionBytes', 16 * 1024 * 1024)
      : defaults.defaultMaxSubmissionBytes;
  const defaultMaxOrgStorageBytes =
    raw.defaultMaxOrgStorageBytes !== undefined
      ? positiveInt(raw.defaultMaxOrgStorageBytes, 'defaultMaxOrgStorageBytes', 512 * 1024 * 1024)
      : defaults.defaultMaxOrgStorageBytes;
  if (defaultMaxOrgStorageBytes < defaultMaxSubmissionBytes) {
    throw new Error('brandedServices.defaultMaxOrgStorageBytes must be at least defaultMaxSubmissionBytes');
  }
  const defaultRetentionDays =
    raw.defaultRetentionDays !== undefined
      ? positiveInt(raw.defaultRetentionDays, 'defaultRetentionDays', 365)
      : defaults.defaultRetentionDays;
  const rateLimitMaxPerWindow =
    raw.rateLimitMaxPerWindow !== undefined
      ? positiveInt(raw.rateLimitMaxPerWindow, 'rateLimitMaxPerWindow', 1000)
      : defaults.rateLimitMaxPerWindow;
  const rateLimitWindowSec =
    raw.rateLimitWindowSec !== undefined
      ? positiveInt(raw.rateLimitWindowSec, 'rateLimitWindowSec', 3600)
      : defaults.rateLimitWindowSec;
  if (raw.stateDir !== undefined && (typeof raw.stateDir !== 'string' || !raw.stateDir.trim())) {
    throw new Error('brandedServices.stateDir must be a non-empty path string');
  }
  return {
    enabled: raw.enabled,
    defaultMaxSubmissionsPerOrg,
    defaultMaxSubmissionBytes,
    defaultMaxOrgStorageBytes,
    defaultRetentionDays,
    rateLimitMaxPerWindow,
    rateLimitWindowSec,
    ...(raw.stateDir !== undefined ? { stateDir: (raw.stateDir as string).trim() } : {}),
  };
}

export interface BrandAssetSource {
  id: string;
  label: string;
  mimeType: AssetMimeType;
  visibility: 'public' | 'private';
  licence: string;
  altText: string;
  lowBandwidthBytes: number;
  /** UTF-8 string for SVG or base64-encoded bytes for binary assets. */
  content: string;
  encoding?: 'utf8' | 'base64';
  revoked?: boolean;
  revokedAt?: string | null;
  revokedReason?: string | null;
}

export interface PublicBrandAsset {
  id: string;
  label: string;
  mimeType: AssetMimeType;
  licence: string;
  altText: string;
  lowBandwidthBytes: number;
  sha256: string;
  url: string;
}

export interface ServiceContact {
  supportEmail: string;
  helpUrl: string;
  accessibilityContact: string;
  responseExpectation: string;
}

export interface ServiceTheme {
  primaryColor: string;
  surfaceColor: string;
  textColor: string;
  logoAssetId: string | null;
  lowBandwidthDefault: boolean;
}

export interface ServiceTranslation {
  locale: string;
  direction: 'ltr' | 'rtl';
  heading: string;
  taskSummary: string;
  localAuthoringLabel: string;
  submissionLabel: string;
  sharedDeviceExitLabel: string;
  staffEntranceLabel: string;
}

export interface ExampleTask {
  id: string;
  title: string;
  mode: 'local-anonymous' | 'scoped-submission';
  toolId: string;
  summary: string;
  printableInstructions: string[];
  accessibleAlternative: string;
  offlineCapable: boolean;
  requiresServerUpload: boolean;
}

export interface FirstUsePolicy {
  organisationName: string;
  task: string;
  staysLocal: string;
  sentToServer: string;
  whoSeesIt: string;
  retentionDays: number;
  whereToGetHelp: string;
  sharedDeviceExit: string;
  separateStaffEntrance: string;
}

export interface OperationalCostEstimate {
  estimatedMonthlyHostingUsd: number | null;
  estimatedAdminHoursPerMonth: number | null;
  currency: string;
  notes: string;
}

export interface GovernanceReadinessRecord {
  commitmentStatus: 'uncommitted-future-pilot';
  notice: string;
  brandAuthority: string;
  assetLicences: string;
  hostingCosts: string;
  maintenanceOwner: string;
  supportBoundaries: string;
  dataResponsibilities: string;
  moderation: string;
  accessibility: string;
  updates: string;
  exitRoute: string;
  operationalCost: OperationalCostEstimate;
  unresolvedCommitments: string[];
}

export interface IntakePolicy {
  enabled: boolean;
  pausedReason: string | null;
  maxSubmissionsPerOrg: number;
  maxSubmissionBytes: number;
  maxOrgStorageBytes: number;
  allowedFormats: SubmissionFormat[];
  retentionDays: number;
  requireReviewBeforeRelease: true;
}

export interface StaffRosterEntry {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface InternalProjectEntry {
  id: string;
  name: string;
  confidentialNotes: string;
}

export interface PrivateOverlayEntry {
  toolId: string;
  lockedFields: Record<string, string>;
  internalOnly: true;
}

export interface OrganisationPackSource {
  schemaVersion: typeof BRANDED_SERVICE_SCHEMA_VERSION;
  orgSlug: string;
  organisationName: string;
  tagline: string;
  domain?: string;
  locale: string;
  translations: ServiceTranslation[];
  theme: ServiceTheme;
  contact: ServiceContact;
  approvedToolIds: string[];
  exampleTasks: ExampleTask[];
  firstUsePolicy: FirstUsePolicy;
  governance: GovernanceReadinessRecord;
  intake: IntakePolicy;
  assets: BrandAssetSource[];
  /** Private fields that MUST be stripped from every public bundle. */
  privateOverlays?: PrivateOverlayEntry[];
  internalProjects?: InternalProjectEntry[];
  staffRoster?: StaffRosterEntry[];
  /** Initial recipient owner (no donor credentials needed). */
  initialRecipientOwner: {
    id: string;
    displayName: string;
  };
}

export interface PublicBrandSubset {
  schemaVersion: typeof BRANDED_SERVICE_SCHEMA_VERSION;
  orgSlug: string;
  revision: number;
  organisationName: string;
  tagline: string;
  locale: string;
  translations: ServiceTranslation[];
  theme: ServiceTheme;
  contact: ServiceContact;
  approvedToolIds: string[];
  exampleTasks: ExampleTask[];
  firstUsePolicy: FirstUsePolicy;
  intakeStatus: {
    enabled: boolean;
    pausedReason: string | null;
    maxSubmissionsPerOrg: number;
    maxSubmissionBytes: number;
    allowedFormats: SubmissionFormat[];
    retentionDays: number;
    requireReviewBeforeRelease: true;
  };
  approvedAssets: PublicBrandAsset[];
  staffEntranceUrl: string;
  recipientAdminUrl: string;
  cacheKey: string;
  etag: string;
  commitmentNotice: string;
}

export interface OfflineAuthoringManifest {
  schemaVersion: typeof BRANDED_SERVICE_SCHEMA_VERSION;
  orgSlug: string;
  revision: number;
  organisationName: string;
  etag: string;
  cacheKey: string;
  localTasks: ExampleTask[];
  approvedAssets: PublicBrandAsset[];
  printableInstructions: string[];
  accessibleAlternatives: string[];
  sharedDeviceExitSteps: string[];
  zeroServerUploadRequired: true;
}

export type SubmissionStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface PublicSubmissionRecord {
  id: string;
  orgSlug: string;
  taskId: string;
  title: string;
  altText: string;
  format: SubmissionFormat;
  sizeBytes: number;
  contentSha256: string | null;
  /** Null once expired and purged by retention. */
  contentBase64: string | null;
  status: SubmissionStatus;
  statusTokenHash: string;
  submittedAt: string;
  expiresAt: string;
  expiredAt: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reviewNote: string | null;
  releasedAt: string | null;
  minimalCollection: {
    collectedFields: string[];
    excludedPii: string[];
  };
}

export interface RecipientAdminRecord {
  id: string;
  orgSlug: string;
  displayName: string;
  role: 'recipient-owner' | 'recipient-admin';
  active: boolean;
  credentialType: 'recipient-local';
  tokenHash: string;
  createdAt: string;
  deactivatedAt: string | null;
}

export interface OrgAuditEntry {
  id: string;
  orgSlug: string;
  at: string;
  actor: string;
  action: string;
  target: string;
  detail: Record<string, unknown>;
}

export interface OrgSupportView {
  orgSlug: string;
  organisationName: string;
  contact: ServiceContact;
  intakeEnabled: boolean;
  intakePausedReason: string | null;
  localAuthoringAvailable: boolean;
  counts: {
    pending: number;
    approved: number;
    rejected: number;
    expired: number;
    activePublicAssets: number;
    revokedAssets: number;
  };
  recentAudit: OrgAuditEntry[];
}

export interface OrgExportBundle {
  exportVersion: '1.0';
  exportedAt: string;
  orgSlug: string;
  revision: number;
  donorCredentialsRequired: false;
  /** Complete portable source pack excluding private staff/project/overlay data and credentials. */
  portablePack: OrganisationPackSource;
  publicBundle: PublicBrandSubset;
  governance: GovernanceReadinessRecord;
  submissions: Array<Omit<PublicSubmissionRecord, 'statusTokenHash'>>;
  audit: OrgAuditEntry[];
  sha256: string;
}
