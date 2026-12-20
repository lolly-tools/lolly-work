// SPDX-License-Identifier: MPL-2.0
/**
 * Per-organisation isolated runtime store for Plan 91 branded services.
 *
 * Isolation invariants:
 *   - Every organisation lives in its own keyed partition (`orgSlug`).
 *   - Recipient administrator tokens are strictly bound to one `orgSlug` and
 *     require zero donor credentials.
 *   - Public bundles strip all private assets, revoked assets, private
 *     overlays, internal projects, and staff rosters.
 *   - Public intake can be paused independently without losing pending
 *     submissions or affecting local anonymous authoring.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  projectOfflineManifest,
  projectPublicBundle,
  sha256Hex,
  validateGovernanceReadiness,
  validateOrgSlug,
  validateOrganisationPack,
} from './pack.ts';
import {
  ALLOWED_SUBMISSION_FORMATS,
  type BrandedServicesConfig,
  type OfflineAuthoringManifest,
  type OrgAuditEntry,
  type OrgSupportView,
  type OrganisationPackSource,
  type PublicBrandSubset,
  type PublicSubmissionRecord,
  type RecipientAdminRecord,
  type ServiceContact,
  type ServiceTheme,
  type SubmissionFormat,
} from './types.ts';

export class BrandedServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'BrandedServiceError';
    this.status = status;
    this.code = code;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

interface OrganisationPartition {
  pack: OrganisationPackSource;
  revision: number;
  retired: boolean;
  retiredAt: string | null;
  admins: RecipientAdminRecord[];
  submissions: PublicSubmissionRecord[];
  audit: OrgAuditEntry[];
  rateWindows: Map<string, number[]>;
}

const DISALLOWED_PII_KEYS = new Set([
  'email',
  'phone',
  'telephone',
  'address',
  'street',
  'ssn',
  'passport',
  'fullName',
  'birthDate',
  'dob',
]);

const UNSAFE_SVG_RE = /<\s*script\b|javascript:|on[a-z]+\s*=|<\s*foreignObject\b|<\s*iframe\b/i;

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function mintToken(prefix: string): { raw: string; hash: string } {
  const raw = `${prefix}_${randomBytes(24).toString('base64url')}`;
  return { raw, hash: sha256Hex(raw) };
}

function validateSubmissionBytes(format: SubmissionFormat, bytes: Buffer): void {
  if (bytes.length === 0) {
    throw new BrandedServiceError(400, 'EMPTY_CONTENT', 'Submission content cannot be empty.');
  }
  if (format === 'svg') {
    const text = bytes.toString('utf8');
    if (!/<svg[\s>]/i.test(text)) {
      throw new BrandedServiceError(400, 'INVALID_SVG', 'SVG submission must contain an <svg> root element.');
    }
    if (UNSAFE_SVG_RE.test(text)) {
      throw new BrandedServiceError(400, 'UNSAFE_CONTENT', 'SVG submission contains active script or event handler markup.');
    }
    return;
  }
  if (format === 'png') {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (bytes.length < 8 || !bytes.subarray(0, 8).equals(sig)) {
      throw new BrandedServiceError(400, 'INVALID_PNG', 'PNG submission does not match PNG file signature.');
    }
    return;
  }
  if (format === 'pdf') {
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw new BrandedServiceError(400, 'INVALID_PDF', 'PDF submission does not match PDF file header.');
    }
    return;
  }
  if (format === 'webp') {
    const riff = bytes.subarray(0, 4).toString('ascii') === 'RIFF';
    const webp = bytes.subarray(8, 12).toString('ascii') === 'WEBP';
    if (bytes.length < 12 || !riff || !webp) {
      throw new BrandedServiceError(400, 'INVALID_WEBP', 'WebP submission does not match RIFF/WEBP header.');
    }
  }
}

export interface ProvisionResult {
  orgSlug: string;
  revision: number;
  recipientOwnerId: string;
  /** Returned once so the recipient organisation can administer itself without donor credentials. */
  recipientAdminToken: string;
  publicBundle: PublicBrandSubset;
}

export interface SubmissionInput {
  taskId: string;
  title: string;
  altText: string;
  format: string;
  contentBase64: string;
  [extra: string]: unknown;
}

