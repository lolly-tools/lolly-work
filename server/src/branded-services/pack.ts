// SPDX-License-Identifier: MPL-2.0
/**
 * Versioned public brand subset validation, strict asset/submission byte
 * validation, and explicit field-allowlist projection (stripping all private
 * brand assets, private overlays, internal projects, and staff rosters).
 */
import { createHash } from 'node:crypto';
import {
  ALLOWED_ASSET_MIME_TYPES,
  ALLOWED_SUBMISSION_FORMATS,
  BRANDED_SERVICE_SCHEMA_VERSION,
  UNCOMMITTED_PILOT_NOTICE,
  type AssetMimeType,
  type BrandAssetSource,
  type ExampleTask,
  type FirstUsePolicy,
  type GovernanceReadinessRecord,
  type OfflineAuthoringManifest,
  type OrganisationPackSource,
  type PublicBrandAsset,
  type PublicBrandSubset,
  type ServiceContact,
  type ServiceTheme,
  type ServiceTranslation,
  type SubmissionFormat,
} from './types.ts';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
const ASSET_ID_RE = /^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/;
const COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

// Strict SVG active-content blocklist: rejects scripts, foreignObject, embeds,
// animations, external refs, event handlers, entities, and active URI schemes.
const UNSAFE_SVG_TAG_RE =
  /<\s*(script|foreignObject|iframe|object|embed|audio|video|animate|animateTransform|animateMotion|set|handler|listener|use)\b/i;
const UNSAFE_SVG_ATTR_RE =
  /\bon[a-z]+\s*=|javascript:|vbscript:|data\s*:\s*text\/html|<!ENTITY|<!DOCTYPE|(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/|javascript:|vbscript:)/i;

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function validateOrgSlug(slug: string): string {
  const trimmed = String(slug ?? '').trim().toLowerCase();
  if (!SLUG_RE.test(trimmed)) {
    throw new Error('orgSlug must be 3 to 50 lowercase letters, digits, or hyphens');
  }
  return trimmed;
}

export function validateAssetId(id: string): string {
  const trimmed = String(id ?? '').trim().toLowerCase();
  if (!ASSET_ID_RE.test(trimmed)) {
    throw new Error('asset id must be 3 to 64 lowercase letters, digits, dots, underscores, or hyphens');
  }
  return trimmed;
}

