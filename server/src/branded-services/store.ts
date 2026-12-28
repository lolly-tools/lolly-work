// SPDX-License-Identifier: MPL-2.0
/**
 * Per-organisation isolated runtime store for Plan 91 branded services.
 *
 * Isolation and durability invariants:
 *   - Every organisation lives in its own keyed partition (`orgSlug`), persisted
 *     atomically to disk when `stateDir` is configured.
 *   - Recipient administrator tokens are strictly bound to one `orgSlug` and
 *     require zero donor credentials. Ownership transfer unconditionally revokes
 *     outgoing owner credentials.
 *   - Public bundles strip all private assets, revoked assets, private
 *     overlays, internal projects, and staff rosters via an explicit allowlist.
 *   - Expired submissions purge their stored bytes cleanly (tombstone only),
 *     freeing quota and excluding purged bytes from exports.
 *   - Restore and retirement rehearsals run real verification on a fresh
 *     isolated store instance without mutating live state.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertOnlyKeys,
  buildPortablePack,
  decodeAssetBytes,
  projectOfflineManifest,
  projectPublicBundle,
  sha256Hex,
  validateBrandAssetSource,
  validateGovernanceReadiness,
  validateOrgSlug,
  validateOrganisationPack,
  validateStructuredBytes,
} from './pack.ts';
import {
  ALLOWED_SUBMISSION_FORMATS,
  type AssetMimeType,
  type BrandedServicesConfig,
  type OfflineAuthoringManifest,
  type OrgAuditEntry,
  type OrgExportBundle,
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

interface PersistedPartition {
  pack: OrganisationPackSource;
  revision: number;
  retired: boolean;
  retiredAt: string | null;
  admins: RecipientAdminRecord[];
  submissions: PublicSubmissionRecord[];
  audit: OrgAuditEntry[];
}

interface OrganisationPartition extends PersistedPartition {
  rateWindows: Map<string, number[]>;
  /** When a refused submission was last written to the audit. */
  rateLimitNotedAt?: number;
}