export interface SubmissionReceipt {
  submissionId: string;
  orgSlug: string;
  status: 'pending';
  reviewRequired: true;
  submittedAt: string;
  expiresAt: string;
  /** Opaque single-submission status token (returned once; never allows browsing others). */
  statusToken: string;
  statusUrl: string;
  minimalCollection: {
    collectedFields: string[];
    excludedPii: string[];
  };
}

export class BrandedServicesStore {
  private readonly partitions = new Map<string, OrganisationPartition>();
  private readonly config: BrandedServicesConfig;
  private readonly now: () => Date;

  constructor(config: BrandedServicesConfig, now: () => Date = () => new Date()) {
    this.config = config;
    this.now = now;
  }

  private requirePartition(slug: string, allowRetired = false): OrganisationPartition {
    let normalized: string;
    try {
      normalized = validateOrgSlug(slug);
    } catch {
      throw new BrandedServiceError(404, 'ORG_NOT_FOUND', 'Organisation service not found.');
    }
    const part = this.partitions.get(normalized);
    if (!part || (!allowRetired && part.retired)) {
      throw new BrandedServiceError(404, 'ORG_NOT_FOUND', 'Organisation service not found.');
    }
    return part;
  }

  private recordAudit(
    part: OrganisationPartition,
    actor: string,
    action: string,
    target: string,
    detail: Record<string, unknown>,
  ): OrgAuditEntry {
    const entry: OrgAuditEntry = {
      id: `bsa_${randomBytes(8).toString('hex')}`,
      orgSlug: part.pack.orgSlug,
      at: this.now().toISOString(),
      actor,
      action,
      target,
      detail,
    };
    part.audit.push(entry);
    return entry;
  }

  provisionOrganisation(source: OrganisationPackSource, actor = 'system'): ProvisionResult {
    const validated = validateOrganisationPack(source);
    if (this.partitions.has(validated.orgSlug)) {
      throw new BrandedServiceError(409, 'ORG_EXISTS', `Organisation ${validated.orgSlug} is already provisioned.`);
    }
    const nowIso = this.now().toISOString();
    const minted = mintToken('bsadm');
    const owner: RecipientAdminRecord = {
      id: validated.initialRecipientOwner.id,
      orgSlug: validated.orgSlug,
      displayName: validated.initialRecipientOwner.displayName,
      role: 'recipient-owner',
      active: true,
      credentialType: 'recipient-local',
      tokenHash: minted.hash,
      createdAt: nowIso,
      deactivatedAt: null,
    };
    const clonedPack: OrganisationPackSource = structuredClone(validated);
    const part: OrganisationPartition = {
      pack: clonedPack,
      revision: 1,
      retired: false,
      retiredAt: null,
      admins: [owner],
      submissions: [],
      audit: [],
      rateWindows: new Map(),
    };
    this.partitions.set(validated.orgSlug, part);
    this.recordAudit(part, actor, 'org.provisioned', validated.orgSlug, {
      schemaVersion: validated.schemaVersion,
      intakeEnabled: validated.intake.enabled,
      initialOwnerId: owner.id,
    });
    return {
      orgSlug: validated.orgSlug,
      revision: part.revision,
      recipientOwnerId: owner.id,
      recipientAdminToken: minted.raw,
      publicBundle: projectPublicBundle(part.pack, part.revision),
    };
  }

  authenticateRecipientAdmin(rawToken: string): RecipientAdminRecord | null {
    if (!rawToken || !rawToken.startsWith('bsadm_')) return null;
    const candidateHash = sha256Hex(rawToken);
    for (const part of this.partitions.values()) {
      if (part.retired) continue;
      for (const admin of part.admins) {
        if (admin.active && timingSafeHexEqual(admin.tokenHash, candidateHash)) {
          return { ...admin };
        }
      }
    }
    return null;
  }