export function assertOnlyKeys(obj: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`${label} must be an object`);
  }
  const rec = obj as Record<string, unknown>;
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(rec)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${label} contains unexpected property: ${key}`);
    }
  }
  return rec;
}

export function decodeAssetBytes(asset: Pick<BrandAssetSource, 'content' | 'encoding' | 'mimeType'>): Buffer {
  if (asset.encoding === 'base64') {
    return Buffer.from(asset.content, 'base64');
  }
  if (asset.mimeType === 'image/svg+xml') {
    return Buffer.from(asset.content, 'utf8');
  }
  return Buffer.from(asset.content, 'base64');
}

export function mimeToFormat(mimeType: AssetMimeType): SubmissionFormat | 'jpeg' {
  if (mimeType === 'image/svg+xml') return 'svg';
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'image/jpeg') return 'jpeg';
  return 'pdf';
}

function validateWellFormedSvg(text: string): { ok: true } | { ok: false; code: string; message: string } {
  const trimmed = text.trim();
  if (!/^<svg[\s>]/i.test(trimmed) || !/<\/\s*svg\s*>$/i.test(trimmed)) {
    return { ok: false, code: 'INVALID_SVG', message: 'SVG must be a single <svg>...</svg> root document.' };
  }
  if (/<\?|<!DOCTYPE|<!ENTITY/i.test(trimmed)) {
    return { ok: false, code: 'UNSAFE_CONTENT', message: 'SVG must not contain XML processing instructions, DOCTYPE, or ENTITY declarations.' };
  }
  if (UNSAFE_SVG_TAG_RE.test(trimmed) || UNSAFE_SVG_ATTR_RE.test(trimmed)) {
    return { ok: false, code: 'UNSAFE_CONTENT', message: 'SVG contains disallowed active markup, script, or external reference.' };
  }

  // Strip XML comments before checking tag balance.
  const withoutComments = trimmed.replace(/<!--[\s\S]*?-->/g, '');
  const stack: string[] = [];
  let rootClosed = false;
  let i = 0;
  while (i < withoutComments.length) {
    const lt = withoutComments.indexOf('<', i);
    if (lt === -1) {
      if (rootClosed && withoutComments.slice(i).trim().length > 0) {
        return { ok: false, code: 'INVALID_SVG', message: 'SVG has trailing content after root </svg>.' };
      }
      break;
    }
    if (rootClosed && withoutComments.slice(i, lt).trim().length > 0) {
      return { ok: false, code: 'INVALID_SVG', message: 'SVG has trailing content after root </svg>.' };
    }
    if (rootClosed) {
      return { ok: false, code: 'INVALID_SVG', message: 'SVG must have a single root element.' };
    }
    const gt = withoutComments.indexOf('>', lt + 1);
    if (gt === -1) {
      return { ok: false, code: 'INVALID_SVG', message: 'SVG contains an unclosed tag.' };
    }
    const rawTag = withoutComments.slice(lt + 1, gt).trim();
    if (!rawTag || rawTag.includes('<')) {
      return { ok: false, code: 'INVALID_SVG', message: 'SVG contains malformed tag syntax.' };
    }
    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().toLowerCase();
      if (!/^[a-z][a-z0-9:_-]*$/.test(closeName)) {
        return { ok: false, code: 'INVALID_SVG', message: 'SVG contains invalid closing tag name.' };
      }
      const expected = stack.pop();
      if (expected !== closeName) {
        return { ok: false, code: 'INVALID_SVG', message: `SVG tag mismatch: expected </${expected ?? 'none'}>, got </${closeName}>.` };
      }
      if (stack.length === 0) rootClosed = true;
    } else {
      const selfClosing = rawTag.endsWith('/');
      const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
      const nameMatch = /^([a-z][a-z0-9:_-]*)(?:\s|$)/i.exec(body);
      if (!nameMatch) {
        return { ok: false, code: 'INVALID_SVG', message: 'SVG contains invalid opening tag name.' };
      }
      const tagName = nameMatch[1]!.toLowerCase();
      if (stack.length === 0 && tagName !== 'svg') {
        return { ok: false, code: 'INVALID_SVG', message: 'SVG root element must be <svg>.' };
      }
      if (!selfClosing) {
        stack.push(tagName);
      } else if (stack.length === 0) {
        rootClosed = true;
      }
    }
    i = gt + 1;
  }

  if (stack.length !== 0 || !rootClosed) {
    return { ok: false, code: 'INVALID_SVG', message: 'SVG has unclosed elements.' };
  }
  return { ok: true };
}

export function validateStructuredBytes(format: SubmissionFormat | 'jpeg', bytes: Buffer): { ok: true } | { ok: false; code: string; message: string } {
  if (bytes.length === 0) {
    return { ok: false, code: 'EMPTY_CONTENT', message: 'Content cannot be empty.' };
  }
  if (format === 'svg') {
    return validateWellFormedSvg(bytes.toString('utf8'));
  }
  if (format === 'png') {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    if (bytes.length < 45 || !bytes.subarray(0, 8).equals(sig)) {
      return { ok: false, code: 'INVALID_PNG', message: 'PNG does not match PNG file signature or minimum size.' };
    }
    const ihdrLen = bytes.readUInt32BE(8);
    if (ihdrLen !== 13 || bytes.subarray(12, 16).toString('ascii') !== 'IHDR') {
      return { ok: false, code: 'INVALID_PNG', message: 'PNG is missing a valid 13-byte IHDR header chunk.' };
    }
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width < 1 || width > 16384 || height < 1 || height > 16384) {
      return { ok: false, code: 'INVALID_PNG', message: 'PNG dimensions must be between 1 and 16384 pixels.' };
    }
    if (!bytes.subarray(bytes.length - 12).equals(iend)) {
      return { ok: false, code: 'INVALID_PNG', message: 'PNG is missing a valid IEND terminator chunk.' };
    }
    return { ok: true };
  }
  if (format === 'jpeg') {
    if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      return { ok: false, code: 'INVALID_JPEG', message: 'JPEG does not match SOI signature.' };
    }
    if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
      return { ok: false, code: 'INVALID_JPEG', message: 'JPEG is missing EOI trailer.' };
    }
    return { ok: true };
  }
  if (format === 'pdf') {
    const text = bytes.toString('latin1');
    if (bytes.length < 32 || !/^%PDF-[12]\.\d/.test(text)) {
      return { ok: false, code: 'INVALID_PDF', message: 'PDF does not match %PDF-1.x or %PDF-2.x header.' };
    }
    if (!/\b\d+\s+\d+\s+obj\b/.test(text) || !text.includes('endobj')) {
      return { ok: false, code: 'INVALID_PDF', message: 'PDF is missing a valid obj/endobj body.' };
    }
    if (!/%%EOF\s*$/.test(text)) {
      return { ok: false, code: 'INVALID_PDF', message: 'PDF is missing %%EOF trailer.' };
    }
    return { ok: true };
  }
  if (format === 'webp') {
    if (bytes.length < 20) {
      return { ok: false, code: 'INVALID_WEBP', message: 'WebP is too short.' };
    }
    const riff = bytes.subarray(0, 4).toString('ascii') === 'RIFF';
    const riffSize = bytes.readUInt32LE(4);
    const webp = bytes.subarray(8, 12).toString('ascii') === 'WEBP';
    const fourcc = bytes.subarray(12, 16).toString('ascii');
    const chunkLen = bytes.readUInt32LE(16);
    if (!riff || !webp || riffSize !== bytes.length - 8) {
      return { ok: false, code: 'INVALID_WEBP', message: 'WebP RIFF header or size mismatch.' };
    }
    if (!['VP8 ', 'VP8L', 'VP8X'].includes(fourcc) || chunkLen === 0 || 20 + chunkLen > bytes.length + 1) {
      return { ok: false, code: 'INVALID_WEBP', message: 'WebP chunk FourCC or length is invalid.' };
    }
    return { ok: true };
  }
  return { ok: false, code: 'UNSUPPORTED_FORMAT', message: 'Unsupported asset format.' };
}

export function validateGovernanceReadiness(gov: GovernanceReadinessRecord): {
  valid: boolean;
  missingFields: string[];
  readyForPilotDecision: boolean;
} {
  const requiredKeys: Array<keyof GovernanceReadinessRecord> = [
    'brandAuthority',
    'assetLicences',
    'hostingCosts',
    'maintenanceOwner',
    'supportBoundaries',
    'dataResponsibilities',
    'moderation',
    'accessibility',
    'updates',
    'exitRoute',
  ];
  const missingFields: string[] = [];
  for (const key of requiredKeys) {
    const val = gov[key];
    if (typeof val !== 'string' || !val.trim()) missingFields.push(key);
  }
  const hasUnresolved = Array.isArray(gov.unresolvedCommitments) && gov.unresolvedCommitments.length > 0;
  return {
    valid: missingFields.length === 0 && gov.commitmentStatus === 'uncommitted-future-pilot',
    missingFields,
    readyForPilotDecision: missingFields.length === 0 && !hasUnresolved,
  };
}

export function validateBrandAssetSource(asset: BrandAssetSource): BrandAssetSource {
  assertOnlyKeys(
    asset,
    ['id', 'label', 'mimeType', 'visibility', 'licence', 'altText', 'lowBandwidthBytes', 'content', 'encoding', 'revoked', 'revokedAt', 'revokedReason'],
    'asset',
  );
  const id = validateAssetId(asset.id);
  if (!ALLOWED_ASSET_MIME_TYPES.includes(asset.mimeType)) {
    throw new Error(`Unsupported asset mimeType: ${String(asset.mimeType)}`);
  }
  if (asset.visibility !== 'public' && asset.visibility !== 'private') {
    throw new Error('asset.visibility must be public or private');
  }
  if (!asset.label?.trim() || !asset.licence?.trim() || !asset.altText?.trim()) {
    throw new Error('asset requires label, licence, and altText');
  }
  if (typeof asset.content !== 'string' || !asset.content.trim()) {
    throw new Error('asset.content is required');
  }
  const bytes = decodeAssetBytes(asset);
  const check = validateStructuredBytes(mimeToFormat(asset.mimeType), bytes);
  if (!check.ok) {
    throw new Error(`Invalid asset ${id}: ${check.message}`);
  }
  return {
    id,
    label: asset.label.trim(),
    mimeType: asset.mimeType,
    visibility: asset.visibility,
    licence: asset.licence.trim(),
    altText: asset.altText.trim(),
    lowBandwidthBytes: Number.isSafeInteger(asset.lowBandwidthBytes) && asset.lowBandwidthBytes > 0 ? asset.lowBandwidthBytes : bytes.length,
    content: asset.content,
    ...(asset.encoding ? { encoding: asset.encoding } : {}),
    revoked: Boolean(asset.revoked),
    revokedAt: asset.revokedAt ?? null,
    revokedReason: asset.revokedReason ?? null,
  };
}

export function validateOrganisationPack(pack: OrganisationPackSource): OrganisationPackSource {
  assertOnlyKeys(
    pack,
    [
      'schemaVersion',
      'orgSlug',
      'organisationName',
      'tagline',
      'domain',
      'locale',
      'translations',
      'theme',
      'contact',
      'approvedToolIds',
      'exampleTasks',
      'firstUsePolicy',
      'governance',
      'intake',
      'assets',
      'privateOverlays',
      'internalProjects',
      'staffRoster',
      'initialRecipientOwner',
    ],
    'organisationPack',
  );
  if (pack.schemaVersion !== BRANDED_SERVICE_SCHEMA_VERSION) {
    throw new Error(`Unsupported organisation pack schemaVersion: ${String(pack.schemaVersion)}`);
  }
  const orgSlug = validateOrgSlug(pack.orgSlug);
  if (!pack.organisationName || !pack.organisationName.trim()) {
    throw new Error('organisationName is required');
  }
  assertOnlyKeys(pack.theme, ['primaryColor', 'surfaceColor', 'textColor', 'logoAssetId', 'lowBandwidthDefault'], 'theme');
  if (!COLOR_RE.test(pack.theme.primaryColor) || !COLOR_RE.test(pack.theme.surfaceColor) || !COLOR_RE.test(pack.theme.textColor)) {
    throw new Error('theme colors must be valid hex values');
  }
  assertOnlyKeys(pack.contact, ['supportEmail', 'helpUrl', 'accessibilityContact', 'responseExpectation'], 'contact');
  if (!pack.contact.supportEmail?.trim() || !pack.contact.helpUrl?.trim()) {
    throw new Error('contact.supportEmail and contact.helpUrl are required');
  }
  if (!Array.isArray(pack.approvedToolIds) || pack.approvedToolIds.length === 0) {
    throw new Error('approvedToolIds must list at least one approved tool');
  }
  if (!Array.isArray(pack.translations) || pack.translations.length === 0) {
    throw new Error('translations must list at least one locale');
  }
  for (const t of pack.translations) {
    assertOnlyKeys(
      t,
      ['locale', 'direction', 'heading', 'taskSummary', 'localAuthoringLabel', 'submissionLabel', 'sharedDeviceExitLabel', 'staffEntranceLabel'],
      'translation',
    );
    if (t.direction !== 'ltr' && t.direction !== 'rtl') {
      throw new Error('translation.direction must be ltr or rtl');
    }
  }
  if (!Array.isArray(pack.exampleTasks) || pack.exampleTasks.length === 0) {
    throw new Error('exampleTasks must list at least one example task');
  }
  for (const task of pack.exampleTasks) {
    assertOnlyKeys(
      task,
      ['id', 'title', 'mode', 'toolId', 'summary', 'printableInstructions', 'accessibleAlternative', 'offlineCapable', 'requiresServerUpload'],
      'exampleTask',
    );
    if (task.mode !== 'local-anonymous' && task.mode !== 'scoped-submission') {
      throw new Error('exampleTask.mode must be local-anonymous or scoped-submission');
    }
  }
  assertOnlyKeys(
    pack.firstUsePolicy,
    ['organisationName', 'task', 'staysLocal', 'sentToServer', 'whoSeesIt', 'retentionDays', 'whereToGetHelp', 'sharedDeviceExit', 'separateStaffEntrance'],
    'firstUsePolicy',
  );
  const policy = pack.firstUsePolicy;
  if (
    !policy.organisationName?.trim() ||
    !policy.task?.trim() ||
    !policy.staysLocal?.trim() ||
    !policy.sentToServer?.trim() ||
    !policy.whoSeesIt?.trim() ||
    !policy.whereToGetHelp?.trim() ||
    !Number.isSafeInteger(policy.retentionDays) ||
    policy.retentionDays < 0
  ) {
    throw new Error('firstUsePolicy must specify organisationName, task, staysLocal, sentToServer, whoSeesIt, retentionDays, and whereToGetHelp');
  }
  assertOnlyKeys(
    pack.governance,
    [
      'commitmentStatus',
      'notice',
      'brandAuthority',
      'assetLicences',
      'hostingCosts',
      'maintenanceOwner',
      'supportBoundaries',
      'dataResponsibilities',
      'moderation',
      'accessibility',
      'updates',
      'exitRoute',
      'operationalCost',
      'unresolvedCommitments',
    ],
    'governance',
  );
  assertOnlyKeys(
    pack.governance.operationalCost,
    ['estimatedMonthlyHostingUsd', 'estimatedAdminHoursPerMonth', 'currency', 'notes'],
    'governance.operationalCost',
  );
  const govCheck = validateGovernanceReadiness(pack.governance);
  if (!govCheck.valid) {
    throw new Error(`governance record incomplete: ${govCheck.missingFields.join(', ') || 'commitmentStatus'}`);
  }
  assertOnlyKeys(
    pack.intake,
    ['enabled', 'pausedReason', 'maxSubmissionsPerOrg', 'maxSubmissionBytes', 'maxOrgStorageBytes', 'allowedFormats', 'retentionDays', 'requireReviewBeforeRelease'],
    'intake',
  );
  if (
    !Number.isSafeInteger(pack.intake.maxSubmissionsPerOrg) ||
    pack.intake.maxSubmissionsPerOrg < 1 ||
    pack.intake.maxSubmissionsPerOrg > 10000
  ) {
    throw new Error('intake.maxSubmissionsPerOrg must be a whole number from 1 to 10000');
  }
  if (
    !Number.isSafeInteger(pack.intake.maxSubmissionBytes) ||
    pack.intake.maxSubmissionBytes < 64 ||
    pack.intake.maxSubmissionBytes > 16 * 1024 * 1024
  ) {
    throw new Error('intake.maxSubmissionBytes must be a whole number from 64 to 16777216');
  }
  if (
    !Number.isSafeInteger(pack.intake.maxOrgStorageBytes) ||
    pack.intake.maxOrgStorageBytes < pack.intake.maxSubmissionBytes ||
    pack.intake.maxOrgStorageBytes > 512 * 1024 * 1024
  ) {
    throw new Error('intake.maxOrgStorageBytes must be at least maxSubmissionBytes and at most 512 MiB');
  }
  if (!Number.isSafeInteger(pack.intake.retentionDays) || pack.intake.retentionDays < 1 || pack.intake.retentionDays > 365) {
    throw new Error('intake.retentionDays must be a whole number from 1 to 365');
  }
  if (pack.intake.requireReviewBeforeRelease !== true) {
    throw new Error('intake.requireReviewBeforeRelease must be true');
  }
  for (const fmt of pack.intake.allowedFormats) {
    if (!ALLOWED_SUBMISSION_FORMATS.includes(fmt)) {
      throw new Error(`Unsupported submission format: ${fmt}`);
    }
  }
  assertOnlyKeys(pack.initialRecipientOwner, ['id', 'displayName'], 'initialRecipientOwner');
  if (!pack.initialRecipientOwner.id?.trim() || !pack.initialRecipientOwner.displayName?.trim()) {
    throw new Error('initialRecipientOwner.id and displayName are required');
  }
  const validatedAssets = (pack.assets ?? []).map((a) => validateBrandAssetSource(a));

  return {
    ...pack,
    orgSlug,
    assets: validatedAssets,
    governance: {
      ...pack.governance,
      commitmentStatus: 'uncommitted-future-pilot',
      notice: pack.governance.notice?.trim() || UNCOMMITTED_PILOT_NOTICE,
    },
  };
}

function isPublicActiveAsset(asset: BrandAssetSource): boolean {
  return asset.visibility === 'public' && !asset.revoked && !asset.revokedAt;
}

function pickTranslation(t: ServiceTranslation): ServiceTranslation {
  return {
    locale: String(t.locale),
    direction: t.direction === 'rtl' ? 'rtl' : 'ltr',
    heading: String(t.heading),
    taskSummary: String(t.taskSummary),
    localAuthoringLabel: String(t.localAuthoringLabel),
    submissionLabel: String(t.submissionLabel),
    sharedDeviceExitLabel: String(t.sharedDeviceExitLabel),
    staffEntranceLabel: String(t.staffEntranceLabel),
  };
}

function pickTask(task: ExampleTask): ExampleTask {
  return {
    id: String(task.id),
    title: String(task.title),
    mode: task.mode === 'scoped-submission' ? 'scoped-submission' : 'local-anonymous',
    toolId: String(task.toolId),
    summary: String(task.summary),
    printableInstructions: task.printableInstructions.map((s) => String(s)),
    accessibleAlternative: String(task.accessibleAlternative),
    offlineCapable: Boolean(task.offlineCapable),
    requiresServerUpload: Boolean(task.requiresServerUpload),
  };
}

function pickTheme(theme: ServiceTheme, activeLogoId: string | null): ServiceTheme {
  return {
    primaryColor: String(theme.primaryColor),
    surfaceColor: String(theme.surfaceColor),
    textColor: String(theme.textColor),
    logoAssetId: activeLogoId,
    lowBandwidthDefault: Boolean(theme.lowBandwidthDefault),
  };
}

function pickContact(contact: ServiceContact): ServiceContact {
  return {
    supportEmail: String(contact.supportEmail),
    helpUrl: String(contact.helpUrl),
    accessibilityContact: String(contact.accessibilityContact),
    responseExpectation: String(contact.responseExpectation),
  };
}

function pickFirstUsePolicy(policy: FirstUsePolicy, orgName: string, retentionDays: number): FirstUsePolicy {
  return {
    organisationName: orgName,
    task: String(policy.task),
    staysLocal: String(policy.staysLocal),
    sentToServer: String(policy.sentToServer),
    whoSeesIt: String(policy.whoSeesIt),
    retentionDays,
    whereToGetHelp: String(policy.whereToGetHelp),
    sharedDeviceExit: String(policy.sharedDeviceExit),
    separateStaffEntrance: String(policy.separateStaffEntrance),
  };
}

/**
 * Project a strictly public brand bundle from an organisation pack using an
 * explicit field allowlist for every nested object. Strips ALL private brand
 * assets, revoked assets, private overlays, internal projects, and staff rosters.
 */
export function projectPublicBundle(
  pack: OrganisationPackSource,
  revision: number,
): PublicBrandSubset {
  const approvedAssets: PublicBrandAsset[] = pack.assets
    .filter(isPublicActiveAsset)
    .map((asset) => {
      const bytes = decodeAssetBytes(asset);
      return {
        id: String(asset.id),
        label: String(asset.label),
        mimeType: asset.mimeType,
        licence: String(asset.licence),
        altText: String(asset.altText),
        lowBandwidthBytes: Number(asset.lowBandwidthBytes),
        sha256: sha256Hex(bytes),
        url: `/api/v1/branded-services/${encodeURIComponent(pack.orgSlug)}/assets/${encodeURIComponent(asset.id)}`,
      };
    });

  const activeLogoId =
    pack.theme.logoAssetId && approvedAssets.some((a) => a.id === pack.theme.logoAssetId)
      ? pack.theme.logoAssetId
      : null;

  const basePayload = {
    schemaVersion: BRANDED_SERVICE_SCHEMA_VERSION,
    orgSlug: String(pack.orgSlug),
    revision,
    organisationName: String(pack.organisationName),
    tagline: String(pack.tagline),
    locale: String(pack.locale),
    translations: pack.translations.map(pickTranslation),
    theme: pickTheme(pack.theme, activeLogoId),
    contact: pickContact(pack.contact),
    approvedToolIds: pack.approvedToolIds.map((id) => String(id)),
    exampleTasks: pack.exampleTasks.map(pickTask),
    firstUsePolicy: pickFirstUsePolicy(pack.firstUsePolicy, String(pack.organisationName), pack.intake.retentionDays),
    intakeStatus: {
      enabled: Boolean(pack.intake.enabled),
      pausedReason: pack.intake.pausedReason ? String(pack.intake.pausedReason) : null,
      maxSubmissionsPerOrg: pack.intake.maxSubmissionsPerOrg,
      maxSubmissionBytes: pack.intake.maxSubmissionBytes,
      allowedFormats: [...pack.intake.allowedFormats],
      retentionDays: pack.intake.retentionDays,
      requireReviewBeforeRelease: true as const,
    },
    approvedAssets,
    staffEntranceUrl: `/admin#/branded-services?service=${encodeURIComponent(pack.orgSlug)}`,
    recipientAdminUrl: `/services/${encodeURIComponent(pack.orgSlug)}/admin`,
    commitmentNotice: pack.governance.notice || UNCOMMITTED_PILOT_NOTICE,
  };

  const digest = sha256Hex(JSON.stringify(basePayload)).slice(0, 16);
  const cacheKey = `bs:${pack.orgSlug}:r${revision}:${digest}`;
  const etag = `"${cacheKey}"`;

  return {
    ...basePayload,
    cacheKey,
    etag,
  };
}