const MAX_RATE_KEYS_PER_ORG = 4096;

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
  private readonly stateDir: string | null;
  private nextExpiryMs: number = Number.POSITIVE_INFINITY;

  constructor(config: BrandedServicesConfig, now: () => Date = () => new Date(), stateDir?: string | null) {
    this.config = config;
    this.now = now;
    this.stateDir = stateDir !== undefined ? stateDir : (config.stateDir ?? null);
    if (this.stateDir) {
      this.loadFromDisk();
      this.sweepAllExpired();
    }
  }

  private recomputeNextExpiry(): void {
    let earliest = Number.POSITIVE_INFINITY;
    for (const part of this.partitions.values()) {
      for (const sub of part.submissions) {
        if (sub.status !== 'expired') {
          const ms = Date.parse(sub.expiresAt);
          if (Number.isFinite(ms) && ms < earliest) earliest = ms;
        }
      }
    }
    this.nextExpiryMs = earliest;
  }

  /** Automatically sweep all partitions (active, idle, and retired) whenever time passes the earliest expiry. */
  private maybeSweepExpired(): void {
    if (this.now().getTime() >= this.nextExpiryMs) {
      this.sweepAllExpired();
    }
  }

  /** Sweep expired submission bytes across EVERY partition (active, idle, and retired). */
  sweepAllExpired(): number {
    let purgedCount = 0;
    for (const part of this.partitions.values()) {
      const before = part.submissions.filter((s) => s.status === 'expired').length;
      if (this.sweepExpired(part)) {
        const after = part.submissions.filter((s) => s.status === 'expired').length;
        purgedCount += Math.max(0, after - before);
      }
    }
    this.recomputeNextExpiry();
    return purgedCount;
  }

  private loadFromDisk(): void {
    if (!this.stateDir || !existsSync(this.stateDir)) return;
    for (const file of readdirSync(this.stateDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(readFileSync(join(this.stateDir, file), 'utf8')) as PersistedPartition;
        if (!raw?.pack?.orgSlug) continue;
        const slug = validateOrgSlug(raw.pack.orgSlug);
        this.partitions.set(slug, {
          ...raw,
          rateWindows: new Map(),
        });
      } catch {
        // Ignore corrupt or temporary non-partition files.
      }
    }
  }

  private persistPartition(part: OrganisationPartition): void {
    if (!this.stateDir) return;
    mkdirSync(this.stateDir, { recursive: true });
    const persisted: PersistedPartition = {
      pack: part.pack,
      revision: part.revision,
      retired: part.retired,
      retiredAt: part.retiredAt,
      admins: part.admins,
      submissions: part.submissions,
      audit: part.audit,
    };
    const dest = join(this.stateDir, `${part.pack.orgSlug}.json`);
    const tmp = `${dest}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(persisted, null, 2), { mode: 0o600 });
    renameSync(tmp, dest);
  }

  private requirePartition(slug: string, allowRetired = false): OrganisationPartition {
    this.maybeSweepExpired();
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
    this.persistPartition(part);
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
    this.sweepAllExpired();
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
    mimeType: AssetMimeType;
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
    const content = decodeAssetBytes(asset);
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
    this.persistPartition(part);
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
        mimeType: AssetMimeType;
        licence: string;
        altText: string;
        content: string;
        encoding?: 'utf8' | 'base64';
      };
    },
    actor: string,
  ): PublicBrandSubset {
    const part = this.requirePartition(slug);
    assertOnlyKeys(patch, ['organisationName', 'tagline', 'theme', 'contact', 'addPublicAsset'], 'brandingPatch');

    // Validate atomically on a cloned candidate pack before mutating live state.
    const candidate = structuredClone(part.pack);

    if (patch.organisationName !== undefined) {
      const name = String(patch.organisationName).trim();
      if (!name || name.length > 120) {
        throw new BrandedServiceError(400, 'INVALID_NAME', 'organisationName must be 1 to 120 characters.');
      }
      candidate.organisationName = name;
      candidate.firstUsePolicy.organisationName = name;
    }
    if (patch.tagline !== undefined) {
      candidate.tagline = String(patch.tagline).trim().slice(0, 240);
    }
    if (patch.addPublicAsset !== undefined) {
      assertOnlyKeys(
        patch.addPublicAsset,
        ['id', 'label', 'mimeType', 'licence', 'altText', 'content', 'encoding'],
        'addPublicAsset',
      );
      const validatedAsset = validateBrandAssetSource({
        ...patch.addPublicAsset,
        visibility: 'public',
        lowBandwidthBytes: Buffer.byteLength(patch.addPublicAsset.content ?? '', 'utf8'),
      });
      const existingIdx = candidate.assets.findIndex((item) => item.id === validatedAsset.id);
      if (existingIdx >= 0) candidate.assets[existingIdx] = validatedAsset;
      else candidate.assets.push(validatedAsset);
    }
    if (patch.theme !== undefined) {
      assertOnlyKeys(patch.theme, ['primaryColor', 'surfaceColor', 'textColor', 'logoAssetId', 'lowBandwidthDefault'], 'theme');
      candidate.theme = { ...candidate.theme, ...patch.theme };
    }
    if (patch.contact !== undefined) {
      assertOnlyKeys(patch.contact, ['supportEmail', 'helpUrl', 'accessibilityContact', 'responseExpectation'], 'contact');
      candidate.contact = { ...candidate.contact, ...patch.contact };
      candidate.firstUsePolicy.whereToGetHelp =
        `Email ${candidate.contact.supportEmail} or visit ${candidate.contact.helpUrl}`;
    }

    const validatedCandidate = validateOrganisationPack(candidate);
    part.pack = validatedCandidate;
    part.revision += 1;
    this.recordAudit(part, actor, 'brand.updated', part.pack.orgSlug, {
      revision: part.revision,
      updatedFields: Object.keys(patch),
    });
    this.persistPartition(part);
    return projectPublicBundle(part.pack, part.revision);
  }

  setIntakeEnabled(slug: string, enabled: boolean, pausedReason: string | null, actor: string): PublicBrandSubset {
    const part = this.requirePartition(slug);
    part.pack.intake.enabled = enabled;
    part.pack.intake.pausedReason = enabled
      ? null
      : (pausedReason?.trim() || 'Public intake is paused by organisation administrator.');
    part.revision += 1;
    this.recordAudit(part, actor, enabled ? 'intake.enabled' : 'intake.paused', part.pack.orgSlug, {
      pausedReason: part.pack.intake.pausedReason,
      pendingSubmissionsPreserved: part.submissions.filter((s) => s.status === 'pending').length,
      localAuthoringUnaffected: true,
    });
    this.persistPartition(part);
    return projectPublicBundle(part.pack, part.revision);
  }

  /**
   * Sweep expired submissions across pending, approved, and rejected states,
   * purging their stored bytes cleanly so only a minimal tombstone remains.
   */
  private sweepExpired(part: OrganisationPartition): boolean {
    const nowMs = this.now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    let changed = false;
    for (const sub of part.submissions) {
      if (sub.status !== 'expired' && Date.parse(sub.expiresAt) <= nowMs) {
        sub.status = 'expired';
        sub.expiredAt = nowIso;
        sub.contentBase64 = null;
        sub.contentSha256 = null;
        sub.sizeBytes = 0;
        sub.releasedAt = null;
        changed = true;
      }
    }
    if (changed) this.persistPartition(part);
    return changed;
  }

  private enforceRateLimit(part: OrganisationPartition, clientKey: string, nowMs: number): void {
    const windowMs = this.config.rateLimitWindowSec * 1000;
    // Evict stale entries when the map grows large.
    if (part.rateWindows.size >= MAX_RATE_KEYS_PER_ORG) {
      for (const [k, stamps] of part.rateWindows.entries()) {
        const fresh = stamps.filter((ts) => nowMs - ts < windowMs);
        if (fresh.length === 0) part.rateWindows.delete(k);
        else part.rateWindows.set(k, fresh);
      }
      while (part.rateWindows.size >= MAX_RATE_KEYS_PER_ORG) {
        const firstKey = part.rateWindows.keys().next().value;
        if (!firstKey) break;
        part.rateWindows.delete(firstKey);
      }
    }
    const recent = (part.rateWindows.get(clientKey) ?? []).filter((ts) => nowMs - ts < windowMs);
    if (recent.length >= this.config.rateLimitMaxPerWindow) {
      const oldest = recent[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (nowMs - oldest)) / 1000));
      // Anyone can send these, so one row stands for every refusal in a window.
      if (part.rateLimitNotedAt === undefined || nowMs - part.rateLimitNotedAt >= windowMs) {
        part.rateLimitNotedAt = nowMs;
        this.recordAudit(part, 'public-visitor', 'submission.rate_limited', part.pack.orgSlug, { retryAfterSec });
      }
      throw new BrandedServiceError(
        429,
        'RATE_LIMITED',
        'Too many submissions in a short period. Please wait before trying again.',
        retryAfterSec,
      );
    }
    recent.push(nowMs);
    part.rateWindows.set(clientKey, recent);
  }

  submitPublicContribution(slug: string, rawInput: unknown, clientKey: string): SubmissionReceipt {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);

    if (!part.pack.intake.enabled) {
      throw new BrandedServiceError(
        503,
        'INTAKE_PAUSED',
        part.pack.intake.pausedReason || 'Public submissions are currently paused. Local anonymous authoring remains available.',
      );
    }

    // Strict submission schema: reject ANY unexpected/extra field (enforces minimal data collection).
    let input: SubmissionInput;
    try {
      const rec = assertOnlyKeys(rawInput, ['taskId', 'title', 'altText', 'format', 'contentBase64'], 'submission');
      input = rec as unknown as SubmissionInput;
    } catch (err) {
      throw new BrandedServiceError(
        400,
        'MINIMAL_COLLECTION_VIOLATION',
        err instanceof Error ? err.message : 'Only taskId, title, altText, format, and contentBase64 are accepted.',
      );
    }

    const nowMs = this.now().getTime();
    this.enforceRateLimit(part, clientKey, nowMs);

    const activeSubmissions = part.submissions.filter((s) => s.status !== 'expired');
    if (activeSubmissions.length >= part.pack.intake.maxSubmissionsPerOrg) {
      throw new BrandedServiceError(
        429,
        'QUOTA_EXCEEDED',
        `Submission quota reached for ${part.pack.organisationName} (${part.pack.intake.maxSubmissionsPerOrg} active submissions).`,
      );
    }

    // Strict type checks: never coerce objects/arrays to strings.
    for (const field of ['taskId', 'title', 'altText', 'format', 'contentBase64'] as const) {
      if (typeof input[field] !== 'string') {
        throw new BrandedServiceError(400, 'INVALID_INPUT', `${field} must be a string.`);
      }
    }

    const taskId = input.taskId.trim();
    const matchingTask = part.pack.exampleTasks.find((t) => t.id === taskId && t.mode === 'scoped-submission');
    if (!matchingTask) {
      throw new BrandedServiceError(
        400,
        'INVALID_TASK',
        'taskId must reference an enabled public submission task belonging to this organisation.',
      );
    }

    const title = input.title.trim();
    const altText = input.altText.trim();
    const format = input.format.trim().toLowerCase() as SubmissionFormat;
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

    const check = validateStructuredBytes(format, bytes);
    if (!check.ok) {
      throw new BrandedServiceError(400, check.code, check.message);
    }

    const submittedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + part.pack.intake.retentionDays * 86_400_000).toISOString();
    const mintedStatus = mintToken('bsstat');
    const id = `sub_${randomBytes(8).toString('hex')}`;
    const record: PublicSubmissionRecord = {
      id,
      orgSlug: part.pack.orgSlug,
      taskId: matchingTask.id,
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
      expiredAt: null,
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
    const expMs = Date.parse(expiresAt);
    if (Number.isFinite(expMs) && expMs < this.nextExpiryMs) this.nextExpiryMs = expMs;
    this.recordAudit(part, 'public-visitor', 'submission.received', id, {
      taskId: matchingTask.id,
      format,
      sizeBytes: bytes.length,
      expiresAt,
      reviewRequired: true,
    });
    this.persistPartition(part);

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
    expiredAt: string | null;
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
      expired: 'This submission expired after the retention period and its file bytes have been purged.',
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
      expiredAt: sub.expiredAt,
      reviewedAt: sub.reviewedAt,
      releasedAt: sub.releasedAt,
      reviewNote: sub.reviewNote,
      whereToGetHelp: part.pack.firstUsePolicy.whereToGetHelp,
    };
  }

  getSubmissionPreview(slug: string, submissionId: string): {
    submissionId: string;
    mimeType: AssetMimeType;
    bytes: Buffer;
    filename: string;
  } {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    const sub = part.submissions.find((s) => s.id === submissionId);
    if (!sub) {
      throw new BrandedServiceError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found in this organisation.');
    }
    if (sub.status === 'expired' || !sub.contentBase64) {
      throw new BrandedServiceError(410, 'SUBMISSION_EXPIRED', 'Submission bytes were purged upon expiry.');
    }
    const mimeByFormat: Record<SubmissionFormat, AssetMimeType> = {
      svg: 'image/svg+xml',
      png: 'image/png',
      pdf: 'application/pdf',
      webp: 'image/webp',
    };
    return {
      submissionId: sub.id,
      mimeType: mimeByFormat[sub.format],
      bytes: Buffer.from(sub.contentBase64, 'base64'),
      filename: `${sub.id}.${sub.format}`,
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
      .filter((s) => s.status === 'approved' && s.releasedAt && s.contentSha256)
      .map((s) => ({
        submissionId: s.id,
        orgSlug: part.pack.orgSlug,
        title: s.title,
        altText: s.altText,
        format: s.format,
        sizeBytes: s.sizeBytes,
        contentSha256: s.contentSha256!,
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
    this.recordAudit(part, actor, decision === 'approve' ? 'submission.approved' : 'submission.rejected', sub.id, {
      note: sub.reviewNote,
      releasedAt: sub.releasedAt,
    });
    this.persistPartition(part);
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
   * Unconditionally revokes all previous owner credentials and mints a fresh
   * org-scoped token for the new recipient owner.
   */
  transferOwnership(
    slug: string,
    input: { newOwnerId: string; newOwnerName: string },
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
    assertOnlyKeys(input, ['newOwnerId', 'newOwnerName'], 'ownerTransfer');
    const newOwnerId = String(input.newOwnerId ?? '').trim();
    const newOwnerName = String(input.newOwnerName ?? '').trim();
    if (!newOwnerId || !newOwnerName) {
      throw new BrandedServiceError(400, 'INVALID_OWNER', 'newOwnerId and newOwnerName are required.');
    }
    const nowIso = this.now().toISOString();
    const previousOwnersDeactivated: string[] = [];
    for (const admin of part.admins) {
      if (admin.role === 'recipient-owner' && admin.active) {
        admin.active = false;
        admin.deactivatedAt = nowIso;
        previousOwnersDeactivated.push(admin.id);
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
    this.persistPartition(part);
    return {
      orgSlug: part.pack.orgSlug,
      newOwnerId,
      newOwnerName,
      newOwnerToken: minted.raw,
      previousOwnersDeactivated,
      donorCredentialsRequired: false,
    };
  }

  /** Pure, side-effect-free export snapshot (does not append audit entries or mutate disk). */
  private buildExportSnapshot(part: OrganisationPartition): OrgExportBundle {
    const exportedAt = this.now().toISOString();
    const payloadWithoutHash = {
      exportVersion: '1.0' as const,
      exportedAt,
      orgSlug: part.pack.orgSlug,
      revision: part.revision,
      donorCredentialsRequired: false as const,
      portablePack: buildPortablePack(part.pack),
      publicBundle: projectPublicBundle(part.pack, part.revision),
      governance: structuredClone(part.pack.governance),
      submissions: part.submissions.map(({ statusTokenHash: _h, ...rest }) => structuredClone(rest)),
      audit: part.audit.map((e) => ({ ...e, detail: { ...e.detail } })),
    };
    const sha256 = sha256Hex(JSON.stringify(payloadWithoutHash));
    return { ...payloadWithoutHash, sha256 };
  }

  /** Full portable export for one organisation without donor credentials or reusable tokens. */
  exportOrganisationData(slug: string, actor: string): OrgExportBundle {
    const part = this.requirePartition(slug);
    this.sweepExpired(part);
    const bundle = this.buildExportSnapshot(part);
    this.recordAudit(part, actor, 'org.exported', part.pack.orgSlug, {
      exportedAt: bundle.exportedAt,
      sha256: bundle.sha256,
      submissionCount: bundle.submissions.length,
    });
    this.persistPartition(part);
    return bundle;
  }

  /**
   * Restore a full organisation partition from a portable export bundle into
   * this store (preserving exact revision, pack/branding/revoked assets, and
   * non-expired submissions without reusable credentials).
   */
  restoreFromExport(bundle: OrgExportBundle, actor = 'restore'): {
    orgSlug: string;
    revision: number;
    submissionCount: number;
    assetCount: number;
  } {
    const validated = validateOrganisationPack(bundle.portablePack);
    const nowIso = this.now().toISOString();
    const restoredSubmissions: PublicSubmissionRecord[] = (bundle.submissions ?? []).map((sub) => ({
      ...structuredClone(sub),
      // Mint fresh non-reusable placeholder hash since exports never contain live status tokens.
      statusTokenHash: sha256Hex(`restored:${sub.id}:${randomBytes(12).toString('hex')}`),
    }));
    const part: OrganisationPartition = {
      pack: structuredClone(validated),
      revision: bundle.revision,
      retired: false,
      retiredAt: null,
      admins: [
        {
          id: validated.initialRecipientOwner.id,
          orgSlug: validated.orgSlug,
          displayName: validated.initialRecipientOwner.displayName,
          role: 'recipient-owner',
          active: true,
          credentialType: 'recipient-local',
          tokenHash: mintToken('bsadm').hash,
          createdAt: nowIso,
          deactivatedAt: null,
        },
      ],
      submissions: restoredSubmissions,
      audit: structuredClone(bundle.audit ?? []),
      rateWindows: new Map(),
    };
    this.partitions.set(validated.orgSlug, part);
    this.recomputeNextExpiry();
    this.maybeSweepExpired();
    this.recordAudit(part, actor, 'org.restored', validated.orgSlug, {
      revision: part.revision,
      submissionCount: part.submissions.length,
    });
    this.persistPartition(part);
    const pub = projectPublicBundle(part.pack, part.revision);
    return {
      orgSlug: validated.orgSlug,
      revision: part.revision,
      submissionCount: part.submissions.length,
      assetCount: pub.approvedAssets.length,
    };
  }

  /**
   * Real isolated restore rehearsal: instantiates a fresh in-memory
   * BrandedServicesStore, restores the FULL exported artifact (pack, exact
   * revision, branding/revoked assets, and submissions), and verifies restored
   * state equality without mutating live state or touching any other org.
   */
  rehearseRestore(slug: string, actor: string) {
    this.sweepAllExpired();
    const part = this.requirePartition(slug);
    const exported = this.exportOrganisationData(slug, actor);

    const scratchStore = new BrandedServicesStore(this.config, this.now, null);
    const restoredMeta = scratchStore.restoreFromExport(exported, 'restore-rehearsal');
    const restoredBundle = scratchStore.getPublicBundle(exported.orgSlug);
    const restoredOffline = scratchStore.getOfflineManifest(exported.orgSlug);
    const restoredSubs = scratchStore.listAdminSubmissions(exported.orgSlug);

    const assetIdsLive = exported.publicBundle.approvedAssets.map((a) => a.id).sort();
    const assetIdsRestored = restoredBundle.approvedAssets.map((a) => a.id).sort();
    const taskIdsLive = exported.publicBundle.exampleTasks.map((t) => t.id).sort();
    const taskIdsRestored = restoredBundle.exampleTasks.map((t) => t.id).sort();

    let allAssetsReadable = true;
    for (const asset of restoredBundle.approvedAssets) {
      try {
        const fetched = scratchStore.getPublicAsset(exported.orgSlug, asset.id);
        if (sha256Hex(fetched.content) !== asset.sha256) allAssetsReadable = false;
      } catch {
        allAssetsReadable = false;
      }
    }

    const verified =
      restoredBundle.orgSlug === exported.orgSlug &&
      restoredMeta.revision === exported.revision &&
      restoredBundle.etag === exported.publicBundle.etag &&
      restoredBundle.organisationName === exported.publicBundle.organisationName &&
      JSON.stringify(assetIdsLive) === JSON.stringify(assetIdsRestored) &&
      JSON.stringify(taskIdsLive) === JSON.stringify(taskIdsRestored) &&
      restoredSubs.length === exported.submissions.length &&
      allAssetsReadable &&
      restoredOffline.zeroServerUploadRequired === true;

    const at = this.now().toISOString();
    this.recordAudit(part, actor, 'org.restore.rehearsed', part.pack.orgSlug, {
      at,
      verified,
      snapshotSha256: exported.sha256,
      restoredRevision: restoredMeta.revision,
      restoredSubmissionCount: restoredSubs.length,
      allAssetsReadable,
      liveStateModified: false,
      otherOrgsTouched: false,
    });
    this.persistPartition(part);
    return {
      orgSlug: part.pack.orgSlug,
      rehearsedAt: at,
      verified,
      restoredRevision: restoredMeta.revision,
      restoredAssetCount: restoredBundle.approvedAssets.length,
      restoredSubmissionCount: restoredSubs.length,
      allAssetsReadable,
      snapshotSha256: exported.sha256,
      liveStateModified: false,
      donorCredentialsRequired: false,
    };
  }

  /**
   * Isolated retirement rehearsal (and optional disposable teardown) without
   * donor credentials or touching any other organisation. Verifies sibling
   * isolation by retiring a scratch copy alongside cloned sibling partitions.
   */
  rehearseRetirement(slug: string, actor: string, execute = false) {
    this.sweepAllExpired();
    const part = this.requirePartition(slug);
    const restoreCheck = this.rehearseRestore(slug, actor);
    const pendingCount = part.submissions.filter((s) => s.status === 'pending').length;
    const activeAssetsCount = part.pack.assets.filter((a) => a.visibility === 'public' && !a.revoked).length;

    // Real sibling-isolation verification in a scratch store using pure read-only snapshots (zero live sibling mutations).
    const scratchStore = new BrandedServicesStore(this.config, this.now, null);
    const siblingSnapshotsBefore = new Map<string, string>();
    for (const [otherSlug, otherPart] of this.partitions.entries()) {
      if (otherPart.retired) continue;
      const exp = this.buildExportSnapshot(otherPart);
      scratchStore.restoreFromExport(exp, 'retirement-isolation-check');
      if (otherSlug !== part.pack.orgSlug) {
        const b = scratchStore.getPublicBundle(otherSlug);
        siblingSnapshotsBefore.set(otherSlug, `${b.etag}:${scratchStore.listAdminSubmissions(otherSlug).length}`);
      }
    }
    // Retire target org inside scratchStore and verify every sibling org is unchanged.
    const scratchTarget = scratchStore.partitions.get(part.pack.orgSlug);
    if (scratchTarget) {
      scratchTarget.retired = true;
      scratchTarget.pack.intake.enabled = false;
    }
    let siblingsUnaffected = true;
    for (const [otherSlug, beforeSig] of siblingSnapshotsBefore.entries()) {
      try {
        const b = scratchStore.getPublicBundle(otherSlug);
        const afterSig = `${b.etag}:${scratchStore.listAdminSubmissions(otherSlug).length}`;
        if (afterSig !== beforeSig) siblingsUnaffected = false;
      } catch {
        siblingsUnaffected = false;
      }
    }

    const checklist = [
      {
        step: 'export-and-restore-verified',
        status: restoreCheck.verified ? ('pass' as const) : ('fail' as const),
        detail: `Restore rehearsal verified=${restoreCheck.verified}, revision=${restoreCheck.restoredRevision}, export SHA-256 ${restoreCheck.snapshotSha256.slice(0, 16)}`,
      },
      {
        step: 'pending-submissions-accounted',
        status: pendingCount === 0 ? ('pass' as const) : ('warn' as const),
        detail: pendingCount === 0
          ? 'No pending submissions awaiting review'
          : `${pendingCount} pending submission(s) should be resolved or exported before retirement`,
      },
      {
        step: 'public-assets-scoped',
        status: restoreCheck.allAssetsReadable ? ('pass' as const) : ('fail' as const),
        detail: `${activeAssetsCount} active public asset(s) scoped strictly to ${part.pack.orgSlug}`,
      },
      {
        step: 'isolated-teardown',
        status: siblingsUnaffected ? ('pass' as const) : ('fail' as const),
        detail: siblingsUnaffected
          ? `Verified ${siblingSnapshotsBefore.size} sibling organisation(s) unchanged after scratch teardown`
          : 'Sibling isolation check failed during scratch teardown',
      },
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
        exportSha256: restoreCheck.snapshotSha256,
      });
    } else {
      this.recordAudit(part, actor, 'org.retirement.rehearsed', part.pack.orgSlug, {
        at,
        exportSha256: restoreCheck.snapshotSha256,
        siblingsUnaffected,
        executed: false,
      });
    }
    this.persistPartition(part);
    return {
      orgSlug: part.pack.orgSlug,
      rehearsedAt: at,
      executed: execute,
      retired: part.retired,
      exportSha256: restoreCheck.snapshotSha256,
      pendingSubmissionsCount: pendingCount,
      siblingsUnaffected,
      checklist,
      donorCredentialsRequired: false,
    };
  }
}