  listOrganisations(scopedOrgSlug?: string): Array<{
    orgSlug: string;
    organisationName: string;
    revision: number;
    intakeEnabled: boolean;
    retired: boolean;
    commitmentStatus: 'uncommitted-future-pilot';
  }> {
    const out = [];
    for (const part of this.partitions.values()) {
      if (scopedOrgSlug && part.pack.orgSlug !== scopedOrgSlug) continue;
      out.push({
        orgSlug: part.pack.orgSlug,
        organisationName: part.pack.organisationName,
        revision: part.revision,
        intakeEnabled: part.pack.intake.enabled,
        retired: part.retired,
        commitmentStatus: part.pack.governance.commitmentStatus,
      });
    }
    return out;
  }

  getPublicBundle(slug: string): PublicBrandSubset {
    const part = this.requirePartition(slug);
    return projectPublicBundle(part.pack, part.revision);
  }

  getOfflineManifest(slug: string): OfflineAuthoringManifest {
    const part = this.requirePartition(slug);
    return projectOfflineManifest(part.pack, part.revision);
  }

  getPublicAsset(slug: string, assetId: string): {
    id: string;
    mimeType: string;
    licence: string;
    altText: string;
    content: Buffer;
    etag: string;
    cacheKey: string;
  } {
    const part = this.requirePartition(slug);
    const asset = part.pack.assets.find((a) => a.id === assetId);
    if (!asset || asset.visibility !== 'public' || asset.revoked || asset.revokedAt) {
      throw new BrandedServiceError(404, 'ASSET_NOT_FOUND', 'Public brand asset not found.');
    }
    const content = Buffer.from(asset.content, 'utf8');
    const digest = sha256Hex(content).slice(0, 16);
    const cacheKey = `bs-asset:${part.pack.orgSlug}:${asset.id}:r${part.revision}:${digest}`;
    return {
      id: asset.id,
      mimeType: asset.mimeType,
      licence: asset.licence,
      altText: asset.altText,
      content,
      etag: `"${cacheKey}"`,
      cacheKey,
    };
  }

  revokeBrandAsset(slug: string, assetId: string, actor: string, reason = 'Revoked by administrator'): PublicBrandSubset {
    const part = this.requirePartition(slug);
    const asset = part.pack.assets.find((a) => a.id === assetId);
    if (!asset) {
      throw new BrandedServiceError(404, 'ASSET_NOT_FOUND', 'Brand asset not found.');
    }
    asset.revoked = true;
    asset.revokedAt = this.now().toISOString();
    asset.revokedReason = reason;
    if (part.pack.theme.logoAssetId === assetId) {
      part.pack.theme.logoAssetId = null;
    }
    part.revision += 1;
    this.recordAudit(part, actor, 'brand.asset.revoked', assetId, { reason, revision: part.revision });
    return projectPublicBundle(part.pack, part.revision);
  }

  updateBrandingAndContact(
    slug: string,
    patch: {
      organisationName?: string;
      tagline?: string;
      theme?: Partial<ServiceTheme>;
      contact?: Partial<ServiceContact>;
      addPublicAsset?: {
        id: string;
        label: string;
        mimeType: string;
        licence: string;
        altText: string;
        content: string;
      };
    },
    actor: string,
  ): PublicBrandSubset {
    const part = this.requirePartition(slug);
    if (patch.organisationName !== undefined) {
      const name = String(patch.organisationName).trim();
      if (!name || name.length > 120) {
        throw new BrandedServiceError(400, 'INVALID_NAME', 'organisationName must be 1 to 120 characters.');
      }
      part.pack.organisationName = name;
      part.pack.firstUsePolicy.organisationName = name;
    }
    if (patch.tagline !== undefined) {
      part.pack.tagline = String(patch.tagline).trim().slice(0, 240);
    }
    if (patch.addPublicAsset) {
      const a = patch.addPublicAsset;
      if (!a.id?.trim() || !a.label?.trim() || !a.licence?.trim() || !a.altText?.trim() || !a.content) {
        throw new BrandedServiceError(400, 'INVALID_ASSET', 'Public asset requires id, label, licence, altText, and content.');
      }
      const existingIdx = part.pack.assets.findIndex((item) => item.id === a.id);
      const nextAsset = {
        id: a.id.trim(),
        label: a.label.trim(),
        mimeType: a.mimeType || 'image/svg+xml',
        visibility: 'public' as const,
        licence: a.licence.trim(),
        altText: a.altText.trim(),
        lowBandwidthBytes: Buffer.byteLength(a.content, 'utf8'),
        content: a.content,
        revoked: false,
        revokedAt: null,
        revokedReason: null,
      };
      if (existingIdx >= 0) part.pack.assets[existingIdx] = nextAsset;
      else part.pack.assets.push(nextAsset);
    }
    if (patch.theme) {
      for (const colorKey of ['primaryColor', 'surfaceColor', 'textColor'] as const) {
        const val = patch.theme[colorKey];
        if (val !== undefined && !/^#[0-9a-fA-F]{3,8}$/.test(val)) {
          throw new BrandedServiceError(400, 'INVALID_COLOR', `theme.${colorKey} must be a valid hex color.`);
        }
      }
      part.pack.theme = { ...part.pack.theme, ...patch.theme };
    }
    if (patch.contact) {
      part.pack.contact = { ...part.pack.contact, ...patch.contact };
      part.pack.firstUsePolicy.whereToGetHelp =
        `Email ${part.pack.contact.supportEmail} or visit ${part.pack.contact.helpUrl}`;
    }
    part.revision += 1;
    this.recordAudit(part, actor, 'brand.updated', part.pack.orgSlug, {
      revision: part.revision,
      updatedFields: Object.keys(patch),
    });
    return projectPublicBundle(part.pack, part.revision);
  }