export function projectOfflineManifest(
  pack: OrganisationPackSource,
  revision: number,
): OfflineAuthoringManifest {
  const pub = projectPublicBundle(pack, revision);
  const localTasks = pub.exampleTasks.filter((t) => t.mode === 'local-anonymous').map(pickTask);
  const cacheKey = `offline:${pub.cacheKey}`;
  return {
    schemaVersion: BRANDED_SERVICE_SCHEMA_VERSION,
    orgSlug: pub.orgSlug,
    revision: pub.revision,
    organisationName: pub.organisationName,
    etag: `"${cacheKey}"`,
    cacheKey,
    localTasks,
    approvedAssets: pub.approvedAssets.map((a) => ({ ...a })),
    printableInstructions: localTasks.flatMap((t) => [...t.printableInstructions]),
    accessibleAlternatives: localTasks.map((t) => t.accessibleAlternative),
    sharedDeviceExitSteps: [
      'Download or print your finished file to your own device or USB drive.',
      'Select "Clear shared device session" to wipe local drafts for this organisation only.',
      'Close the browser tab and clear browser downloads if using a shared computer or phone.',
    ],
    zeroServerUploadRequired: true,
  };
}

/**
 * Build a portable copy of the pack for export/restore that strips private
 * internal staff rosters, internal projects, private overlays, and private assets.
 */
