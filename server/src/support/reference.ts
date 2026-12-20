// SPDX-License-Identifier: MPL-2.0
/**
 * Shareable diagnostic case references for the support desk.
 *
 * A reference is an AES-256-GCM sealed pointer to lookup coordinates only.
 * It grants ZERO authority:
 *   - it cannot be decoded by recipients or log readers;
 *   - it stores no cached permissions, no secrets and no signed links;
 *   - reopening it always re-authenticates the caller and re-evaluates their
 *     current permissions against live store state.
 */
import { b64u, b64uDecode, openSecret, sealSecret } from '../lib/crypto.ts';

export type SupportQuestion = 'access' | 'denied' | 'export';

export interface SupportCaseCoords {
  v: 1;
  question: SupportQuestion;
  email?: string;
  userId?: string;
  signedInEmail?: string;
  projectId?: string;
  campaignId?: string;
  invitationId?: string;
  accessRequestId?: string;
  renderId?: string;
  deliveryId?: string;
  approvalId?: string;
  action?: string;
  toolId?: string;
  programmeId?: string;
  localDeviceHint?: boolean;
  createdAt: string;
}

const REF_PREFIX = 'sup1_';
const REF_CONTEXT = 'support-case-ref:v1';
const MAX_REF_LENGTH = 2048;

function cleanString(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, maxLen).join('');
}

export function isSupportQuestion(value: unknown): value is SupportQuestion {
  return value === 'access' || value === 'denied' || value === 'export';
}

export function isCaseReference(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(REF_PREFIX) && value.length > REF_PREFIX.length && value.length <= MAX_REF_LENGTH;
}

/** Mint an opaque sealed reference carrying only lookup coordinates. */
export function mintCaseReference(
  coords: Omit<SupportCaseCoords, 'v'>,
  secret: string,
): string {
  const payload: SupportCaseCoords = {
    v: 1,
    question: coords.question,
    createdAt: coords.createdAt,
    ...(coords.email ? { email: coords.email.trim().toLowerCase() } : {}),
    ...(coords.userId ? { userId: coords.userId } : {}),
    ...(coords.signedInEmail ? { signedInEmail: coords.signedInEmail.trim().toLowerCase() } : {}),
    ...(coords.projectId ? { projectId: coords.projectId } : {}),
    ...(coords.campaignId ? { campaignId: coords.campaignId } : {}),
    ...(coords.invitationId ? { invitationId: coords.invitationId } : {}),
    ...(coords.accessRequestId ? { accessRequestId: coords.accessRequestId } : {}),
    ...(coords.renderId ? { renderId: coords.renderId } : {}),
    ...(coords.deliveryId ? { deliveryId: coords.deliveryId } : {}),
    ...(coords.approvalId ? { approvalId: coords.approvalId } : {}),
    ...(coords.action ? { action: coords.action } : {}),
    ...(coords.toolId ? { toolId: coords.toolId } : {}),
    ...(coords.programmeId ? { programmeId: coords.programmeId } : {}),
    ...(coords.localDeviceHint ? { localDeviceHint: true } : {}),
  };
  const sealed = sealSecret(JSON.stringify(payload), secret, REF_CONTEXT);
  return `${REF_PREFIX}${b64u(sealed)}`;
}

/** Open a sealed case reference using current or previous server secrets. */
export function readCaseReference(
  code: unknown,
  verifySecrets: string | readonly string[],
): SupportCaseCoords | null {
  if (!isCaseReference(code)) return null;
  const raw = code.slice(REF_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  let bytes: Buffer;
  try {
    bytes = b64uDecode(raw);
  } catch {
    return null;
  }
  if (b64u(bytes) !== raw) return null;
  const secrets = Array.isArray(verifySecrets) ? verifySecrets : [verifySecrets];
  for (const secret of secrets) {
    if (!secret) continue;
    try {
      const parsed = JSON.parse(openSecret(bytes, secret, REF_CONTEXT)) as Record<string, unknown>;
      if (parsed?.v !== 1 || !isSupportQuestion(parsed.question) || typeof parsed.createdAt !== 'string') {
        return null;
      }
      const email = cleanString(parsed.email, 254)?.toLowerCase();
      const userId = cleanString(parsed.userId, 120);
      const signedInEmail = cleanString(parsed.signedInEmail, 254)?.toLowerCase();
      const projectId = cleanString(parsed.projectId, 120);
      const campaignId = cleanString(parsed.campaignId, 120);
      const invitationId = cleanString(parsed.invitationId, 120);
      const accessRequestId = cleanString(parsed.accessRequestId, 120);
      const renderId = cleanString(parsed.renderId, 120);
      const deliveryId = cleanString(parsed.deliveryId, 120);
      const approvalId = cleanString(parsed.approvalId, 120);
      const action = cleanString(parsed.action, 80);
      const toolId = cleanString(parsed.toolId, 120);
      const programmeId = cleanString(parsed.programmeId, 120);
      return {
        v: 1,
        question: parsed.question,
        createdAt: parsed.createdAt,
        ...(email ? { email } : {}),
        ...(userId ? { userId } : {}),
        ...(signedInEmail ? { signedInEmail } : {}),
        ...(projectId ? { projectId } : {}),
        ...(campaignId ? { campaignId } : {}),
        ...(invitationId ? { invitationId } : {}),
        ...(accessRequestId ? { accessRequestId } : {}),
        ...(renderId ? { renderId } : {}),
        ...(deliveryId ? { deliveryId } : {}),
        ...(approvalId ? { approvalId } : {}),
        ...(action ? { action } : {}),
        ...(toolId ? { toolId } : {}),
        ...(programmeId ? { programmeId } : {}),
        ...(parsed.localDeviceHint === true ? { localDeviceHint: true } : {}),
      };
    } catch {
      // Try next rotation secret.
    }
  }
  return null;
}