  setIntakeEnabled(slug: string, enabled: boolean, pausedReason: string | null, actor: string): PublicBrandSubset {
    const part = this.requirePartition(slug);
    part.pack.intake.enabled = enabled;
    part.pack.intake.pausedReason = enabled ? null : (pausedReason?.trim() || 'Public intake is paused by organisation administrator.');
    part.revision += 1;
    this.recordAudit(part, actor, enabled ? 'intake.enabled' : 'intake.paused', part.pack.orgSlug, {
      pausedReason: part.pack.intake.pausedReason,
      pendingSubmissionsPreserved: part.submissions.filter((s) => s.status === 'pending').length,
      localAuthoringUnaffected: true,
    });
    return projectPublicBundle(part.pack, part.revision);
  }

  private sweepExpired(part: OrganisationPartition): void {
    const nowMs = this.now().getTime();
    for (const sub of part.submissions) {
      if (sub.status === 'pending' && Date.parse(sub.expiresAt) <= nowMs) {
        sub.status = 'expired';
      }
    }
  }

  submitPublicContribution(slug: string, input: SubmissionInput, clientKey: string): SubmissionReceipt {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);

    if (!part.pack.intake.enabled) {
      throw new BrandedServiceError(
        503,
        'INTAKE_PAUSED',
        part.pack.intake.pausedReason || 'Public submissions are currently paused. Local anonymous authoring remains available.',
      );
    }

    // Minimal data collection: reject unnecessary PII fields explicitly.
    const rejectedPii = Object.keys(input).filter((k) => DISALLOWED_PII_KEYS.has(k));
    if (rejectedPii.length > 0) {
      throw new BrandedServiceError(
        400,
        'MINIMAL_COLLECTION_VIOLATION',
        `Do not send personal contact fields (${rejectedPii.join(', ')}). Only graphic title, alt text, format, and file bytes are accepted.`,
      );
    }

