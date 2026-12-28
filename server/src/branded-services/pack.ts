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

const SAFE_SVG_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'title', 'desc', 'rect', 'circle', 'ellipse', 'line',
  'polyline', 'polygon', 'path', 'text', 'tspan', 'lineargradient',
  'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'symbol',
]);

const SAFE_SVG_ATTRIBUTES = new Set([
  'xmlns', 'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'fill', 'fill-opacity',
  'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
  'stroke-dasharray', 'stroke-opacity', 'opacity', 'transform', 'font-family',
  'font-size', 'font-weight', 'text-anchor', 'dominant-baseline',
  'letter-spacing', 'id', 'class', 'role', 'aria-label', 'aria-hidden',
  'offset', 'stop-color', 'stop-opacity', 'gradientunits',
  'preserveaspectratio', 'clip-path', 'clip-rule',
]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function validateSvgAttributes(attrText: string): { ok: true } | { ok: false; code: string; message: string } {
  let pos = 0;
  const len = attrText.length;
  const seen = new Set<string>();
  while (pos < len) {
    while (pos < len && /\s/.test(attrText[pos]!)) pos++;
    if (pos >= len) break;
    const nameStart = pos;
    while (pos < len && /[a-zA-Z0-9:_-]/.test(attrText[pos]!)) pos++;
    const name = attrText.slice(nameStart, pos).toLowerCase();
    if (!name || !SAFE_SVG_ATTRIBUTES.has(name)) {
      return { ok: false, code: 'UNSAFE_CONTENT', message: `SVG attribute "${name || 'unknown'}" is not allowed.` };
    }
    if (seen.has(name)) {
      return { ok: false, code: 'INVALID_SVG', message: `Duplicate SVG attribute "${name}".` };
    }
    seen.add(name);
    while (pos < len && /\s/.test(attrText[pos]!)) pos++;
    if (attrText[pos] !== '=') {
      return { ok: false, code: 'INVALID_SVG', message: `SVG attribute "${name}" must have a quoted value.` };
    }
    pos++;
    while (pos < len && /\s/.test(attrText[pos]!)) pos++;
    const quote = attrText[pos];
    if (quote !== '"' && quote !== "'") {
      return { ok: false, code: 'INVALID_SVG', message: `SVG attribute "${name}" value must be quoted.` };
    }
    pos++;
    const valStart = pos;
    while (pos < len && attrText[pos] !== quote) {
      if (attrText[pos] === '<') {
        return { ok: false, code: 'INVALID_SVG', message: `SVG attribute "${name}" contains unescaped "<".` };
      }
      pos++;
    }
    if (pos >= len) {
      return { ok: false, code: 'INVALID_SVG', message: `SVG attribute "${name}" has an unclosed quote.` };
    }
    const val = attrText.slice(valStart, pos);
    // Anyone may send this. The spaces after a quote are read only when there is a
    // quote, because two runs of spaces side by side cost the square of their length.
    if (/javascript:|vbscript:|data\s*:\s*text\/html|url\s*\(\s*(?:['"]\s*)?(?:https?:|\/\/|javascript:)/i.test(val)) {
      return { ok: false, code: 'UNSAFE_CONTENT', message: `SVG attribute "${name}" contains an unsafe URI.` };
    }
    pos++;
  }
  return { ok: true };
}

function validateWellFormedSvg(text: string): { ok: true } | { ok: false; code: string; message: string } {
  const trimmed = text.trim();
  if (!/^<svg[\s>]/i.test(trimmed) || !/<\/\s*svg\s*>$/i.test(trimmed)) {
    return { ok: false, code: 'INVALID_SVG', message: 'SVG must be a single <svg>...</svg> root document.' };
  }
  if (/<!|<\?/i.test(trimmed)) {
    return { ok: false, code: 'UNSAFE_CONTENT', message: 'SVG must not contain declarations, comments, CDATA, or processing instructions.' };
  }
  if (UNSAFE_SVG_TAG_RE.test(trimmed) || UNSAFE_SVG_ATTR_RE.test(trimmed)) {
    return { ok: false, code: 'UNSAFE_CONTENT', message: 'SVG contains disallowed active markup, script, or external reference.' };
  }

  const stack: string[] = [];
  let rootClosed = false;
  let i = 0;
  while (i < trimmed.length) {
    const lt = trimmed.indexOf('<', i);
    if (lt === -1) {
      if (rootClosed && trimmed.slice(i).trim().length > 0) {
        return { ok: false, code: 'INVALID_SVG', message: 'SVG has trailing content after root </svg>.' };
      }
      break;
    }
    if (rootClosed && trimmed.slice(i, lt).trim().length > 0) {
      return { ok: false, code: 'INVALID_SVG', message: 'SVG has trailing content after root </svg>.' };
    }
    if (rootClosed) {
      return { ok: false, code: 'INVALID_SVG', message: 'SVG must have a single root element.' };
    }
    const gt = trimmed.indexOf('>', lt + 1);
    if (gt === -1) {
      return { ok: false, code: 'INVALID_SVG', message: 'SVG contains an unclosed tag.' };
    }
    const rawTag = trimmed.slice(lt + 1, gt).trim();
    if (!rawTag || rawTag.includes('<')) {
      return { ok: false, code: 'INVALID_SVG', message: 'SVG contains malformed tag syntax.' };
    }
    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().toLowerCase();
      if (!SAFE_SVG_ELEMENTS.has(closeName)) {
        return { ok: false, code: 'INVALID_SVG', message: 'SVG contains disallowed or invalid closing tag.' };
      }
      const expected = stack.pop();
      if (expected !== closeName) {
        return { ok: false, code: 'INVALID_SVG', message: `SVG tag mismatch: expected </${expected ?? 'none'}>, got </${closeName}>.` };
      }
      if (stack.length === 0) rootClosed = true;
    } else {
      const selfClosing = rawTag.endsWith('/');
      const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
      const nameMatch = /^([a-z][a-z0-9:_-]*)(?:\s+([\s\S]*))?$/i.exec(body);
      if (!nameMatch) {
        return { ok: false, code: 'INVALID_SVG', message: 'SVG contains invalid opening tag syntax.' };
      }
      const tagName = nameMatch[1]!.toLowerCase();
      if (!SAFE_SVG_ELEMENTS.has(tagName)) {
        return { ok: false, code: 'UNSAFE_CONTENT', message: `SVG element <${tagName}> is not allowed.` };
      }
      if (stack.length === 0 && tagName !== 'svg') {
        return { ok: false, code: 'INVALID_SVG', message: 'SVG root element must be <svg>.' };
      }
      const attrCheck = validateSvgAttributes(nameMatch[2] ?? '');
      if (!attrCheck.ok) return attrCheck;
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

function validatePngChunks(bytes: Buffer): { ok: true } | { ok: false; code: string; message: string } {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(sig)) {
    return { ok: false, code: 'INVALID_PNG', message: 'PNG does not match PNG file signature or minimum chunk size.' };
  }
  let pos = 8;
  let chunkIndex = 0;
  let hasIdat = false;
  let sawIend = false;
  while (pos < bytes.length) {
    if (pos + 12 > bytes.length) {
      return { ok: false, code: 'INVALID_PNG', message: 'PNG chunk header truncated.' };
    }
    const len = bytes.readUInt32BE(pos);
    const type = bytes.subarray(pos + 4, pos + 8).toString('ascii');
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    const crcEnd = dataEnd + 4;
    if (crcEnd > bytes.length) {
      return { ok: false, code: 'INVALID_PNG', message: `PNG chunk ${type} exceeds file bounds.` };
    }
    const expectedCrc = bytes.readUInt32BE(dataEnd);
    const actualCrc = crc32(bytes.subarray(pos + 4, dataEnd));
    if (expectedCrc !== actualCrc) {
      return { ok: false, code: 'INVALID_PNG', message: `PNG chunk ${type} failed CRC32 verification.` };
    }
    if (chunkIndex === 0) {
      if (type !== 'IHDR' || len !== 13) {
        return { ok: false, code: 'INVALID_PNG', message: 'PNG must begin with a 13-byte IHDR chunk.' };
      }
      const width = bytes.readUInt32BE(dataStart);
      const height = bytes.readUInt32BE(dataStart + 4);
      const bitDepth = bytes[dataStart + 8]!;
      const colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      const interlace = bytes[dataStart + 12]!;
      if (width < 1 || width > 16384 || height < 1 || height > 16384) {
        return { ok: false, code: 'INVALID_PNG', message: 'PNG dimensions must be between 1 and 16384 pixels.' };
      }
      if (![1, 2, 4, 8, 16].includes(bitDepth) || ![0, 2, 3, 4, 6].includes(colorType) || compression !== 0 || filter !== 0 || ![0, 1].includes(interlace)) {
        return { ok: false, code: 'INVALID_PNG', message: 'PNG IHDR metadata fields are invalid.' };
      }
    } else if (type === 'IHDR') {
      return { ok: false, code: 'INVALID_PNG', message: 'PNG contains duplicate IHDR chunk.' };
    } else if (type === 'IDAT' && len > 0) {
      hasIdat = true;
    } else if (type === 'IEND') {
      if (len !== 0 || crcEnd !== bytes.length) {
        return { ok: false, code: 'INVALID_PNG', message: 'PNG IEND chunk must be empty and at exact EOF.' };
      }
      sawIend = true;
    }
    pos = crcEnd;
    chunkIndex++;
  }
  if (!hasIdat) {
    return { ok: false, code: 'INVALID_PNG', message: 'PNG must contain at least one non-empty IDAT chunk.' };
  }
  if (!sawIend) {
    return { ok: false, code: 'INVALID_PNG', message: 'PNG is missing an IEND terminator chunk.' };
  }
  return { ok: true };
}

function validateWebpChunks(bytes: Buffer): { ok: true } | { ok: false; code: string; message: string } {
  if (bytes.length < 20) {
    return { ok: false, code: 'INVALID_WEBP', message: 'WebP is too short.' };
  }
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return { ok: false, code: 'INVALID_WEBP', message: 'WebP RIFF/WEBP header is invalid.' };
  }
  if (bytes.readUInt32LE(4) !== bytes.length - 8) {
    return { ok: false, code: 'INVALID_WEBP', message: 'WebP RIFF container size mismatch.' };
  }
  let pos = 12;
  let hasImageBitstream = false;
  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) {
      return { ok: false, code: 'INVALID_WEBP', message: 'WebP chunk header truncated.' };
    }
    const fourcc = bytes.subarray(pos, pos + 4).toString('ascii');
    const chunkLen = bytes.readUInt32LE(pos + 4);
    const padded = chunkLen + (chunkLen & 1);
    const payloadStart = pos + 8;
    if (payloadStart + padded > bytes.length) {
      return { ok: false, code: 'INVALID_WEBP', message: `WebP chunk ${fourcc} (with RIFF even-byte padding) exceeds file bounds.` };
    }
    if (fourcc === 'VP8 ') {
      if (chunkLen < 10 || bytes[payloadStart + 3] !== 0x9d || bytes[payloadStart + 4] !== 0x01 || bytes[payloadStart + 5] !== 0x2a) {
        return { ok: false, code: 'INVALID_WEBP', message: 'WebP VP8 chunk is missing valid keyframe sync bytes.' };
      }
      hasImageBitstream = true;
    } else if (fourcc === 'VP8L') {
      if (chunkLen < 5 || bytes[payloadStart] !== 0x2f) {
        return { ok: false, code: 'INVALID_WEBP', message: 'WebP VP8L chunk is missing lossless signature byte.' };
      }
      hasImageBitstream = true;
    } else if (fourcc === 'VP8X') {
      if (chunkLen !== 10) {
        return { ok: false, code: 'INVALID_WEBP', message: 'WebP VP8X chunk must be exactly 10 bytes.' };
      }
    }
    pos = payloadStart + padded;
  }
  if (!hasImageBitstream) {
    return { ok: false, code: 'INVALID_WEBP', message: 'WebP must contain a valid VP8 or VP8L image bitstream chunk.' };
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
    return validatePngChunks(bytes);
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
    if (bytes.length < 64 || !/^%PDF-[12]\.\d/.test(text)) {
      return { ok: false, code: 'INVALID_PDF', message: 'PDF does not match %PDF-1.x or %PDF-2.x header.' };
    }
    // The end is looked for once, from the first object, so many objects with no
    // end cost one pass over the file.
    const firstObject = /\b\d+\s+\d+\s+obj\b/.exec(text);
    if (!firstObject || !/\bendobj\b/.test(text.slice(firstObject.index + firstObject[0].length))) {
      return { ok: false, code: 'INVALID_PDF', message: 'PDF is missing a valid obj/endobj body.' };
    }
    const startXrefMatch = /\bstartxref\s+(\d+)\s+%%EOF\s*$/.exec(text);
    if (!/(?:\bxref\b|\/Type\s*\/XRef)/.test(text) || !startXrefMatch) {
      return { ok: false, code: 'INVALID_PDF', message: 'PDF is missing xref table or startxref offset.' };
    }
    const xrefOffset = Number(startXrefMatch[1]);
    if (!Number.isSafeInteger(xrefOffset) || xrefOffset <= 0 || xrefOffset >= bytes.length) {
      return { ok: false, code: 'INVALID_PDF', message: 'PDF startxref offset is out of file bounds.' };
    }
    return { ok: true };
  }
  if (format === 'webp') {
    return validateWebpChunks(bytes);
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
    recipientAdminUrl: `/api/v1/branded-services/${encodeURIComponent(pack.orgSlug)}/admin-page`,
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