export function buildPortablePack(pack: OrganisationPackSource): OrganisationPackSource {
  const pub = projectPublicBundle(pack, 1);
  return {
    schemaVersion: BRANDED_SERVICE_SCHEMA_VERSION,
    orgSlug: pub.orgSlug,
    organisationName: pub.organisationName,
    tagline: pub.tagline,
    ...(pack.domain ? { domain: pack.domain } : {}),
    locale: pub.locale,
    translations: pub.translations,
    theme: pub.theme,
    contact: pub.contact,
    approvedToolIds: pub.approvedToolIds,
    exampleTasks: pub.exampleTasks,
    firstUsePolicy: pub.firstUsePolicy,
    governance: structuredClone(pack.governance),
    intake: {
      enabled: pack.intake.enabled,
      pausedReason: pack.intake.pausedReason,
      maxSubmissionsPerOrg: pack.intake.maxSubmissionsPerOrg,
      maxSubmissionBytes: pack.intake.maxSubmissionBytes,
      maxOrgStorageBytes: pack.intake.maxOrgStorageBytes,
      allowedFormats: [...pack.intake.allowedFormats],
      retentionDays: pack.intake.retentionDays,
      requireReviewBeforeRelease: true,
    },
    assets: pack.assets.filter((a) => a.visibility === 'public').map((a) => ({ ...a })),
    initialRecipientOwner: {
      id: pack.initialRecipientOwner.id,
      displayName: pack.initialRecipientOwner.displayName,
    },
  };
}