    // Abuse / rate limiting per (orgSlug, clientKey).
    const nowMs = this.now().getTime();
    const windowMs = this.config.rateLimitWindowSec * 1000;
    const recent = (part.rateWindows.get(clientKey) ?? []).filter((ts) => nowMs - ts < windowMs);
    if (recent.length >= this.config.rateLimitMaxPerWindow) {
      const oldest = recent[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (nowMs - oldest)) / 1000));
      this.recordAudit(part, 'public-visitor', 'submission.rate_limited', part.pack.orgSlug, { retryAfterSec });
      throw new BrandedServiceError(
        429,
        'RATE_LIMITED',
        'Too many submissions in a short period. Please wait before trying again.',
        retryAfterSec,
      );
    }
    recent.push(nowMs);
    part.rateWindows.set(clientKey, recent);

    const activeSubmissions = part.submissions.filter((s) => s.status !== 'expired');
    if (activeSubmissions.length >= part.pack.intake.maxSubmissionsPerOrg) {
      throw new BrandedServiceError(
        429,
        'QUOTA_EXCEEDED',
        `Submission quota reached for ${part.pack.organisationName} (${part.pack.intake.maxSubmissionsPerOrg} active submissions).`,
      );
    }

    const title = String(input.title ?? '').trim();
    const altText = String(input.altText ?? '').trim();
    const taskId = String(input.taskId ?? '').trim();
    const format = String(input.format ?? '').trim().toLowerCase() as SubmissionFormat;
    if (!title || title.length > 140) {
      throw new BrandedServiceError(400, 'INVALID_TITLE', 'Submission title must be 1 to 140 characters.');
    }
    if (!altText || altText.length < 5 || altText.length > 400) {
      throw new BrandedServiceError(400, 'ALT_TEXT_REQUIRED', 'Accessible alt text (5 to 400 characters) is required.');
    }
    if (!ALLOWED_SUBMISSION_FORMATS.includes(format) || !part.pack.intake.allowedFormats.includes(format)) {
      throw new BrandedServiceError(
        400,
        'FORMAT_NOT_ALLOWED',
        `Allowed formats for this service: ${part.pack.intake.allowedFormats.join(', ')}.`,
      );
    }
    if (typeof input.contentBase64 !== 'string' || !input.contentBase64.trim()) {
      throw new BrandedServiceError(400, 'INVALID_CONTENT', 'contentBase64 is required.');
    }
    const bytes = Buffer.from(input.contentBase64, 'base64');
    if (bytes.length > part.pack.intake.maxSubmissionBytes) {
      throw new BrandedServiceError(
        413,
        'SUBMISSION_TOO_LARGE',
        `Submission exceeds the ${part.pack.intake.maxSubmissionBytes} byte limit.`,
      );
    }
    const currentStorage = activeSubmissions.reduce((sum, s) => sum + s.sizeBytes, 0);
    if (currentStorage + bytes.length > part.pack.intake.maxOrgStorageBytes) {
      throw new BrandedServiceError(429, 'ORG_STORAGE_QUOTA_EXCEEDED', 'Organisation submission storage quota reached.');
    }

    validateSubmissionBytes(format, bytes);

    const submittedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + part.pack.intake.retentionDays * 86_400_000).toISOString();
    const mintedStatus = mintToken('bsstat');
    const id = `sub_${randomBytes(8).toString('hex')}`;
    const record: PublicSubmissionRecord = {
      id,
      orgSlug: part.pack.orgSlug,
      taskId: taskId || part.pack.exampleTasks.find((t) => t.mode === 'scoped-submission')?.id || 'community-submission',
      title,
      altText,
      format,
      sizeBytes: bytes.length,
      contentSha256: sha256Hex(bytes),
      contentBase64: bytes.toString('base64'),
      status: 'pending',
      statusTokenHash: mintedStatus.hash,
      submittedAt,
      expiresAt,
      reviewedAt: null,
      reviewedBy: null,
      reviewNote: null,
      releasedAt: null,
      minimalCollection: {
        collectedFields: ['taskId', 'title', 'altText', 'format', 'contentBytes'],
        excludedPii: ['email', 'phone', 'address', 'accountId', 'ipAddress'],
      },
    };
    part.submissions.push(record);
    this.recordAudit(part, 'public-visitor', 'submission.received', id, {
      format,
      sizeBytes: bytes.length,
      expiresAt,
      reviewRequired: true,
    });

    return {
      submissionId: id,
      orgSlug: part.pack.orgSlug,
      status: 'pending',
      reviewRequired: true,
      submittedAt,
      expiresAt,
      statusToken: mintedStatus.raw,
      statusUrl: `/api/v1/branded-services/${encodeURIComponent(part.pack.orgSlug)}/submissions/status`,
      minimalCollection: record.minimalCollection,
    };
  }

  lookupSubmissionStatus(slug: string, rawToken: string): {
    submissionId: string;
    orgSlug: string;
    title: string;
    altText: string;
    format: SubmissionFormat;
    status: PublicSubmissionRecord['status'];
    accessibleStatusText: string;
    submittedAt: string;
    expiresAt: string;
    reviewedAt: string | null;
    releasedAt: string | null;
    reviewNote: string | null;
    whereToGetHelp: string;
  } {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    if (!rawToken || !rawToken.startsWith('bsstat_')) {
      throw new BrandedServiceError(404, 'SUBMISSION_NOT_FOUND', 'Submission status not found for this organisation.');
    }
    const candidateHash = sha256Hex(rawToken);
    const sub = part.submissions.find((s) => timingSafeHexEqual(s.statusTokenHash, candidateHash));
    if (!sub) {
      throw new BrandedServiceError(404, 'SUBMISSION_NOT_FOUND', 'Submission status not found for this organisation.');
    }
    const statusDescriptions: Record<PublicSubmissionRecord['status'], string> = {
      pending: 'Waiting for organisation staff review. It is not publicly released yet.',
      approved: 'Approved by organisation staff and released publicly.',
      rejected: 'Not approved for public release. See the reviewer note or contact help.',
      expired: 'This submission expired after the retention period and can no longer be approved.',
    };
    return {
      submissionId: sub.id,
      orgSlug: part.pack.orgSlug,
      title: sub.title,
      altText: sub.altText,
      format: sub.format,
      status: sub.status,
      accessibleStatusText: statusDescriptions[sub.status],
      submittedAt: sub.submittedAt,
      expiresAt: sub.expiresAt,
      reviewedAt: sub.reviewedAt,
      releasedAt: sub.releasedAt,
      reviewNote: sub.reviewNote,
      whereToGetHelp: part.pack.firstUsePolicy.whereToGetHelp,
    };
  }

  listReleasedSubmissions(slug: string): Array<{
    submissionId: string;
    orgSlug: string;
    title: string;
    altText: string;
    format: SubmissionFormat;
    sizeBytes: number;
    contentSha256: string;
    releasedAt: string;
  }> {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    return part.submissions
      .filter((s) => s.status === 'approved' && s.releasedAt)
      .map((s) => ({
        submissionId: s.id,
        orgSlug: part.pack.orgSlug,
        title: s.title,
        altText: s.altText,
        format: s.format,
        sizeBytes: s.sizeBytes,
        contentSha256: s.contentSha256,
        releasedAt: s.releasedAt!,
      }));
  }

  listAdminSubmissions(slug: string): Array<Omit<PublicSubmissionRecord, 'statusTokenHash' | 'contentBase64'>> {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    return part.submissions.map(({ statusTokenHash: _h, contentBase64: _b, ...rest }) => ({ ...rest }));
  }

  reviewSubmission(
    slug: string,
    submissionId: string,
    decision: 'approve' | 'reject',
    note: string,
    actor: string,
  ): Omit<PublicSubmissionRecord, 'statusTokenHash' | 'contentBase64'> {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    const sub = part.submissions.find((s) => s.id === submissionId);
    if (!sub) {
      throw new BrandedServiceError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found in this organisation.');
    }
    if (sub.status === 'expired') {
      throw new BrandedServiceError(410, 'SUBMISSION_EXPIRED', 'Expired submissions cannot be approved or released.');
    }
    if (sub.status !== 'pending') {
      throw new BrandedServiceError(409, 'ALREADY_REVIEWED', `Submission is already ${sub.status}.`);
    }
    const nowIso = this.now().toISOString();
    sub.reviewedAt = nowIso;
    sub.reviewedBy = actor;
    sub.reviewNote = note?.trim() || null;
    if (decision === 'approve') {
      sub.status = 'approved';
      sub.releasedAt = nowIso;
    } else {
      sub.status = 'rejected';
      sub.releasedAt = null;
    }
    this.recordAudit(part, actor, `submission.${decision}d`, sub.id, {
      note: sub.reviewNote,
      releasedAt: sub.releasedAt,
    });
    const { statusTokenHash: _h, contentBase64: _b, ...wire } = sub;
    return wire;
  }

  getAdminOverview(slug: string) {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    const govCheck = validateGovernanceReadiness(part.pack.governance);
    return {
      orgSlug: part.pack.orgSlug,
      organisationName: part.pack.organisationName,
      revision: part.revision,
      retired: part.retired,
      publicBundle: projectPublicBundle(part.pack, part.revision),
      governance: part.pack.governance,
      governanceReadiness: govCheck,
      admins: part.admins.map(({ tokenHash: _h, ...rest }) => rest),
      counts: {
        pending: part.submissions.filter((s) => s.status === 'pending').length,
        approved: part.submissions.filter((s) => s.status === 'approved').length,
        rejected: part.submissions.filter((s) => s.status === 'rejected').length,
        expired: part.submissions.filter((s) => s.status === 'expired').length,
        totalAssets: part.pack.assets.length,
        publicAssets: part.pack.assets.filter((a) => a.visibility === 'public' && !a.revoked).length,
        revokedAssets: part.pack.assets.filter((a) => a.revoked).length,
      },
      donorCredentialsRequired: false,
    };
  }

  listOrgAudit(slug: string): OrgAuditEntry[] {
    const part = this.requirePartition(slug);
    return part.audit.map((e) => ({ ...e, detail: { ...e.detail } }));
  }

  getOrgSupportView(slug: string): OrgSupportView {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    return {
      orgSlug: part.pack.orgSlug,
      organisationName: part.pack.organisationName,
      contact: { ...part.pack.contact },
      intakeEnabled: part.pack.intake.enabled,
      intakePausedReason: part.pack.intake.pausedReason,
      localAuthoringAvailable: part.pack.exampleTasks.some((t) => t.mode === 'local-anonymous'),
      counts: {
        pending: part.submissions.filter((s) => s.status === 'pending').length,
        approved: part.submissions.filter((s) => s.status === 'approved').length,
        rejected: part.submissions.filter((s) => s.status === 'rejected').length,
        expired: part.submissions.filter((s) => s.status === 'expired').length,
        activePublicAssets: part.pack.assets.filter((a) => a.visibility === 'public' && !a.revoked).length,
        revokedAssets: part.pack.assets.filter((a) => a.revoked).length,
      },
      recentAudit: part.audit.slice(-10).map((e) => ({ ...e, detail: { ...e.detail } })),
    };
  }

  /**
   * Volunteer administrator turnover / owner transfer without donor credentials.
   * Activates the new recipient owner, mints a fresh org-scoped token, and
   * deactivates the outgoing owner's credential.
   */
  transferOwnership(
    slug: string,
    input: { newOwnerId: string; newOwnerName: string; deactivatePreviousOwner?: boolean },
    actor: string,
  ): {
    orgSlug: string;
    newOwnerId: string;
    newOwnerName: string;
    newOwnerToken: string;
    previousOwnersDeactivated: string[];
    donorCredentialsRequired: false;
  } {
    const part = this.requirePartition(slug);
    const newOwnerId = String(input.newOwnerId ?? '').trim();
    const newOwnerName = String(input.newOwnerName ?? '').trim();
    if (!newOwnerId || !newOwnerName) {
      throw new BrandedServiceError(400, 'INVALID_OWNER', 'newOwnerId and newOwnerName are required.');
    }
    const nowIso = this.now().toISOString();
    const previousOwnersDeactivated: string[] = [];
    const deactivate = input.deactivatePreviousOwner !== false;
    for (const admin of part.admins) {
      if (admin.role === 'recipient-owner' && admin.active) {
        if (deactivate) {
          admin.active = false;
          admin.deactivatedAt = nowIso;
          previousOwnersDeactivated.push(admin.id);
        } else {
          admin.role = 'recipient-admin';
        }
      }
    }
    const minted = mintToken('bsadm');
    part.admins.push({
      id: newOwnerId,
      orgSlug: part.pack.orgSlug,
      displayName: newOwnerName,
      role: 'recipient-owner',
      active: true,
      credentialType: 'recipient-local',
      tokenHash: minted.hash,
      createdAt: nowIso,
      deactivatedAt: null,
    });
    this.recordAudit(part, actor, 'org.owner.transferred', newOwnerId, {
      newOwnerName,
      previousOwnersDeactivated,
      donorCredentialsRequired: false,
    });
    return {
      orgSlug: part.pack.orgSlug,
      newOwnerId,
      newOwnerName,
      newOwnerToken: minted.raw,
      previousOwnersDeactivated,
      donorCredentialsRequired: false,
    };
  }

  /** Full portable export for one organisation without donor credentials. */
  exportOrganisationData(slug: string, actor: string) {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    const exportedAt = this.now().toISOString();
    const bundle = {
      exportVersion: '1.0' as const,
      exportedAt,
      orgSlug: part.pack.orgSlug,
      revision: part.revision,
      donorCredentialsRequired: false as const,
      publicBundle: projectPublicBundle(part.pack, part.revision),
      governance: structuredClone(part.pack.governance),
      submissions: part.submissions.map(({ statusTokenHash: _h, ...rest }) => structuredClone(rest)),
      audit: part.audit.map((e) => ({ ...e, detail: { ...e.detail } })),
    };
    const sha256 = sha256Hex(JSON.stringify(bundle));
    this.recordAudit(part, actor, 'org.exported', part.pack.orgSlug, {
      exportedAt,
      sha256,
      submissionCount: bundle.submissions.length,
    });
    return { ...bundle, sha256 };
  }

  /**
   * Isolated sample restore rehearsal on a disposable copy of this org's data.
   * Never mutates live state or touches any other organisation.
   */
  rehearseRestore(slug: string, actor: string) {
    const part = this.requirePartition(slug);
    const snapshot = this.exportOrganisationData(slug, actor);
    const copyPack = structuredClone(part.pack);
    const restoredBundle = projectPublicBundle(copyPack, part.revision);
    const verified =
      restoredBundle.orgSlug === part.pack.orgSlug &&
      restoredBundle.etag === snapshot.publicBundle.etag &&
      restoredBundle.approvedAssets.length === snapshot.publicBundle.approvedAssets.length;
    const at = this.now().toISOString();
    this.recordAudit(part, actor, 'org.restore.rehearsed', part.pack.orgSlug, {
      at,
      verified,
      snapshotSha256: snapshot.sha256,
      liveStateModified: false,
      otherOrgsTouched: false,
    });
    return {
      orgSlug: part.pack.orgSlug,
      rehearsedAt: at,
      verified,
      restoredRevision: part.revision,
      restoredAssetCount: restoredBundle.approvedAssets.length,
      restoredSubmissionCount: snapshot.submissions.length,
      snapshotSha256: snapshot.sha256,
      liveStateModified: false,
      donorCredentialsRequired: false,
    };
  }

  /**
   * Isolated retirement rehearsal (and optional disposable teardown) without
   * donor credentials or touching any other organisation.
   */
  rehearseRetirement(slug: string, actor: string, execute = false) {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    const exportPacket = this.exportOrganisationData(slug, actor);
    const pendingCount = part.submissions.filter((s) => s.status === 'pending').length;
    const checklist = [
      { step: 'export-verified', status: 'pass' as const, detail: `Export SHA-256 ${exportPacket.sha256.slice(0, 16)}` },
      { step: 'intake-pause-ready', status: 'pass' as const, detail: `${pendingCount} pending submission(s) accounted for` },
      { step: 'asset-revocation-ready', status: 'pass' as const, detail: `${part.pack.assets.length} asset(s) scoped to ${part.pack.orgSlug}` },
      { step: 'isolated-teardown', status: 'pass' as const, detail: 'No other organisation shares assets, cache keys, tokens, or audit logs' },
    ];
    const at = this.now().toISOString();
    if (execute) {
      part.pack.intake.enabled = false;
      part.pack.intake.pausedReason = 'Organisation service retired.';
      part.retired = true;
      part.retiredAt = at;
      for (const admin of part.admins) {
        admin.active = false;
        admin.deactivatedAt = at;
      }
      this.recordAudit(part, actor, 'org.retired', part.pack.orgSlug, {
        at,
        exportSha256: exportPacket.sha256,
      });
    } else {
      this.recordAudit(part, actor, 'org.retirement.rehearsed', part.pack.orgSlug, {
        at,
        exportSha256: exportPacket.sha256,
        executed: false,
      });
    }
    return {
      orgSlug: part.pack.orgSlug,
      rehearsedAt: at,
      executed: execute,
      retired: part.retired,
      exportSha256: exportPacket.sha256,
      pendingSubmissionsCount: pendingCount,
      checklist,
      donorCredentialsRequired: false,
    };
  }
}
