// SPDX-License-Identifier: MPL-2.0
/**
 * Plan 90: Safe setup, useful health and recovery.
 *
 * Supplies read-only readiness, plain-question health records, safe policy
 * impact previews with atomic concurrency and lockout guards, recovery status
 * with isolated restore rehearsal, and redacted diagnostic bundles.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { passwordIdpOf, type InstanceConfig, type Secrets } from '../config/instance.ts';
import type { Store, UserRecord } from '../store/types.ts';
import type { BlobStore } from '../blobs/types.ts';
import { createMemoryStore } from '../store/memory.ts';
import { createMemoryBlobStore } from '../blobs/memory.ts';
import { evaluate, ownerOnlyAction, roleFromGroups, type Grant, type PrincipalCtx, type Role, type RoleGroups } from '../rbac/evaluate.ts';
import { acceptedResources, grantNeverMatches } from '../rbac/grant-shape.ts';
import { normalizeOverlay, toolVisibleWithGrants, type ToolOverlay } from '../policy/overlay.ts';
import { hasFlagOpinion, normalizeFlagGovernance, resolveFeatureFlags, type FlagGovernance } from '../policy/feature-flags.ts';
import { DEFAULT_FIRST_EXPERIENCE, hasFirstExperienceOpinion, normalizeFirstExperience, type FirstExperiencePolicy } from '../policy/first-experience.ts';
import { canonicalJson } from '../lib/crypto.ts';
import { readJson, sendError, sendJson, type createRouter } from '../api/router.ts';
import { JSON_BODY_CONTROL_BYTES, JSON_BODY_MEDIUM_BYTES } from '../api/body-limits.ts';
import { productionMode, type SetupReport } from './checks.ts';
import { identitySettingsHash } from './configuration.ts';
import type { RenderCapabilities } from '../render/capabilities.ts';
import type { WorkerState } from '../automation/discovery.ts';
import { verifyChain } from '../audit/chain.ts';

export type HealthStatus = 'healthy' | 'degraded' | 'failed' | 'unknown' | 'stale' | 'disabled';
export type Freshness = 'fresh' | 'stale' | 'unknown' | 'not-applicable';

export interface PermittedRemediation {
  action: string | null;
  allowedForCaller: boolean;
  href: string | null;
  hostAdminRequired: boolean;
}

export interface HealthCheckRecord {
  id: string;
  question?: string;
  label: string;
  status: HealthStatus;
  source: string;
  checkedAt: string | null;
  freshness: Freshness;
  ageSeconds: number | null;
  scope: string;
  impact: string;
  affectedWork: string[];
  nextAction: string;
  permittedRemediation: PermittedRemediation;
  telemetryUnavailable?: boolean;
}

export interface BackupObservation {
  present: boolean;
  lastBackupAt: string | null;
  source?: string;
  staleAfterHours?: number;
}

export interface RestoreObservation {
  verified: boolean;
  lastVerifiedRestoreAt: string | null;
  target?: string | null;
  rendersVerified?: boolean;
  staleAfterDays?: number;
  failed?: boolean;
  note?: string;
}

export interface IdentityProbeObservation {
  status: 'healthy' | 'degraded' | 'failed' | 'unknown';
  checkedAt: string | null;
  detail?: string;
  affectedProviders?: string[];
}

export interface DeliveryProbeObservation {
  status: 'healthy' | 'degraded' | 'failed' | 'unknown';
  checkedAt: string | null;
  detail?: string;
  failedDestinations?: string[];
}

export interface StorageProbeObservation {
  status: 'healthy' | 'failed' | 'unknown';
  checkedAt: string | null;
  detail?: string;
}

export interface OperatorConfidenceOptions {
  /** Override backup metadata (e.g. from host status file or test fixture). */
  backupStatus?: () => Promise<BackupObservation | null> | BackupObservation | null;
  /** Override verified restore metadata (never inferred from backupStatus). */
  restoreStatus?: () => Promise<RestoreObservation | null> | RestoreObservation | null;
  /** Override live identity probe reading (supports stale/offline/partial cases). */
  identityProbe?: () => Promise<IdentityProbeObservation | null> | IdentityProbeObservation | null;
  /** Override delivery probe reading. */
  deliveryProbe?: () => Promise<DeliveryProbeObservation | null> | DeliveryProbeObservation | null;
  /** Override live storage connectivity probe (especially for S3 buckets). */
  storageProbe?: () => Promise<StorageProbeObservation | null> | StorageProbeObservation | null;
  /** Override storage backend descriptor (used to test unsupported storage limits). */
  storageBackend?: {
    storeKind?: string;
    blobDriver?: string;
    supportedForRecovery?: boolean;
    portable?: boolean;
    extraLimits?: string[];
  };
  /** Probe staleness window in milliseconds (default 24 hours). */
  probeStaleAfterMs?: number;
  /** Provider sync staleness window in milliseconds (default 2 hours). */
  providerStaleAfterMs?: number;
  /** Whether the durable render queue is enabled on this host. */
  renderQueueEnabled?: boolean;
  /** Whether the delivery scheduler/queue is enabled on this host. */
  deliveryQueueEnabled?: boolean;
  /** Optional synthetic render hook for disposable fixtures. */
  renderDisposableSample?: (
    toolId: string,
    format: 'svg' | 'png',
    inputs?: Record<string, unknown>,
  ) => Promise<{ bytes: Uint8Array; contentType: string }>;
}

export interface OperatorConfidenceDeps {
  config: InstanceConfig;
  store: Store;
  blobs: BlobStore;
  secrets: Secrets;
  setupReport: () => Promise<SetupReport>;
  renderCaps: RenderCapabilities;
  workerState?: () => Promise<WorkerState>;
  renderQueueEnabled: boolean;
  deliveryQueueEnabled: boolean;
  deliveryDestinations: ReadonlyMap<string, { id: string; label?: string; enabled?: boolean }>;
  workVersion: string;
  engineVersion: string | null;
  auditMacKey?: string;
  now: () => Date;
  env?: Record<string, string | undefined>;
  options?: OperatorConfidenceOptions;
  currentUser: (req: IncomingMessage) => Promise<UserRecord | null>;
  requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  audit: (actor: string, action: string, subject: string, facts: Record<string, unknown>) => Promise<unknown>;
  renderToolForCheck: (
    user: UserRecord,
    toolId: string,
    format: 'svg' | 'png',
    inputs?: Record<string, unknown>,
  ) => Promise<{ bytes: Uint8Array; contentType: string }>;
  readToolDeclaredInputs?: (toolId: string) => Promise<string[] | null>;
  invalidateToolPolicy?: (toolId: string) => void;
}

const DEFAULT_PROBE_STALE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PROVIDER_STALE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_BACKUP_STALE_HOURS = 24;
const DEFAULT_RESTORE_STALE_DAYS = 30;
const AUDIT_TAIL_LIMIT = 50;

// Per-store async mutex so concurrent policy writes serialize atomically across
// snapshot read, version check, lockout check and store write.
const policyLocks = new WeakMap<Store, Promise<unknown>>();

export async function withPolicyLock<T>(store: Store, task: () => Promise<T>): Promise<T> {
  const previous = policyLocks.get(store) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chained = previous.then(() => gate, () => gate);
  policyLocks.set(store, chained);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (policyLocks.get(store) === chained) {
      policyLocks.delete(store);
    }
  }
}

const SECRET_KEY_RE = /(secret|token|password|passwd|private[_-]?key|api[_-]?key|credential|ciphertext|authorization|cookie|dsn|connection[_-]?string|database[_-]?url|email|access[_-]?key)/i;
const SAFE_BOOLEAN_KEYS = new Set([
  'configured', 'present', 'hasSecret', 'secretsExposed', 'sessionSecretPresent', 'linkSecretPresent',
  'workerSecretPresent', 'idpSecretPresent', 'redacted', 'backupProvesRecoverability', 'verified',
]);

const SECRET_VALUE_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: '[REDACTED]' },
  { re: /\b(?:lwt|lwa|lws|lw_session|sk|pk)_[A-Za-z0-9._-]{8,}\b/g, replacement: '[REDACTED]' },
  { re: /\b(?:lw_session|lw_state|lw_form|lw_link_access)=[^;\s]+/gi, replacement: '[REDACTED]' },
  { re: /\b(?:x-lw-proxy-auth|x-lw-job-token|x-lw-render-read)\s*[:=]\s*[^\s;,]+/gi, replacement: '[REDACTED]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: 'Bearer [REDACTED]' },
  { re: /\bBasic\s+[A-Za-z0-9+/=]{8,}\b/gi, replacement: 'Basic [REDACTED]' },
  // 3-segment JWTs
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, replacement: '[REDACTED]' },
  // 2-segment HMAC-signed Lolly tokens (iam/tokens.ts: base64url(json) + '.' + 43-char base64url SHA-256)
  { re: /\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{43}\b/g, replacement: '[REDACTED]' },
  { re: /\b(?:postgres(?:ql)?|mysql|redis|amqp|https?):\/\/[^\s:@/]+:[^\s@/]+@[^\s]+/gi, replacement: '[REDACTED]' },
  { re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: '[REDACTED]' },
];

function collectConfigSecrets(node: unknown, env: Record<string, string | undefined>, out: Set<string>, depth = 0): void {
  if (depth > 10 || !node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectConfigSecrets(item, env, out, depth + 1);
    return;
  }
  for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (/(?:SecretRef|PasswordRef|CredentialRef|TokenRef|KeyRef|secretRef|passwordRef|credentialRef|tokenRef|keyRef)$/.test(key)) {
        const resolved = env[trimmed]?.trim();
        if (resolved && resolved.length >= 6) out.add(resolved);
      } else if (/(?:secret|password|passwd|token|apiKey|accessKey|privateKey|credential)/i.test(key) && !/Ref$/i.test(key)) {
        if (trimmed.length >= 6) out.add(trimmed);
      }
    } else if (val && typeof val === 'object') {
      collectConfigSecrets(val, env, out, depth + 1);
    }
  }
}

export function collectKnownSecrets(
  secrets: Secrets,
  config?: InstanceConfig,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const raw = new Set<string>();
  for (const value of Object.values(secrets as unknown as Record<string, unknown>)) {
    if (typeof value === 'string' && value.trim().length >= 6) {
      raw.add(value);
      raw.add(value.trim());
    }
  }
  if (config) collectConfigSecrets(config, env, raw);
  const set = new Set<string>();
  for (const item of raw) {
    set.add(item);
    const b64 = Buffer.from(item, 'utf8').toString('base64');
    if (b64.length >= 8) set.add(b64);
    const b64u = Buffer.from(item, 'utf8').toString('base64url');
    if (b64u.length >= 8) set.add(b64u);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

/** Recursively strip secrets, signed tokens, Basic/Bearer credentials and email addresses from diagnostic output. */
export function redactDiagnostics<T>(value: T, knownSecrets: readonly string[] = []): T {
  const scrubString = (text: string): string => {
    let out = text;
    for (const secret of knownSecrets) {
      if (secret && out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    for (const { re, replacement } of SECRET_VALUE_PATTERNS) {
      out = out.replace(re, replacement);
    }
    return out;
  };

  const walk = (node: unknown, depth: number): unknown => {
    if (depth > 16) return '[TRUNCATED]';
    if (typeof node === 'string') return scrubString(node);
    if (node === null || node === undefined || typeof node === 'number' || typeof node === 'boolean') return node;
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
    if (typeof node === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (SECRET_KEY_RE.test(key) && !(typeof val === 'boolean' && SAFE_BOOLEAN_KEYS.has(key))) {
          result[key] = '[REDACTED]';
          continue;
        }
        result[key] = walk(val, depth + 1);
      }
      return result;
    }
    return '[REDACTED]';
  };

  return walk(value, 0) as T;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso || typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function freshnessOf(checkedAt: string | null, nowMs: number, staleAfterMs: number): { freshness: Freshness; ageSeconds: number | null } {
  const ms = parseIsoMs(checkedAt);
  if (ms === null) return { freshness: 'unknown', ageSeconds: null };
  const ageMs = Math.max(0, nowMs - ms);
  const ageSeconds = Math.floor(ageMs / 1000);
  return { freshness: ageMs > staleAfterMs ? 'stale' : 'fresh', ageSeconds };
}

function remediation(
  principal: PrincipalCtx | null,
  grants: Grant[],
  action: string | null,
  href: string | null,
  hostAdminRequired = false,
): PermittedRemediation {
  const allowedForCaller = Boolean(
    principal && (action === null ? !hostAdminRequired : evaluate(principal, action, ['*'], grants)),
  );
  return {
    action,
    allowedForCaller,
    href: allowedForCaller ? href : null,
    hostAdminRequired,
  };
}

function readJsonFileSafe(path: string | undefined): Record<string, unknown> | null {
  const trimmed = path?.trim();
  if (!trimmed || !existsSync(trimmed)) return null;
  try {
    const parsed = JSON.parse(readFileSync(trimmed, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function readBackupObservation(deps: OperatorConfidenceDeps): Promise<BackupObservation> {
  if (deps.options?.backupStatus) {
    const supplied = await deps.options.backupStatus();
    if (supplied) return supplied;
  }
  const env = deps.env ?? process.env;
  const fileDoc = readJsonFileSafe(env.LW_BACKUP_STATUS_FILE);
  if (fileDoc && typeof fileDoc.lastBackupAt === 'string') {
    return {
      present: fileDoc.present !== false,
      lastBackupAt: fileDoc.lastBackupAt,
      source: typeof fileDoc.source === 'string' ? fileDoc.source : 'backup-status-file',
      staleAfterHours: typeof fileDoc.staleAfterHours === 'number' ? fileDoc.staleAfterHours : DEFAULT_BACKUP_STALE_HOURS,
    };
  }
  if (env.LW_LAST_BACKUP_AT?.trim()) {
    return {
      present: true,
      lastBackupAt: env.LW_LAST_BACKUP_AT.trim(),
      source: 'environment',
      staleAfterHours: DEFAULT_BACKUP_STALE_HOURS,
    };
  }
  return { present: false, lastBackupAt: null, source: 'unconfigured', staleAfterHours: DEFAULT_BACKUP_STALE_HOURS };
}

async function readRestoreObservation(deps: OperatorConfidenceDeps, includeAuditRead = true): Promise<RestoreObservation> {
  if (deps.options?.restoreStatus) {
    const supplied = await deps.options.restoreStatus();
    if (supplied) return supplied;
  }
  const env = deps.env ?? process.env;
  const fileDoc = readJsonFileSafe(env.LW_RESTORE_STATUS_FILE);
  if (fileDoc) {
    return {
      verified: fileDoc.verified === true,
      lastVerifiedRestoreAt: typeof fileDoc.lastVerifiedRestoreAt === 'string' ? fileDoc.lastVerifiedRestoreAt : null,
      target: typeof fileDoc.target === 'string' ? fileDoc.target : null,
      rendersVerified: fileDoc.rendersVerified === true,
      staleAfterDays: typeof fileDoc.staleAfterDays === 'number' ? fileDoc.staleAfterDays : DEFAULT_RESTORE_STALE_DAYS,
      failed: fileDoc.failed === true,
      note: typeof fileDoc.note === 'string' ? fileDoc.note : undefined,
    };
  }
  if (env.LW_LAST_VERIFIED_RESTORE_AT?.trim()) {
    return {
      verified: true,
      lastVerifiedRestoreAt: env.LW_LAST_VERIFIED_RESTORE_AT.trim(),
      target: 'recorded-restore-rehearsal',
      rendersVerified: true,
      staleAfterDays: DEFAULT_RESTORE_STALE_DAYS,
    };
  }
  if (includeAuditRead) {
    const rehearsals = await deps.store.listAuditBefore(Number.MAX_SAFE_INTEGER, 1, { action: 'recovery.rehearsal', subject: 'recovery:rehearsal' });
    const latest = rehearsals[0];
    if (latest && latest.payload?.ok === true) {
      return {
        verified: true,
        lastVerifiedRestoreAt: latest.at,
        target: 'isolated-disposable-fixture',
        rendersVerified: latest.payload?.rendersVerified === true,
        staleAfterDays: DEFAULT_RESTORE_STALE_DAYS,
        note: 'Verified on an isolated disposable fixture. Full production database restore should also be rehearsed by the host administrator.',
      };
    }
  }
  return { verified: false, lastVerifiedRestoreAt: null, target: null, rendersVerified: false, staleAfterDays: DEFAULT_RESTORE_STALE_DAYS };
}

// --- Shared lockout guards (used by both Plan 90 endpoints and existing routes) ---

const ADMIN_LOCKOUT_ACTIONS = ['grant.edit', 'instance.config', 'policy.edit'] as const;

export interface LockoutAssessment {
  selfLockoutRisk: boolean;
  lastAdminRisk: boolean;
  riskReasons: string[];
}

export function assessGrantLockout(
  actor: UserRecord,
  users: readonly UserRecord[],
  beforeGrants: Grant[],
  afterGrants: Grant[],
): LockoutAssessment {
  const actorCtx: PrincipalCtx = { userId: actor.id, groups: actor.groups, role: actor.role as Role };
  const activeUsers = users.filter((u) => !u.disabledAt);
  const checkUsers: UserRecord[] = activeUsers.some((u) => u.id === actor.id) ? activeUsers : [actor, ...activeUsers];

  const actorHeldBefore = ADMIN_LOCKOUT_ACTIONS.filter((action) => evaluate(actorCtx, action, ['*'], beforeGrants));
  const actorLostAdmin = actorHeldBefore.filter((action) => !evaluate(actorCtx, action, ['*'], afterGrants));
  const selfLockoutRisk = actorLostAdmin.length > 0;

  const adminsBeforeGrantEdit = checkUsers.filter((u) => evaluate({ userId: u.id, groups: u.groups, role: u.role as Role }, 'grant.edit', ['*'], beforeGrants)).length;
  const adminsAfterGrantEdit = checkUsers.filter((u) => evaluate({ userId: u.id, groups: u.groups, role: u.role as Role }, 'grant.edit', ['*'], afterGrants)).length;
  const ownersBeforeConfig = checkUsers.filter((u) => evaluate({ userId: u.id, groups: u.groups, role: u.role as Role }, 'instance.config', ['*'], beforeGrants)).length;
  const ownersAfterConfig = checkUsers.filter((u) => evaluate({ userId: u.id, groups: u.groups, role: u.role as Role }, 'instance.config', ['*'], afterGrants)).length;

  const lastAdminRisk = (adminsBeforeGrantEdit > 0 && adminsAfterGrantEdit === 0)
    || (ownersBeforeConfig > 0 && ownersAfterConfig === 0);

  const riskReasons: string[] = [];
  if (selfLockoutRisk) {
    riskReasons.push(`This change would remove your own administrative access (${actorLostAdmin.join(', ')}).`);
  }
  if (lastAdminRisk) {
    riskReasons.push('This change would leave zero active administrators able to manage permissions or instance configuration.');
  }
  return { selfLockoutRisk, lastAdminRisk, riskReasons };
}

export function assessLocalGroupsLockout(
  actor: UserRecord,
  target: UserRecord,
  nextLocalGroups: readonly string[],
  users: readonly UserRecord[],
  grants: Grant[],
  roleGroups: RoleGroups,
): LockoutAssessment {
  const activeUsers = users.filter((u) => !u.disabledAt);
  const checkUsers: UserRecord[] = activeUsers.some((u) => u.id === actor.id) ? activeUsers : [actor, ...activeUsers];
  const nextGroups = [...new Set([...target.idpGroups, ...nextLocalGroups])];
  const nextRole = roleFromGroups(nextGroups, roleGroups);

  const ctxOf = (u: UserRecord, after: boolean): PrincipalCtx => (
    after && u.id === target.id
      ? { userId: u.id, groups: nextGroups, role: nextRole }
      : { userId: u.id, groups: u.groups, role: u.role as Role }
  );

  const actorBefore = ctxOf(actor, false);
  const actorAfter = ctxOf(actor, true);
  const actorHeldBefore = ADMIN_LOCKOUT_ACTIONS.filter((action) => evaluate(actorBefore, action, ['*'], grants));
  const actorLostAdmin = actorHeldBefore.filter((action) => !evaluate(actorAfter, action, ['*'], grants));
  const selfLockoutRisk = actorLostAdmin.length > 0;

  const adminsBeforeGrantEdit = checkUsers.filter((u) => evaluate(ctxOf(u, false), 'grant.edit', ['*'], grants)).length;
  const adminsAfterGrantEdit = checkUsers.filter((u) => evaluate(ctxOf(u, true), 'grant.edit', ['*'], grants)).length;
  const ownersBeforeConfig = checkUsers.filter((u) => evaluate(ctxOf(u, false), 'instance.config', ['*'], grants)).length;
  const ownersAfterConfig = checkUsers.filter((u) => evaluate(ctxOf(u, true), 'instance.config', ['*'], grants)).length;

  const lastAdminRisk = (adminsBeforeGrantEdit > 0 && adminsAfterGrantEdit === 0)
    || (ownersBeforeConfig > 0 && ownersAfterConfig === 0);

  const riskReasons: string[] = [];
  if (selfLockoutRisk) {
    riskReasons.push(`This group change would remove your own administrative access (${actorLostAdmin.join(', ')}).`);
  }
  if (lastAdminRisk) {
    riskReasons.push('This group change would leave zero active administrators able to manage permissions or instance configuration.');
  }
  return { selfLockoutRisk, lastAdminRisk, riskReasons };
}

/**
 * Evaluate readiness and whether setup should be skipped for this caller.
 */
export async function evaluateReadiness(deps: OperatorConfidenceDeps, user: UserRecord) {
  const grants = await deps.store.listGrants();
  const principal: PrincipalCtx = { userId: user.id, groups: user.groups, role: user.role as Role };
  const canConfigure = evaluate(principal, 'instance.config', ['*'], grants);
  const hasDelegatedTask = !canConfigure && (
    evaluate(principal, 'audit.export', ['*'], grants)
    || evaluate(principal, 'programme.manage', ['*'], grants)
    || evaluate(principal, 'policy.edit', ['*'], grants)
    || evaluate(principal, 'grant.edit', ['*'], grants)
    || evaluate(principal, 'message.send', ['*'], grants)
  );

  const nowIso = deps.now().toISOString();

  if (!canConfigure) {
    return {
      version: 1,
      checkedAt: nowIso,
      skipSetup: true,
      setupRequired: false,
      reason: hasDelegatedTask ? 'delegated-task' : 'not-required',
      message: hasDelegatedTask
        ? 'Your account has a scoped workspace task. Instance setup is skipped.'
        : 'Instance setup is not required for your account.',
      canConfigure: false,
      ready: null,
      appSteps: [],
      hostAdminSteps: [],
      optionalProviders: [],
      lastTestOutput: null,
    };
  }

  const [report, reachable, pending, testOutputs] = await Promise.all([
    deps.setupReport(),
    deps.store.ping().catch(() => false),
    deps.store.pendingMigrations().catch(() => null),
    deps.store.listAuditBefore(Number.MAX_SAFE_INTEGER, 1, { action: 'setup.readiness.test_output', subject: 'setup:readiness' }),
  ]);

  const prod = productionMode(deps.config, deps.env);
  const validTools = report.pack.tools.filter((tool) => tool.valid);
  const sampleTool = validTools.find((tool) => tool.serverFormats.includes('svg')) ?? validTools[0] ?? null;
  const lastTest = testOutputs[0]?.payload?.ok === true ? {
    checkedAt: testOutputs[0].at,
    toolId: String(testOutputs[0].payload.toolId ?? ''),
    format: String(testOutputs[0].payload.format ?? 'svg'),
    bytes: Number(testOutputs[0].payload.bytes ?? 0),
    disposableFixture: true,
    externalPublication: false,
  } : null;

  const hasName = Boolean(deps.config.instance.name && deps.config.instance.name.trim().length > 0 && deps.config.instance.name.trim().toLowerCase() !== 'lolly');
  const hasIdentity = Boolean((deps.config.idp.issuer && deps.config.idp.clientId) || deps.config.proxyAuth.enabled || passwordIdpOf(deps.config));
  const durable = deps.store.storageKind === 'postgres';
  const httpsBase = (() => {
    try {
      const parsed = new URL(deps.config.instance.baseUrl);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  })();
  const secretsStrong = Buffer.byteLength(deps.secrets.session) >= 32 && Buffer.byteLength(deps.secrets.link) >= 32;
  const migrationsClean = pending !== null && pending.length === 0;

  const blockingFailures = !reachable || !migrationsClean || !report.ready || !report.pack.compatible;
  const instanceReady = !blockingFailures && (prod
    ? (durable && !deps.config.dev.enabled && hasIdentity && httpsBase && secretsStrong)
    : (Boolean(deps.config.instance.name?.trim()) && report.pack.compatible && validTools.length > 0 && (hasIdentity || Boolean(lastTest))));

  const appSteps = [
    {
      id: 'service-name',
      title: 'Name the service',
      owner: 'app-admin' as const,
      status: hasName ? 'done' : 'pending',
      detail: hasName
        ? `Service is named "${deps.config.instance.name}".`
        : 'Give this service a clear organisation name so people recognize where they signed in.',
      href: '#/setup',
    },
    {
      id: 'brand-pack',
      title: 'Choose a brand and check the pack',
      owner: 'app-admin' as const,
      status: report.pack.compatible ? 'done' : 'attention',
      detail: report.pack.compatible
        ? `Brand pack loads with ${validTools.length} compatible ${validTools.length === 1 ? 'tool' : 'tools'}.`
        : 'Selected brand pack is missing or incompatible with the installed engine.',
      href: '#/design',
    },
    {
      id: 'sample-member',
      title: 'Open a sample as a member',
      owner: 'app-admin' as const,
      status: sampleTool ? 'ready' : 'blocked',
      detail: sampleTool
        ? `Sample tool "${sampleTool.id}" is available to preview as a member.`
        : 'Add or mount a compatible tool before opening a member sample.',
      sampleToolId: sampleTool?.id ?? null,
      href: '#/preview',
    },
    {
      id: 'test-output',
      title: 'Complete a synthetic test output',
      owner: 'app-admin' as const,
      status: lastTest ? 'done' : (sampleTool ? 'pending' : 'blocked'),
      detail: lastTest
        ? `Verified disposable ${lastTest.format.toUpperCase()} output for "${lastTest.toolId}" (${lastTest.bytes} bytes, no external publication).`
        : 'Run a disposable test render to prove output generation works with zero external publication.',
      requiresExplicitIntent: true,
      disposableFixture: true,
      externalPublication: false,
      sampleToolId: sampleTool?.id ?? null,
    },
  ];

  const hostAdminSteps = [
    {
      id: 'durable-storage',
      title: 'Connect durable database storage',
      owner: 'host-admin' as const,
      required: prod,
      status: durable ? 'done' : (prod ? 'attention' : 'optional'),
      detail: durable
        ? 'PostgreSQL durable database is connected.'
        : 'State uses in-memory storage and clears on restart. Ask a host administrator to configure DATABASE_URL.',
    },
    {
      id: 'transport-https',
      title: 'Configure public HTTPS address',
      owner: 'host-admin' as const,
      required: prod,
      status: httpsBase ? 'done' : (prod ? 'attention' : 'optional'),
      detail: httpsBase
        ? 'Public base URL uses HTTPS.'
        : 'Ask a host administrator to set instance.baseUrl to the public HTTPS address.',
    },
    {
      id: 'signing-secrets',
      title: 'Provide stable session and link secrets',
      owner: 'host-admin' as const,
      required: prod,
      status: secretsStrong ? 'done' : (prod ? 'attention' : 'optional'),
      detail: secretsStrong
        ? 'Session and link signing secrets meet length requirements.'
        : 'Ask a host administrator to configure LW_SESSION_SECRET and LW_LINK_SECRET (at least 32 bytes each).',
    },
    {
      id: 'real-identity',
      title: 'Configure organisation sign-in and disable dev login',
      owner: 'host-admin' as const,
      required: prod,
      status: (hasIdentity && !deps.config.dev.enabled) ? 'done' : (prod ? 'attention' : 'optional'),
      detail: (hasIdentity && !deps.config.dev.enabled)
        ? 'Real identity provider is active and development login is disabled.'
        : 'Configure OIDC, authenticating proxy or password sign-in and disable dev.enabled before production.',
    },
  ];

  const optionalProviders = [
    {
      id: 'asset-providers',
      title: 'External asset providers (DAM / storage)',
      optional: true,
      configured: (await deps.store.listProviders({ includeFragment: false })).length > 0,
      href: '#/providers',
      note: 'Optional. Built-in brand assets work without remote providers.',
    },
    {
      id: 'render-worker',
      title: 'Chromium render worker',
      optional: true,
      configured: Boolean(deps.config.render.worker.url),
      href: '#/setup',
      note: 'Optional for basic SVG/PNG tools. Required only for hooked or video formats.',
    },
    {
      id: 'scim-provisioning',
      title: 'SCIM directory provisioning',
      optional: true,
      configured: (await deps.store.listScimTokens()).some((t) => !t.revokedAt),
      href: '#/tokens',
      note: 'Optional. People can sign in without automated SCIM sync.',
    },
  ];

  return {
    version: 1,
    checkedAt: nowIso,
    mode: report.mode,
    ready: instanceReady,
    skipSetup: instanceReady,
    setupRequired: !instanceReady,
    reason: instanceReady ? 'instance-ready' : 'setup-needed',
    message: instanceReady
      ? 'This instance is ready. Setup is skipped.'
      : 'Complete the short app steps below. Host-level items are listed separately so you know what needs an infrastructure administrator.',
    canConfigure: true,
    appSteps,
    hostAdminSteps,
    optionalProviders,
    lastTestOutput: lastTest,
  };
}

/**
 * Build structured read-only health records answering the four plain questions.
 * Uses bounded audit tail verification (never an unbounded listAudit scan),
 * verifies OIDC discovery receipt fingerprint against current identity settings,
 * and never treats local S3 usage counters as proof of bucket reachability.
 */
export async function evaluateHealthChecks(
  deps: OperatorConfidenceDeps,
  user: UserRecord,
  opts: { includeAuditCheck?: boolean } = {},
) {
  const now = deps.now();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const staleMs = deps.options?.probeStaleAfterMs ?? DEFAULT_PROBE_STALE_MS;
  const providerStaleMs = deps.options?.providerStaleAfterMs ?? DEFAULT_PROVIDER_STALE_MS;
  const includeAuditCheck = opts.includeAuditCheck !== false;

  const grants = await deps.store.listGrants();
  const principal: PrincipalCtx = { userId: user.id, groups: user.groups, role: user.role as Role };

  const [storeOk, pendingMigrations, report, providers, renderQueueEntries, identityAudit, recentAuditTail, workerStatus] = await Promise.all([
    deps.store.ping().catch(() => false),
    deps.store.pendingMigrations().catch(() => null),
    deps.setupReport().catch(() => null),
    deps.store.listProviders({ includeFragment: false }).catch(() => null),
    deps.store.renderQueue().catch(() => null),
    includeAuditCheck
      ? deps.store.listAuditBefore(Number.MAX_SAFE_INTEGER, 1, { action: 'setup.identity.test', subject: 'setup:identity' }).catch(() => [])
      : Promise.resolve([]),
    includeAuditCheck ? deps.store.listAuditBefore(Number.MAX_SAFE_INTEGER, AUDIT_TAIL_LIMIT).catch(() => null) : Promise.resolve(null),
    deps.workerState ? deps.workerState().catch(() => 'unreachable' as const) : Promise.resolve(null),
  ]);

  const identityProbe = deps.options?.identityProbe
    ? await Promise.resolve(deps.options.identityProbe()).catch(() => ({ status: 'unknown' as const, checkedAt: null, detail: 'Identity probe unavailable.' }))
    : null;
  const deliveryProbe = deps.options?.deliveryProbe
    ? await Promise.resolve(deps.options.deliveryProbe()).catch(() => ({ status: 'unknown' as const, checkedAt: null, detail: 'Delivery probe unavailable.' }))
    : null;
  const storageProbe = deps.options?.storageProbe
    ? await Promise.resolve(deps.options.storageProbe()).catch(() => ({ status: 'unknown' as const, checkedAt: null, detail: 'Storage probe unavailable.' }))
    : null;

  const prod = productionMode(deps.config, deps.env);
  const env = deps.env ?? process.env;
  const currentIdentityFingerprint = identitySettingsHash(deps.config);

  // 1. Can people sign in?
  const hasPrimaryOidc = Boolean(deps.config.idp.issuer && deps.config.idp.clientId);
  const hasProxy = deps.config.proxyAuth.enabled;
  const hasPassword = Boolean(passwordIdpOf(deps.config));
  const hasDev = deps.config.dev.enabled;
  const sessionSecretOk = Buffer.byteLength(deps.secrets.session) >= 32;
  const missingAdditionalSecrets = deps.config.idp.additional
    .filter((idp) => idp.clientSecretRef && !env[idp.clientSecretRef]?.trim())
    .map((idp) => idp.displayName || idp.id);

  let signInStatus: HealthStatus = 'healthy';
  let signInSource = 'store.ping+identity-config';
  let signInCheckedAt: string | null = nowIso;
  let signInFreshness: Freshness = 'fresh';
  let signInAge: number | null = 0;
  let signInImpact = 'People can sign in with the configured sign-in method.';
  let signInAffected: string[] = [];
  let signInNextAction = 'No action required.';
  let signInTelemetryUnavailable = false;

  if (!storeOk) {
    signInStatus = 'failed';
    signInImpact = 'Sessions cannot be verified because the database store did not answer.';
    signInAffected = ['All sign-ins and active sessions'];
    signInNextAction = 'Check database reachability and restore store connectivity.';
  } else if (prod && !sessionSecretOk) {
    signInStatus = 'failed';
    signInImpact = 'Session cookies cannot be signed safely because LW_SESSION_SECRET is missing or too short.';
    signInAffected = ['All browser and console sign-ins'];
    signInNextAction = 'Ask a host administrator to configure a 32-byte LW_SESSION_SECRET.';
  } else if (!hasPrimaryOidc && !hasProxy && !hasPassword && !hasDev) {
    signInStatus = 'failed';
    signInImpact = 'No sign-in method is configured on this deployment.';
    signInAffected = ['All users trying to sign in'];
    signInNextAction = 'Configure OIDC, authenticating proxy or password sign-in in Server setup.';
  } else if (identityProbe) {
    signInSource = 'identity-probe';
    signInCheckedAt = identityProbe.checkedAt;
    const f = freshnessOf(identityProbe.checkedAt, nowMs, staleMs);
    signInFreshness = f.freshness;
    signInAge = f.ageSeconds;
    if (identityProbe.status === 'failed') {
      signInStatus = 'failed';
      signInImpact = identityProbe.detail || 'The identity provider probe failed; new sign-ins may fail.';
      signInAffected = identityProbe.affectedProviders?.length ? identityProbe.affectedProviders : ['New user sign-ins'];
      signInNextAction = 'Inspect identity provider discovery and credentials in Server setup.';
    } else if (identityProbe.status === 'unknown') {
      signInStatus = 'unknown';
      signInTelemetryUnavailable = true;
      signInImpact = identityProbe.detail || 'Identity probe telemetry is unavailable. Do not assume sign-in is healthy or broken.';
      signInAffected = ['Sign-in health verification'];
      signInNextAction = 'Run the OIDC discovery test once telemetry connectivity returns.';
    } else if (f.freshness === 'stale') {
      signInStatus = 'stale';
      signInImpact = 'The last identity provider probe is older than the freshness threshold.';
      signInAffected = ['Identity provider confidence'];
      signInNextAction = 'Run a fresh identity discovery check in Server setup.';
    } else if (identityProbe.status === 'degraded' || missingAdditionalSecrets.length > 0) {
      signInStatus = 'degraded';
      const affected = [...(identityProbe.affectedProviders ?? []), ...missingAdditionalSecrets];
      signInImpact = identityProbe.detail || `Primary sign-in works, but secondary sign-in options need attention (${affected.join(', ')}).`;
      signInAffected = affected.map((name) => `Sign-in via ${name}`);
      signInNextAction = 'Review missing provider secrets or secondary IdP settings.';
    }
  } else if (hasPrimaryOidc) {
    const latestReceipt = identityAudit[0];
    const matchesCurrentConfig = latestReceipt?.payload?.fingerprint === currentIdentityFingerprint;
    if (!latestReceipt || !matchesCurrentConfig) {
      signInStatus = 'unknown';
      signInSource = 'identity-discovery-audit';
      signInCheckedAt = null;
      signInFreshness = 'unknown';
      signInAge = null;
      signInTelemetryUnavailable = true;
      signInImpact = latestReceipt
        ? 'Identity settings changed since the last OIDC discovery check; no discovery receipt matches the current settings.'
        : 'OIDC is configured, but no live discovery check has been recorded yet.';
      signInAffected = ['OIDC sign-in verification'];
      signInNextAction = 'Run "Test installed OIDC discovery" in Server setup.';
    } else {
      signInSource = 'identity-discovery-audit';
      signInCheckedAt = latestReceipt.at;
      const f = freshnessOf(latestReceipt.at, nowMs, staleMs);
      signInFreshness = f.freshness;
      signInAge = f.ageSeconds;
      if (latestReceipt.payload?.ok === false) {
        signInStatus = 'failed';
        signInImpact = 'The most recent OIDC discovery check failed.';
        signInAffected = ['OIDC sign-ins'];
        signInNextAction = 'Verify the OIDC issuer URL and run the discovery test again.';
      } else if (f.freshness === 'stale') {
        signInStatus = 'stale';
        signInImpact = 'The recorded OIDC discovery check is stale.';
        signInAffected = ['OIDC verification freshness'];
        signInNextAction = 'Re-run the OIDC discovery check in Server setup.';
      } else if (missingAdditionalSecrets.length > 0) {
        signInStatus = 'degraded';
        signInImpact = `Primary OIDC passed, but additional sign-in providers are missing secrets: ${missingAdditionalSecrets.join(', ')}.`;
        signInAffected = missingAdditionalSecrets.map((name) => `Sign-in via ${name}`);
        signInNextAction = 'Set the missing client secret environment variables or remove the unused provider.';
      }
    }
  } else if (missingAdditionalSecrets.length > 0) {
    signInStatus = 'degraded';
    signInImpact = `Additional sign-in providers are missing secrets: ${missingAdditionalSecrets.join(', ')}.`;
    signInAffected = missingAdditionalSecrets.map((name) => `Sign-in via ${name}`);
    signInNextAction = 'Configure the missing secret environment variables with a host administrator.';
  }

  const signInCheck: HealthCheckRecord = {
    id: 'sign-in',
    question: 'Can people sign in?',
    label: 'Sign-in and sessions',
    status: signInStatus,
    source: signInSource,
    checkedAt: signInCheckedAt,
    freshness: signInFreshness,
    ageSeconds: signInAge,
    scope: 'All people signing into Lolly and the console',
    impact: signInImpact,
    affectedWork: signInAffected,
    nextAction: signInNextAction,
    permittedRemediation: remediation(principal, grants, 'instance.config', '#/setup', !storeOk || (prod && !sessionSecretOk)),
    ...(signInTelemetryUnavailable ? { telemetryUnavailable: true } : {}),
  };

  // 2. Can people find work?
  const enabledProviders = Array.isArray(providers) ? providers.filter((p) => p.enabled) : null;
  const failingProviders = enabledProviders ? enabledProviders.filter((p) => Boolean(p.state?.lastError)) : [];
  const staleProviders = enabledProviders
    ? enabledProviders.filter((p) => !p.state?.lastError && p.state?.lastSyncAt && freshnessOf(p.state.lastSyncAt, nowMs, providerStaleMs).freshness === 'stale')
    : [];
  const unprobedProviders = enabledProviders
    ? enabledProviders.filter((p) => !p.state?.lastError && !p.state?.lastSyncAt)
    : [];

  let findWorkStatus: HealthStatus = 'healthy';
  let findWorkSource = 'store+pack+providers';
  let findWorkCheckedAt: string | null = nowIso;
  let findWorkFreshness: Freshness = 'fresh';
  let findWorkAge: number | null = 0;
  let findWorkImpact = 'Projects, brand assets and tools are available to browse and search.';
  let findWorkAffected: string[] = [];
  let findWorkNextAction = 'No action required.';
  let findWorkTelemetryUnavailable = false;

  if (!storeOk || pendingMigrations === null) {
    findWorkStatus = 'failed';
    findWorkImpact = 'Projects and catalog records cannot be loaded because the store is unreachable.';
    findWorkAffected = ['Projects, sessions and catalog search'];
    findWorkNextAction = 'Restore database availability and re-check readiness.';
  } else if (pendingMigrations.length > 0) {
    findWorkStatus = 'degraded';
    findWorkImpact = `${pendingMigrations.length} pending database ${pendingMigrations.length === 1 ? 'migration needs' : 'migrations need'} to be applied.`;
    findWorkAffected = ['Schema-dependent workspace features'];
    findWorkNextAction = 'Run database migrations during a maintenance window.';
  } else if (!report || !report.pack.compatible) {
    findWorkStatus = 'failed';
    findWorkImpact = 'The mounted brand pack could not be loaded cleanly.';
    findWorkAffected = ['Tools and brand catalog'];
    findWorkNextAction = 'Inspect the mounted pack in Server setup and run inspect:pack.';
  } else if (enabledProviders === null) {
    findWorkStatus = 'unknown';
    findWorkTelemetryUnavailable = true;
    findWorkFreshness = 'unknown';
    findWorkCheckedAt = null;
    findWorkAge = null;
    findWorkImpact = 'External asset provider status could not be read. Core pack tools remain available.';
    findWorkAffected = ['External asset source status'];
    findWorkNextAction = 'Open Asset sources and retry provider health checks.';
  } else if (failingProviders.length > 0) {
    findWorkStatus = 'degraded';
    findWorkSource = 'provider-sync-state';
    const names = failingProviders.map((p) => p.label || p.id);
    findWorkImpact = `Core tools and local work are available, but ${failingProviders.length} remote asset ${failingProviders.length === 1 ? 'provider is' : 'providers are'} failing (${names.join(', ')}).`;
    findWorkAffected = names.map((name) => `Remote assets from ${name}`);
    findWorkNextAction = 'Open Asset sources to inspect provider credentials and sync diagnostics.';
  } else if (staleProviders.length > 0) {
    findWorkStatus = 'stale';
    findWorkSource = 'provider-sync-state';
    const oldestSync = staleProviders.map((p) => p.state.lastSyncAt!).sort()[0] ?? null;
    const f = freshnessOf(oldestSync, nowMs, providerStaleMs);
    findWorkCheckedAt = oldestSync;
    findWorkFreshness = f.freshness;
    findWorkAge = f.ageSeconds;
    const names = staleProviders.map((p) => p.label || p.id);
    findWorkImpact = `Remote asset index from ${names.join(', ')} has not refreshed recently; cached entries may be outdated.`;
    findWorkAffected = names.map((name) => `Freshness of ${name} assets`);
    findWorkNextAction = 'Trigger a refresh in Asset sources to verify upstream connectivity.';
  } else if (unprobedProviders.length > 0) {
    findWorkStatus = 'unknown';
    findWorkSource = 'provider-sync-state';
    findWorkCheckedAt = null;
    findWorkFreshness = 'unknown';
    findWorkAge = null;
    findWorkTelemetryUnavailable = true;
    const names = unprobedProviders.map((p) => p.label || p.id);
    findWorkImpact = `Enabled asset ${unprobedProviders.length === 1 ? 'provider has' : 'providers have'} not completed an initial sync yet (${names.join(', ')}).`;
    findWorkAffected = names.map((name) => `Assets from ${name}`);
    findWorkNextAction = 'Run a sync or health check in Asset sources.';
  }

  const findWorkCheck: HealthCheckRecord = {
    id: 'find-work',
    question: 'Can people find work?',
    label: 'Projects, tools and asset sources',
    status: findWorkStatus,
    source: findWorkSource,
    checkedAt: findWorkCheckedAt,
    freshness: findWorkFreshness,
    ageSeconds: findWorkAge,
    scope: failingProviders.length > 0
      ? `Core workspace healthy; affected sources: ${failingProviders.map((p) => p.label || p.id).join(', ')}`
      : 'Workspace projects, pack tools and configured asset sources',
    impact: findWorkImpact,
    affectedWork: findWorkAffected,
    nextAction: findWorkNextAction,
    permittedRemediation: remediation(
      principal,
      grants,
      failingProviders.length > 0 || staleProviders.length > 0 || unprobedProviders.length > 0 ? 'catalog.provider.read' : 'instance.config',
      failingProviders.length > 0 || staleProviders.length > 0 || unprobedProviders.length > 0 ? '#/providers' : '#/setup',
      !storeOk,
    ),
    ...(findWorkTelemetryUnavailable ? { telemetryUnavailable: true } : {}),
  };

  // 3. Can people render?
  const renderQueueEnabled = deps.options?.renderQueueEnabled ?? deps.renderQueueEnabled;
  const workerConfigured = Boolean(deps.config.render.worker.url);
  const workerSecretMissing = workerConfigured && !deps.secrets.renderWorker;
  const queuedRenderCount = Array.isArray(renderQueueEntries)
    ? renderQueueEntries.reduce((sum, entry) => sum + entry.queued, 0)
    : null;

  let renderQueueCheck: HealthCheckRecord;
  if (!renderQueueEnabled) {
    renderQueueCheck = {
      id: 'render-queue',
      label: 'Background render queue',
      status: 'disabled',
      source: 'host-runtime',
      checkedAt: nowIso,
      freshness: 'not-applicable',
      ageSeconds: 0,
      scope: 'Asynchronous durable render jobs',
      impact: 'Background render queue is disabled on this host. Direct synchronous rendering still runs when supported.',
      affectedWork: [],
      nextAction: 'No failure detected. Enable the durable render runner on a long-lived host if queued renders are needed.',
      permittedRemediation: remediation(principal, grants, 'instance.config', '#/setup', true),
    };
  } else if (queuedRenderCount === null) {
    renderQueueCheck = {
      id: 'render-queue',
      label: 'Background render queue',
      status: 'unknown',
      source: 'store.renderQueue',
      checkedAt: null,
      freshness: 'unknown',
      ageSeconds: null,
      scope: 'Asynchronous durable render jobs',
      impact: 'Render queue depth could not be read from the store.',
      affectedWork: ['Queued render visibility'],
      nextAction: 'Check database connectivity and retry.',
      permittedRemediation: remediation(principal, grants, 'telemetry.view', '#/overview', true),
      telemetryUnavailable: true,
    };
  } else {
    renderQueueCheck = {
      id: 'render-queue',
      label: 'Background render queue',
      status: 'healthy',
      source: 'store.renderQueue',
      checkedAt: nowIso,
      freshness: 'fresh',
      ageSeconds: 0,
      scope: 'Asynchronous durable render jobs',
      impact: queuedRenderCount === 0
        ? 'Durable render queue is active with no backlog.'
        : `Durable render queue is active (${queuedRenderCount} queued).`,
      affectedWork: [],
      nextAction: 'No action required.',
      permittedRemediation: remediation(principal, grants, 'telemetry.view', '#/overview', false),
    };
  }

  let renderStatus: HealthStatus = 'healthy';
  let renderSource = 'render-capabilities+pack';
  let renderCheckedAt: string | null = nowIso;
  let renderFreshness: Freshness = 'fresh';
  let renderAge: number | null = 0;
  let renderImpact = `In-process rendering is available (${deps.renderCaps.formats.join(', ') || 'svg'}).`;
  let renderAffected: string[] = [];
  let renderNextAction = 'No action required.';

  if (!report || !report.pack.compatible) {
    renderStatus = 'failed';
    renderImpact = 'No compatible tool pack is loaded for rendering.';
    renderAffected = ['All server-side renders'];
    renderNextAction = 'Fix the mounted brand pack in Server setup.';
  } else if (workerSecretMissing) {
    renderStatus = 'degraded';
    renderSource = 'render-worker-config';
    renderImpact = 'A render worker URL is configured without LW_RENDER_WORKER_SECRET. In-process SVG/PNG tools still work, but worker formats will fail.';
    renderAffected = ['Hooked and Chromium worker renders'];
    renderNextAction = 'Ask a host administrator to set LW_RENDER_WORKER_SECRET.';
  } else if (workerConfigured && workerStatus === 'unreachable') {
    renderStatus = deps.config.deployment.requireServerRendering ? 'failed' : 'degraded';
    renderSource = 'worker-probe';
    renderImpact = 'The configured Chromium render worker did not answer its health probe. Simple in-process formats remain unaffected.';
    renderAffected = ['Hooked tools and Chromium raster/PDF renders'];
    renderNextAction = 'Check the render worker pod or service logs and confirm network reachability.';
  } else if (!renderQueueEnabled && deps.config.deployment.requireServerRendering && !workerConfigured) {
    renderStatus = 'disabled';
    renderSource = 'host-runtime';
    renderFreshness = 'not-applicable';
    renderImpact = 'Background render queue and external render worker are disabled on this host.';
    renderAffected = ['Asynchronous queued renders'];
    renderNextAction = 'Use direct rendering or enable the background runner on a long-lived host.';
  } else if (!renderQueueEnabled) {
    renderImpact = `Direct rendering is healthy (${deps.renderCaps.formats.join(', ') || 'svg'}). Background render queue is disabled on this host.`;
  }

  const renderCheck: HealthCheckRecord = {
    id: 'render',
    question: 'Can people render?',
    label: 'Rendering and worker pipeline',
    status: renderStatus,
    source: renderSource,
    checkedAt: renderCheckedAt,
    freshness: renderFreshness,
    ageSeconds: renderAge,
    scope: workerConfigured ? 'In-process engine and configured Chromium worker' : 'In-process rendering engine',
    impact: renderImpact,
    affectedWork: renderAffected,
    nextAction: renderNextAction,
    permittedRemediation: remediation(principal, grants, 'instance.config', '#/setup', workerConfigured && (workerStatus === 'unreachable' || workerSecretMissing)),
  };

  // 4. Can people receive results?
  const deliveryQueueEnabled = deps.options?.deliveryQueueEnabled ?? deps.deliveryQueueEnabled;
  const linkSecretOk = Buffer.byteLength(deps.secrets.link) >= 32;
  const enabledDestinations = [...deps.deliveryDestinations.values()].filter((d) => d.enabled === true);
  const blobDriver = deps.options?.storageBackend?.blobDriver ?? deps.blobs.driver ?? 'memory';

  // Local usage counters on S3 do NOT contact the bucket; require a real probe for S3.
  let blobReachability: 'healthy' | 'failed' | 'unknown' | 'stale' = 'healthy';
  let blobCheckedAt: string | null = nowIso;
  let blobFreshness: Freshness = 'fresh';
  let blobAge: number | null = 0;
  let blobDetail: string | null = null;
  if (storageProbe) {
    blobCheckedAt = storageProbe.checkedAt;
    const f = freshnessOf(storageProbe.checkedAt, nowMs, staleMs);
    blobFreshness = f.freshness;
    blobAge = f.ageSeconds;
    blobDetail = storageProbe.detail ?? null;
    if (storageProbe.status === 'failed') blobReachability = 'failed';
    else if (storageProbe.status === 'unknown') blobReachability = 'unknown';
    else if (f.freshness === 'stale') blobReachability = 'stale';
    else blobReachability = 'healthy';
  } else if (blobDriver === 's3') {
    blobReachability = 'unknown';
    blobCheckedAt = null;
    blobFreshness = 'unknown';
    blobAge = null;
    blobDetail = 'S3 blob storage connectivity has not been live-probed; local usage counters do not verify bucket reachability.';
  } else if (blobDriver === 'pg') {
    const pgBlobOk = storeOk && await (deps.blobs.usage ? deps.blobs.usage().then(() => true, () => false) : Promise.resolve(true));
    blobReachability = pgBlobOk ? 'healthy' : 'failed';
  } else {
    const usageOk = await (deps.blobs.usage ? deps.blobs.usage().then(() => true, () => false) : Promise.resolve(true));
    blobReachability = usageOk ? 'healthy' : 'failed';
  }

  const deliveryQueueCheck: HealthCheckRecord = !deliveryQueueEnabled
    ? {
        id: 'delivery-queue',
        label: 'Scheduled delivery queue',
        status: 'disabled',
        source: 'delivery-scheduler',
        checkedAt: nowIso,
        freshness: 'not-applicable',
        ageSeconds: 0,
        scope: 'Scheduled outbound deliveries',
        impact: 'Scheduled delivery queue is disabled on this host. Direct downloads and share links remain unaffected.',
        affectedWork: [],
        nextAction: 'No failure detected. Start the delivery scheduler on a long-lived host to dispatch scheduled deliveries.',
        permittedRemediation: remediation(principal, grants, 'instance.config', '#/setup', true),
      }
    : {
        id: 'delivery-queue',
        label: 'Scheduled delivery queue',
        status: 'healthy',
        source: 'delivery-scheduler',
        checkedAt: nowIso,
        freshness: 'fresh',
        ageSeconds: 0,
        scope: 'Scheduled outbound deliveries',
        impact: enabledDestinations.length
          ? `Delivery scheduler is active for ${enabledDestinations.length} enabled ${enabledDestinations.length === 1 ? 'destination' : 'destinations'}.`
          : 'Delivery scheduler is active. No external delivery destinations are enabled yet.',
        affectedWork: [],
        nextAction: 'No action required.',
        permittedRemediation: remediation(principal, grants, 'telemetry.view', '#/overview', false),
      };

  let receiveStatus: HealthStatus = 'healthy';
  let receiveSource = `blobs:${blobDriver}+links+delivery`;
  let receiveCheckedAt: string | null = blobCheckedAt;
  let receiveFreshness: Freshness = blobFreshness;
  let receiveAge: number | null = blobAge;
  let receiveImpact = 'Downloads, share links and storage delivery are ready.';
  let receiveAffected: string[] = [];
  let receiveNextAction = 'No action required.';
  let receiveTelemetryUnavailable = false;

  if (blobReachability === 'failed') {
    receiveStatus = 'failed';
    receiveSource = `blob-store:${blobDriver}`;
    receiveImpact = blobDetail || 'Stored result bytes could not be reached in blob storage.';
    receiveAffected = ['Asset downloads and stored render outputs'];
    receiveNextAction = 'Check blob storage reachability and credentials.';
  } else if (blobReachability === 'unknown') {
    receiveStatus = 'unknown';
    receiveSource = `blob-store:${blobDriver}`;
    receiveTelemetryUnavailable = true;
    receiveImpact = blobDetail || 'Blob storage reachability is unverified.';
    receiveAffected = ['Stored blob reachability verification'];
    receiveNextAction = 'Run a live bucket connectivity check or inspect storage logs.';
  } else if (blobReachability === 'stale') {
    receiveStatus = 'stale';
    receiveSource = `blob-store:${blobDriver}`;
    receiveImpact = blobDetail || 'The latest storage connectivity probe is stale.';
    receiveAffected = ['Blob storage verification freshness'];
    receiveNextAction = 'Run a fresh storage connectivity check.';
  } else if (prod && !linkSecretOk) {
    receiveStatus = 'failed';
    receiveSource = 'link-signing-config';
    receiveImpact = 'Share and download links cannot be signed safely because LW_LINK_SECRET is missing or too short.';
    receiveAffected = ['Share links and signed downloads'];
    receiveNextAction = 'Ask a host administrator to configure a 32-byte LW_LINK_SECRET.';
  } else if (deliveryProbe) {
    receiveSource = 'delivery-probe';
    receiveCheckedAt = deliveryProbe.checkedAt;
    const f = freshnessOf(deliveryProbe.checkedAt, nowMs, staleMs);
    receiveFreshness = f.freshness;
    receiveAge = f.ageSeconds;
    if (deliveryProbe.status === 'failed') {
      receiveStatus = 'failed';
      receiveImpact = deliveryProbe.detail || 'Outbound delivery probe failed.';
      receiveAffected = deliveryProbe.failedDestinations?.length ? deliveryProbe.failedDestinations : ['Outbound deliveries'];
      receiveNextAction = 'Inspect destination connectivity and delivery logs.';
    } else if (deliveryProbe.status === 'unknown') {
      receiveStatus = 'unknown';
      receiveTelemetryUnavailable = true;
      receiveImpact = deliveryProbe.detail || 'Delivery probe telemetry is unavailable.';
      receiveAffected = ['Delivery health visibility'];
      receiveNextAction = 'Retry delivery verification once telemetry is reachable.';
    } else if (f.freshness === 'stale') {
      receiveStatus = 'stale';
      receiveImpact = 'The latest delivery health probe is stale.';
      receiveAffected = ['Outbound delivery confidence'];
      receiveNextAction = 'Run a fresh delivery check.';
    } else if (deliveryProbe.status === 'degraded') {
      receiveStatus = 'degraded';
      receiveImpact = deliveryProbe.detail || 'Direct downloads work, but one or more outbound destinations failed.';
      receiveAffected = deliveryProbe.failedDestinations ?? ['Partial outbound deliveries'];
      receiveNextAction = 'Inspect the affected delivery destination configuration.';
    }
  } else if (!deliveryQueueEnabled && enabledDestinations.length > 0) {
    receiveStatus = 'disabled';
    receiveSource = 'delivery-scheduler';
    receiveFreshness = 'not-applicable';
    receiveImpact = 'Direct downloads work, but the scheduled delivery queue is disabled for configured destinations.';
    receiveAffected = enabledDestinations.map((d) => `Scheduled delivery to ${d.label || d.id}`);
    receiveNextAction = 'Enable the delivery scheduler if scheduled outbound deliveries are expected.';
  }

  const receiveCheck: HealthCheckRecord = {
    id: 'receive-results',
    question: 'Can people receive results?',
    label: 'Downloads, share links and deliveries',
    status: receiveStatus,
    source: receiveSource,
    checkedAt: receiveCheckedAt,
    freshness: receiveFreshness,
    ageSeconds: receiveAge,
    scope: enabledDestinations.length > 0
      ? `Downloads, links and ${enabledDestinations.length} delivery ${enabledDestinations.length === 1 ? 'destination' : 'destinations'}`
      : 'Downloads and share links',
    impact: receiveImpact,
    affectedWork: receiveAffected,
    nextAction: receiveNextAction,
    permittedRemediation: remediation(principal, grants, 'instance.config', '#/setup', blobReachability === 'failed' || (prod && !linkSecretOk)),
    ...(receiveTelemetryUnavailable ? { telemetryUnavailable: true } : {}),
  };

  // Bounded audit tail check (at most AUDIT_TAIL_LIMIT recent events; skipped for support-only diagnostics).
  const extraChecks: HealthCheckRecord[] = [renderQueueCheck, deliveryQueueCheck];
  if (includeAuditCheck) {
    if (recentAuditTail === null) {
      extraChecks.push({
        id: 'audit-chain',
        label: 'Audit log chain (recent tail)',
        status: 'unknown',
        source: 'audit-tail-check',
        checkedAt: null,
        freshness: 'unknown',
        ageSeconds: null,
        scope: `Recent audit tail (last ${AUDIT_TAIL_LIMIT} events)`,
        impact: 'Recent audit log tail could not be read.',
        affectedWork: ['Audit integrity verification'],
        nextAction: 'Check database connectivity.',
        permittedRemediation: remediation(principal, grants, 'audit.export', '#/audit', true),
        telemetryUnavailable: true,
      });
    } else if (recentAuditTail.length === 0) {
      extraChecks.push({
        id: 'audit-chain',
        label: 'Audit log chain (recent tail)',
        status: 'healthy',
        source: 'audit-tail-check',
        checkedAt: nowIso,
        freshness: 'fresh',
        ageSeconds: 0,
        scope: `Recent audit tail (last ${AUDIT_TAIL_LIMIT} events)`,
        impact: 'Audit log is empty and intact.',
        affectedWork: [],
        nextAction: 'No action required.',
        permittedRemediation: remediation(principal, grants, 'audit.export', '#/audit', false),
      });
    } else {
      const anchor = await deps.store.getAuditAnchor().catch(() => null);
      const first = recentAuditTail[0]!;
      const tailAnchor = (first.seq > 1 && (!anchor || first.seq > anchor.seq + 1))
        ? { seq: first.seq - 1, hash: first.prevHash }
        : anchor;
      const chain = verifyChain(recentAuditTail, tailAnchor, deps.auditMacKey);
      extraChecks.push({
        id: 'audit-chain',
        label: 'Audit log chain (recent tail)',
        status: chain.ok ? 'healthy' : 'failed',
        source: 'audit-tail-check',
        checkedAt: nowIso,
        freshness: 'fresh',
        ageSeconds: 0,
        scope: `Recent audit tail (${recentAuditTail.length} events through #${recentAuditTail[recentAuditTail.length - 1]!.seq})`,
        impact: chain.ok
          ? `Recent audit tail verified (${recentAuditTail.length} events).`
          : `Audit chain verification failed at sequence #${chain.badSeq ?? 'unknown'}.`,
        affectedWork: chain.ok ? [] : ['Audit evidence integrity'],
        nextAction: chain.ok ? 'No action required.' : 'Open Audit and investigate the broken sequence entry.',
        permittedRemediation: remediation(principal, grants, 'audit.export', '#/audit', !chain.ok),
      });
    }
  }

  const questions: HealthCheckRecord[] = [signInCheck, findWorkCheck, renderCheck, receiveCheck];
  const checks: HealthCheckRecord[] = [...questions, ...extraChecks];

  const alerts = checks
    .filter((item) => item.status === 'failed' || item.status === 'degraded' || item.status === 'stale' || item.status === 'unknown')
    .map((item) => ({
      id: item.id,
      label: item.question ?? item.label,
      status: item.status,
      scope: item.scope,
      impact: item.impact,
      affectedWork: item.affectedWork,
      checkedAt: item.checkedAt,
      freshness: item.freshness,
      nextAction: item.nextAction,
      permittedRemediation: item.permittedRemediation,
    }));

  const rank: Record<HealthStatus, number> = { failed: 5, degraded: 4, stale: 3, unknown: 2, disabled: 1, healthy: 0 };
  const overallStatus = questions.reduce<HealthStatus>(
    (worst, item) => (rank[item.status] > rank[worst] ? item.status : worst),
    'healthy',
  );

  const knownSecrets = collectKnownSecrets(deps.secrets, deps.config, env);
  return redactDiagnostics({
    version: 1,
    checkedAt: nowIso,
    overallStatus,
    questions,
    checks,
    alerts,
    summary: {
      healthyCount: questions.filter((q) => q.status === 'healthy').length,
      attentionCount: alerts.length,
      disabledCount: checks.filter((c) => c.status === 'disabled').length,
      unknownOrStaleCount: checks.filter((c) => c.status === 'unknown' || c.status === 'stale').length,
    },
    secretsExposed: false,
  }, knownSecrets);
}

// --- Policy edit preview, atomic concurrency, lockout safety and rollback ---

export type PolicySettingKind = 'grant' | 'tool-overlay' | 'feature-flag' | 'first-experience';

export interface PolicyChangeRequest {
  kind: PolicySettingKind;
  operation?: 'create' | 'delete';
  grant?: Grant;
  toolId?: string;
  overlay?: Record<string, unknown>;
  flagId?: string;
  governance?: Record<string, unknown>;
  policy?: Record<string, unknown>;
  expectedVersion?: string;
  confirmWrite?: boolean;
}

export interface SampleImpactEntry {
  subject: string;
  role: string;
  groups: string[];
  action: string;
  resource: string;
  change: 'gained' | 'lost';
}

function hashCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 24);
}

function revisionFromGrants(grants: readonly Grant[]): string {
  const sorted = [...grants].sort((a, b) =>
    `${a.principal}|${a.action}|${a.resource}|${a.effect}`.localeCompare(`${b.principal}|${b.action}|${b.resource}|${b.effect}`),
  );
  return `grant:${hashCanonical(sorted)}`;
}

function revisionFromOverlay(toolId: string, overlay: ToolOverlay | null): string {
  return `overlay:${toolId}:${hashCanonical(overlay)}`;
}

function revisionFromFlag(flagId: string, flag: FlagGovernance | null): string {
  return `flag:${flagId}:${hashCanonical(flag)}`;
}

function revisionFromFirstExperience(firstExp: FirstExperiencePolicy | null): string {
  return `first-experience:${hashCanonical(firstExp)}`;
}

export async function computePolicyRevision(store: Store, kind: PolicySettingKind, targetId?: string): Promise<string> {
  if (kind === 'grant') return revisionFromGrants(await store.listGrants());
  if (kind === 'tool-overlay') {
    const id = String(targetId ?? '');
    return revisionFromOverlay(id, (await store.listOverlays()).get(id) ?? null);
  }
  if (kind === 'feature-flag') {
    const id = String(targetId ?? '');
    return revisionFromFlag(id, (await store.listFlagGovernance()).get(id) ?? null);
  }
  return revisionFromFirstExperience((await store.getFirstExperience()) ?? null);
}

interface SamplePrincipal {
  subject: string;
  ctx: PrincipalCtx;
}

function buildSafePrincipalSample(users: UserRecord[], actor: UserRecord): { sample: SamplePrincipal[]; truncated: boolean } {
  const activeUsers = users.filter((u) => !u.disabledAt);
  const MAX_SAMPLE = 25;
  const truncated = activeUsers.length > MAX_SAMPLE;
  const chosen = activeUsers.slice(0, MAX_SAMPLE);
  if (!chosen.some((u) => u.id === actor.id)) {
    chosen.unshift(actor);
  }
  const sample: SamplePrincipal[] = chosen.map((u, idx) => ({
    subject: u.id === actor.id ? `Current operator (${u.role})` : `Account #${idx + 1} (${u.role})`,
    ctx: { userId: u.id, groups: [...u.groups], role: u.role as Role },
  }));

  const representedRoles = new Set(sample.map((item) => item.ctx.role));
  for (const role of ['owner', 'admin', 'member', 'viewer'] as const) {
    if (!representedRoles.has(role)) {
      sample.push({
        subject: `Sample ${role} archetype`,
        ctx: { userId: `sample-${role}`, groups: [role], role },
      });
    }
  }
  return { sample, truncated };
}

function sameGrant(a: Grant, b: Grant): boolean {
  return a.principal === b.principal && a.action === b.action && a.resource === b.resource && a.effect === b.effect;
}

function validateGrantInput(raw: unknown): Grant | { error: string } {
  const b = raw as Partial<Grant> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'grant object is required' };
  if (typeof b.principal !== 'string' || !/^(\*|group:.+|user:.+)$/.test(b.principal)) {
    return { error: "principal must be '*', 'group:<name>', or 'user:<id>'" };
  }
  if (typeof b.action !== 'string' || !b.action.trim()) return { error: 'action is required' };
  if (typeof b.resource !== 'string' || !b.resource.trim()) return { error: "resource is required ('*' for all)" };
  if (b.effect !== 'allow' && b.effect !== 'deny') return { error: "effect must be 'allow' or 'deny'" };
  return { principal: b.principal, action: b.action.trim(), resource: b.resource.trim(), effect: b.effect };
}

function requiredActionForPolicy(req: PolicyChangeRequest): string {
  return req.kind === 'grant' ? 'grant.edit' : 'policy.edit';
}

interface PolicyErrorResult {
  error: { status: number; code: string; message: string; detail?: Record<string, unknown> };
}

interface PolicyRollbackDescriptor {
  setting: PolicySettingKind;
  reversible: boolean;
  noop: boolean;
  summary: string;
  doesNotUndo: string;
  restorePayload: Record<string, unknown> | null;
}

interface PolicyPreviewData {
  version: number;
  kind: PolicySettingKind;
  baseVersion: string;
  operation?: 'create' | 'delete';
  noop: boolean;
  target: unknown;
  sampleSize: number;
  truncated: boolean;
  gained: SampleImpactEntry[];
  lost: SampleImpactEntry[];
  unchangedCount: number;
  selfLockoutRisk: boolean;
  lastAdminRisk: boolean;
  blocked: boolean;
  riskReasons: string[];
  rollback: PolicyRollbackDescriptor;
}

async function readToolInputSpecs(deps: OperatorConfidenceDeps, toolId: string): Promise<Array<{ id: string; type?: string }> | null> {
  if (!/^[a-z0-9-]+$/i.test(toolId)) return null;
  try {
    const manifest = JSON.parse(await readFile(join(deps.config.instance.pack, 'tools', toolId, 'tool.json'), 'utf8')) as {
      inputs?: Array<{ id?: unknown; type?: unknown }>;
    };
    return Array.isArray(manifest.inputs)
      ? manifest.inputs
          .filter((i): i is { id: string; type?: string } => typeof i?.id === 'string')
          .map((i) => ({ id: i.id, ...(typeof i.type === 'string' ? { type: i.type } : {}) }))
      : [];
  } catch {
    return null;
  }
}

async function readDeclaredInputs(deps: OperatorConfidenceDeps, toolId: string): Promise<string[] | null> {
  if (deps.readToolDeclaredInputs) return deps.readToolDeclaredInputs(toolId);
  const specs = await readToolInputSpecs(deps, toolId);
  return specs ? specs.map((s) => s.id) : null;
}

export async function previewPolicyImpact(
  deps: OperatorConfidenceDeps,
  actor: UserRecord,
  input: PolicyChangeRequest,
): Promise<PolicyErrorResult | { preview: PolicyPreviewData }> {
  const grants = await deps.store.listGrants();
  const actorCtx: PrincipalCtx = { userId: actor.id, groups: actor.groups, role: actor.role as Role };
  const neededAction = requiredActionForPolicy(input);
  if (!evaluate(actorCtx, neededAction, ['*'], grants)) {
    return { error: { status: 403, code: 'FORBIDDEN', message: `${neededAction} required` } };
  }

  const users = await deps.store.listUsers();
  const { sample, truncated } = buildSafePrincipalSample(users, actor);

  if (input.kind === 'grant') {
    const op = input.operation === 'delete' ? 'delete' : 'create';
    const parsedGrant = validateGrantInput(input.grant);
    if ('error' in parsedGrant) {
      return { error: { status: 400, code: 'INVALID_INPUT', message: parsedGrant.error } };
    }
    if (op === 'create') {
      const never = grantNeverMatches(parsedGrant);
      if (never) {
        return { error: { status: 400, code: 'GRANT_NEVER_MATCHES', message: never, detail: { accepted: acceptedResources(parsedGrant.action) } } };
      }
    }
    if (ownerOnlyAction(parsedGrant.action) && actor.role !== 'owner') {
      return { error: { status: 403, code: 'OWNER_ONLY_ACTION', message: `Grants for "${parsedGrant.action}" can only be edited by an owner.` } };
    }

    const baseVersion = revisionFromGrants(grants);
    const alreadyPresent = grants.some((g) => sameGrant(g, parsedGrant));
    const noop = (op === 'create' && alreadyPresent) || (op === 'delete' && !alreadyPresent);
    const nextGrants = op === 'create'
      ? (alreadyPresent ? [...grants] : [...grants, parsedGrant])
      : grants.filter((g) => !sameGrant(g, parsedGrant));

    const gained: SampleImpactEntry[] = [];
    const lost: SampleImpactEntry[] = [];
    let unchangedCount = 0;

    if (parsedGrant.action === 'tool.use') {
      // Match runtime tool visibility (overlays, wildcard visibility, partner programme scoping, and tool.use grants).
      const [overlays, report] = await Promise.all([
        deps.store.listOverlays(),
        deps.setupReport().catch(() => null),
      ]);
      const targetTools = parsedGrant.resource.startsWith('tool:')
        ? [parsedGrant.resource.slice(5)]
        : [...new Set([...(report?.pack.tools ?? []).map((t) => t.id), ...overlays.keys()])];
      if (targetTools.length > 0) {
        for (const entry of sample) {
          let entryChanged = false;
          for (const toolId of targetTools) {
            const ov = overlays.get(toolId);
            const before = toolVisibleWithGrants(ov, toolId, entry.ctx, grants);
            const after = toolVisibleWithGrants(ov, toolId, entry.ctx, nextGrants);
            if (!before && after) {
              entryChanged = true;
              gained.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: 'tool.use', resource: `tool:${toolId}`, change: 'gained' });
            } else if (before && !after) {
              entryChanged = true;
              lost.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: 'tool.use', resource: `tool:${toolId}`, change: 'lost' });
            }
          }
          if (!entryChanged) unchangedCount++;
        }
      } else {
        const resources = parsedGrant.resource === '*' ? ['*'] : [parsedGrant.resource, '*'];
        for (const entry of sample) {
          const before = evaluate(entry.ctx, parsedGrant.action, resources, grants);
          const after = evaluate(entry.ctx, parsedGrant.action, resources, nextGrants);
          if (!before && after) {
            gained.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: parsedGrant.action, resource: parsedGrant.resource, change: 'gained' });
          } else if (before && !after) {
            lost.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: parsedGrant.action, resource: parsedGrant.resource, change: 'lost' });
          } else {
            unchangedCount++;
          }
        }
      }
    } else {
      const resources = parsedGrant.resource === '*' ? ['*'] : [parsedGrant.resource, '*'];
      for (const entry of sample) {
        const before = evaluate(entry.ctx, parsedGrant.action, resources, grants);
        const after = evaluate(entry.ctx, parsedGrant.action, resources, nextGrants);
        if (!before && after) {
          gained.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: parsedGrant.action, resource: parsedGrant.resource, change: 'gained' });
        } else if (before && !after) {
          lost.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: parsedGrant.action, resource: parsedGrant.resource, change: 'lost' });
        } else {
          unchangedCount++;
        }
      }
    }

    const lockout = assessGrantLockout(actor, users, grants, nextGrants);
    const inverseOp = op === 'create' ? 'delete' : 'create';

    return {
      preview: {
        version: 1,
        kind: 'grant',
        baseVersion,
        operation: op,
        noop,
        target: parsedGrant,
        sampleSize: sample.length,
        truncated,
        gained,
        lost,
        unchangedCount,
        selfLockoutRisk: lockout.selfLockoutRisk,
        lastAdminRisk: lockout.lastAdminRisk,
        blocked: lockout.selfLockoutRisk || lockout.lastAdminRisk,
        riskReasons: lockout.riskReasons,
        rollback: noop
          ? {
              setting: 'grant',
              reversible: true,
              noop: true,
              summary: op === 'create'
                ? 'No change required: this grant already exists, so rollback is a no-op and preserves the existing grant.'
                : 'No change required: this grant was not present, so rollback is a no-op and does not recreate an absent grant.',
              doesNotUndo: 'No permissions changed.',
              restorePayload: null,
            }
          : {
              setting: 'grant',
              reversible: true,
              noop: false,
              summary: op === 'create'
                ? `Delete the added ${parsedGrant.effect} grant for ${parsedGrant.principal} on ${parsedGrant.action} (${parsedGrant.resource}).`
                : `Re-create the removed ${parsedGrant.effect} grant for ${parsedGrant.principal} on ${parsedGrant.action} (${parsedGrant.resource}).`,
              doesNotUndo: 'Does not recall files already downloaded, external deliveries or recorded audit entries.',
              restorePayload: {
                kind: 'grant',
                operation: inverseOp,
                grant: parsedGrant,
              },
            },
      },
    };
  }

  if (input.kind === 'tool-overlay') {
    const toolId = String(input.toolId ?? '').trim();
    if (!toolId || !/^[a-z0-9-]+$/i.test(toolId)) {
      return { error: { status: 400, code: 'INVALID_INPUT', message: 'Valid toolId is required.' } };
    }
    const existing = (await deps.store.listOverlays()).get(toolId) ?? null;
    const nextOverlay = normalizeOverlay(toolId, input.overlay ?? {}, existing?.version ?? 0);
    if (!nextOverlay) {
      return { error: { status: 400, code: 'INVALID_INPUT', message: 'Invalid tool overlay structure.' } };
    }
    // Reuse the exact overlay validation from PUT /api/v1/policy/overlays/:toolId.
    if (nextOverlay.bindings) {
      const declared = await readDeclaredInputs(deps, toolId);
      const unknown = declared ? Object.keys(nextOverlay.bindings).filter((id) => !declared.includes(id)) : [];
      if (unknown.length) {
        return { error: { status: 400, code: 'INVALID_INPUT', message: `the tool has no input "${unknown[0]}"` } };
      }
    }
    if (nextOverlay.enforce?.escalation && !(await deps.store.getChain(nextOverlay.enforce.escalation))) {
      return { error: { status: 400, code: 'CHAIN_NOT_FOUND', message: `No approval chain named ${nextOverlay.enforce.escalation}.` } };
    }

    const baseVersion = revisionFromOverlay(toolId, existing);
    const stripVersion = (ov: ToolOverlay | null) => {
      if (!ov) return null;
      const { version: _v, ...rest } = ov;
      return rest;
    };
    const noop = canonicalJson(stripVersion(existing)) === canonicalJson(stripVersion(nextOverlay));

    // Reuse the real runtime visibility evaluator (toolVisibleWithGrants).
    const gained: SampleImpactEntry[] = [];
    const lost: SampleImpactEntry[] = [];
    let unchangedCount = 0;
    for (const entry of sample) {
      const before = toolVisibleWithGrants(existing ?? undefined, toolId, entry.ctx, grants);
      const after = toolVisibleWithGrants(nextOverlay, toolId, entry.ctx, grants);
      if (!before && after) {
        gained.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: 'tool.use', resource: `tool:${toolId}`, change: 'gained' });
      } else if (before && !after) {
        lost.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: 'tool.use', resource: `tool:${toolId}`, change: 'lost' });
      } else {
        unchangedCount++;
      }
    }

    return {
      preview: {
        version: 1,
        kind: 'tool-overlay',
        baseVersion,
        noop,
        target: { toolId, overlay: nextOverlay },
        sampleSize: sample.length,
        truncated,
        gained,
        lost,
        unchangedCount,
        selfLockoutRisk: false,
        lastAdminRisk: false,
        blocked: false,
        riskReasons: [],
        rollback: noop
          ? {
              setting: 'tool-overlay',
              reversible: true,
              noop: true,
              summary: `No change required: tool "${toolId}" overlay already matches.`,
              doesNotUndo: 'No settings changed.',
              restorePayload: null,
            }
          : {
              setting: 'tool-overlay',
              reversible: true,
              noop: false,
              summary: existing
                ? `Restore previous overlay version ${existing.version} for tool "${toolId}".`
                : `Clear custom visibility and input restrictions on tool "${toolId}".`,
              doesNotUndo: 'Does not recall previously exported outputs or alter existing audit history.',
              restorePayload: {
                kind: 'tool-overlay',
                toolId,
                overlay: existing
                  ? {
                      ...(existing.name ? { name: existing.name } : {}),
                      ...(existing.visibility ? { visibility: existing.visibility } : {}),
                      ...(existing.inputAccess ? { inputAccess: existing.inputAccess } : {}),
                      ...(existing.enforce ? { enforce: existing.enforce } : {}),
                      ...(existing.defaults ? { defaults: existing.defaults } : {}),
                      ...(existing.bindings ? { bindings: existing.bindings } : {}),
                    }
                  : {},
              },
            },
      },
    };
  }

  if (input.kind === 'feature-flag') {
    const flagId = String(input.flagId ?? '').trim();
    const flagMap = await deps.store.listFlagGovernance();
    const before = flagMap.get(flagId) ?? null;
    const normalized = normalizeFlagGovernance(flagId, input.governance ?? {}, deps.now().toISOString());
    if (!normalized) {
      return { error: { status: 400, code: 'INVALID_INPUT', message: 'Unknown flag or invalid flag governance payload.' } };
    }
    const baseVersion = revisionFromFlag(flagId, before);

    // Build afterMap and use the real runtime resolveFeatureFlags evaluator.
    const afterMap = new Map(flagMap);
    if (hasFlagOpinion(normalized)) afterMap.set(flagId, normalized);
    else afterMap.delete(flagId);

    const stripTime = (rec: FlagGovernance | null) => {
      if (!rec || !hasFlagOpinion(rec)) return null;
      const { updatedAt: _u, ...rest } = rec;
      return rest;
    };
    const noop = canonicalJson(stripTime(before)) === canonicalJson(stripTime(normalized));

    const gained: SampleImpactEntry[] = [];
    const lost: SampleImpactEntry[] = [];
    let unchangedCount = 0;
    for (const entry of sample) {
      const resolvedBefore = resolveFeatureFlags(flagMap, entry.ctx.groups)[flagId];
      const resolvedAfter = resolveFeatureFlags(afterMap, entry.ctx.groups)[flagId];
      const b = Boolean(resolvedBefore?.default);
      const a = Boolean(resolvedAfter?.default);
      if (!b && a) gained.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: 'flag.enabled', resource: `flag:${flagId}`, change: 'gained' });
      else if (b && !a) lost.push({ subject: entry.subject, role: entry.ctx.role, groups: entry.ctx.groups, action: 'flag.enabled', resource: `flag:${flagId}`, change: 'lost' });
      else unchangedCount++;
    }
    return {
      preview: {
        version: 1,
        kind: 'feature-flag',
        baseVersion,
        noop,
        target: { flagId, governance: normalized },
        sampleSize: sample.length,
        truncated,
        gained,
        lost,
        unchangedCount,
        selfLockoutRisk: false,
        lastAdminRisk: false,
        blocked: false,
        riskReasons: [],
        rollback: noop
          ? {
              setting: 'feature-flag',
              reversible: true,
              noop: true,
              summary: `No change required: feature flag "${flagId}" governance already matches.`,
              doesNotUndo: 'No settings changed.',
              restorePayload: null,
            }
          : {
              setting: 'feature-flag',
              reversible: true,
              noop: false,
              summary: before
                ? `Restore previous governance for feature flag "${flagId}".`
                : `Reset feature flag "${flagId}" back to inherited default.`,
              doesNotUndo: 'Does not revert work created while the flag was active.',
              restorePayload: {
                kind: 'feature-flag',
                flagId,
                governance: before
                  ? { default: before.default ?? null, visibility: before.visibility ?? 'show', groups: before.groups ?? [] }
                  : { default: null, visibility: 'show', groups: [] },
              },
            },
      },
    };
  }

  if (input.kind === 'first-experience') {
    const before = (await deps.store.getFirstExperience()) ?? null;
    const parsed = normalizeFirstExperience(input.policy ?? {}, { updatedAt: deps.now().toISOString(), updatedBy: `user:${actor.id}` });
    if (!parsed.ok) {
      return { error: { status: 400, code: 'INVALID_INPUT', message: parsed.reason } };
    }
    const baseVersion = revisionFromFirstExperience(before);
    const stripMeta = (p: FirstExperiencePolicy | null) => {
      if (!p || !hasFirstExperienceOpinion(p)) return null;
      const { updatedAt: _a, updatedBy: _b, ...rest } = p;
      return rest;
    };
    const noop = canonicalJson(stripMeta(before)) === canonicalJson(stripMeta(parsed.policy));

    return {
      preview: {
        version: 1,
        kind: 'first-experience',
        baseVersion,
        noop,
        target: { policy: parsed.policy },
        sampleSize: sample.length,
        truncated,
        gained: [],
        lost: [],
        unchangedCount: sample.length,
        selfLockoutRisk: false,
        lastAdminRisk: false,
        blocked: false,
        riskReasons: [],
        rollback: noop
          ? {
              setting: 'first-experience',
              reversible: true,
              noop: true,
              summary: 'No change required: first-use experience already matches.',
              doesNotUndo: 'No settings changed.',
              restorePayload: null,
            }
          : {
              setting: 'first-experience',
              reversible: true,
              noop: false,
              summary: before
                ? 'Restore the previous first-use experience configuration.'
                : 'Reset first-use experience to built-in defaults.',
              doesNotUndo: 'Does not overwrite personal favourites already saved by individual users.',
              restorePayload: {
                kind: 'first-experience',
                policy: before ?? structuredClone(DEFAULT_FIRST_EXPERIENCE),
              },
            },
      },
    };
  }

  return { error: { status: 400, code: 'INVALID_INPUT', message: 'Unsupported policy kind.' } };
}

function stripEtagQuotes(value: string | undefined): string {
  if (!value) return '';
  return value.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1').trim();
}

export async function applyPolicyImpact(
  deps: OperatorConfidenceDeps,
  actor: UserRecord,
  input: PolicyChangeRequest,
  ifMatchHeader?: string,
) {
  if (input.confirmWrite !== true) {
    return { error: { status: 400, code: 'WRITE_INTENT_REQUIRED', message: 'Explicit confirmWrite: true is required to save a policy change.' } };
  }
  const expectedVersion = stripEtagQuotes(ifMatchHeader) || (typeof input.expectedVersion === 'string' ? input.expectedVersion.trim() : '');
  if (!expectedVersion) {
    return { error: { status: 428, code: 'PRECONDITION_REQUIRED', message: 'Provide If-Match header or expectedVersion from a current preview before saving.' } };
  }

  // Serialize snapshot read -> version check -> lockout check -> validation -> write atomically.
  return withPolicyLock(deps.store, async () => {
    const evaluated = await previewPolicyImpact(deps, actor, input);
    if ('error' in evaluated) return { error: evaluated.error };
    const { preview } = evaluated;

    if (preview.baseVersion !== expectedVersion) {
      return {
        error: {
          status: 409,
          code: 'POLICY_CONFLICT',
          message: 'Policy changed since your preview. Refresh the preview before saving.',
          detail: { expectedVersion, currentVersion: preview.baseVersion },
        },
      };
    }

    if (preview.selfLockoutRisk) {
      return {
        error: {
          status: 409,
          code: 'SELF_LOCKOUT_REFUSED',
          message: preview.riskReasons[0] ?? 'Refused: this policy change would lock you out of administration.',
          detail: { riskReasons: preview.riskReasons },
        },
      };
    }

    if (preview.lastAdminRisk) {
      return {
        error: {
          status: 409,
          code: 'LAST_ADMIN_REFUSED',
          message: preview.riskReasons[0] ?? 'Refused: this policy change would remove the last administrator.',
          detail: { riskReasons: preview.riskReasons },
        },
      };
    }

    if (preview.noop) {
      return {
        result: {
          ok: true,
          noop: true,
          appliedAt: deps.now().toISOString(),
          previousVersion: preview.baseVersion,
          version: preview.baseVersion,
          kind: preview.kind,
          gainedCount: 0,
          lostCount: 0,
          rollback: preview.rollback,
        },
      };
    }

    let newVersion: string;
    if (preview.kind === 'grant') {
      const grant = preview.target as Grant;
      if (preview.operation === 'create') await deps.store.putGrant(grant);
      else await deps.store.deleteGrant(grant);
      newVersion = await computePolicyRevision(deps.store, 'grant');
      await deps.audit(`user:${actor.id}`, 'policy.impact.apply', `grant:${grant.principal}`, {
        kind: 'grant', operation: preview.operation, grant, previousVersion: preview.baseVersion, newVersion,
      });
    } else if (preview.kind === 'tool-overlay') {
      const target = preview.target as { toolId: string; overlay: ToolOverlay };
      await deps.store.putOverlay(target.overlay);
      deps.invalidateToolPolicy?.(target.toolId);
      newVersion = await computePolicyRevision(deps.store, 'tool-overlay', target.toolId);
      await deps.audit(`user:${actor.id}`, 'policy.impact.apply', `tool:${target.toolId}`, {
        kind: 'tool-overlay', toolId: target.toolId, previousVersion: preview.baseVersion, newVersion,
      });
    } else if (preview.kind === 'feature-flag') {
      const target = preview.target as { flagId: string; governance: FlagGovernance };
      await deps.store.putFlagGovernance(target.governance);
      newVersion = await computePolicyRevision(deps.store, 'feature-flag', target.flagId);
      await deps.audit(`user:${actor.id}`, 'policy.impact.apply', `flag:${target.flagId}`, {
        kind: 'feature-flag', flagId: target.flagId, previousVersion: preview.baseVersion, newVersion,
      });
    } else {
      const target = preview.target as { policy: FirstExperiencePolicy };
      if (hasFirstExperienceOpinion(target.policy)) await deps.store.putFirstExperience(target.policy);
      else await deps.store.deleteFirstExperience();
      newVersion = await computePolicyRevision(deps.store, 'first-experience');
      await deps.audit(`user:${actor.id}`, 'policy.impact.apply', 'policy:first-experience', {
        kind: 'first-experience', previousVersion: preview.baseVersion, newVersion,
      });
    }

    return {
      result: {
        ok: true,
        noop: false,
        appliedAt: deps.now().toISOString(),
        previousVersion: preview.baseVersion,
        version: newVersion,
        kind: preview.kind,
        gainedCount: preview.gained.length,
        lostCount: preview.lost.length,
        rollback: preview.rollback,
      },
    };
  });
}

// --- Recovery view, storage portability and isolated restore rehearsal ---

export async function evaluateRecovery(
  deps: OperatorConfidenceDeps,
  user: UserRecord,
  opts: { includeAuditRead?: boolean } = {},
) {
  const now = deps.now();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const env = deps.env ?? process.env;
  const includeAuditRead = opts.includeAuditRead !== false;
  const [backupObs, restoreObs, report, storeOk, pending] = await Promise.all([
    readBackupObservation(deps),
    readRestoreObservation(deps, includeAuditRead),
    deps.setupReport().catch(() => null),
    deps.store.ping().catch(() => false),
    deps.store.pendingMigrations().catch(() => null),
  ]);

  const backupMs = parseIsoMs(backupObs.lastBackupAt);
  const backupAgeHours = backupMs !== null ? Math.max(0, Math.round(((nowMs - backupMs) / 3_600_000) * 10) / 10) : null;
  const backupStaleHours = backupObs.staleAfterHours ?? DEFAULT_BACKUP_STALE_HOURS;
  const backupStatus: 'fresh' | 'stale' | 'missing' | 'unknown' = !backupObs.present
    ? 'missing'
    : (backupAgeHours === null ? 'unknown' : (backupAgeHours > backupStaleHours ? 'stale' : 'fresh'));

  const restoreMs = parseIsoMs(restoreObs.lastVerifiedRestoreAt);
  const restoreAgeDays = restoreMs !== null ? Math.max(0, Math.round(((nowMs - restoreMs) / 86_400_000) * 10) / 10) : null;
  const restoreStaleDays = restoreObs.staleAfterDays ?? DEFAULT_RESTORE_STALE_DAYS;
  const restoreStatus: 'verified' | 'stale' | 'unverified' | 'failed' = restoreObs.failed
    ? 'failed'
    : (!restoreObs.verified || restoreAgeDays === null
        ? 'unverified'
        : (restoreAgeDays > restoreStaleDays ? 'stale' : 'verified'));

  const storeKind = deps.options?.storageBackend?.storeKind ?? deps.store.storageKind;
  const blobDriver = deps.options?.storageBackend?.blobDriver ?? deps.blobs.driver ?? 'memory';
  const durable = storeKind === 'postgres';
  const limits: string[] = [];
  let portable = true;
  let supportedForRecovery = true;

  if (storeKind === 'memory' || blobDriver === 'memory') {
    portable = false;
    supportedForRecovery = false;
    limits.push('In-memory storage is cleared on restart and cannot be backed up or restored across restarts.');
  }
  if (blobDriver === 'pg') {
    limits.push('Postgres blob storage buffers blobs in memory and caps single blob size; coordinate pg_dump with maintenance windows.');
  }
  if (blobDriver === 's3') {
    limits.push('S3 blobs live outside Postgres; database and bucket snapshots must be coordinated together, and multipart objects without declared SHA-256 report ETags instead of content digests.');
  }
  if (!['memory', 'postgres'].includes(storeKind) || !['memory', 'pg', 's3'].includes(blobDriver)) {
    portable = false;
    supportedForRecovery = false;
    limits.push(`Storage backend (${storeKind} / ${blobDriver}) is not a supported recovery target; automated snapshot portability is limited.`);
  }
  if (deps.options?.storageBackend?.supportedForRecovery === false) {
    supportedForRecovery = false;
  }
  if (deps.options?.storageBackend?.portable === false) {
    portable = false;
  }
  if (deps.options?.storageBackend?.extraLimits?.length) {
    limits.push(...deps.options.storageBackend.extraLimits);
  }

  const missingDependencies: Array<{
    id: string;
    label: string;
    severity: 'required' | 'optional';
    impact: string;
    nextAction: string;
    hostAdminRequired: boolean;
  }> = [];

  if (!durable) {
    missingDependencies.push({
      id: 'database-durable',
      label: 'Durable PostgreSQL database',
      severity: productionMode(deps.config, deps.env) ? 'required' : 'optional',
      impact: 'Data is held in process memory only.',
      nextAction: 'Configure DATABASE_URL with a host administrator.',
      hostAdminRequired: true,
    });
  }
  if (!storeOk) {
    missingDependencies.push({
      id: 'database-connectivity',
      label: 'Database reachability',
      severity: 'required',
      impact: 'Store ping failed.',
      nextAction: 'Verify PostgreSQL service health and credentials.',
      hostAdminRequired: true,
    });
  }
  if (pending === null || pending.length > 0) {
    missingDependencies.push({
      id: 'database-migrations',
      label: 'Database schema migrations',
      severity: 'required',
      impact: pending === null ? 'Migration status could not be checked.' : `${pending.length} migration(s) pending.`,
      nextAction: 'Run pnpm run migrate before recovery cutover.',
      hostAdminRequired: true,
    });
  }
  if (!report || !report.pack.compatible) {
    missingDependencies.push({
      id: 'brand-pack',
      label: 'Compatible brand pack',
      severity: 'required',
      impact: 'Mounted pack is missing or incompatible with the current engine.',
      nextAction: 'Mount a verified pack and run inspect:pack.',
      hostAdminRequired: true,
    });
  }
  if (Buffer.byteLength(deps.secrets.session) < 32 || Buffer.byteLength(deps.secrets.link) < 32) {
    missingDependencies.push({
      id: 'signing-secrets',
      label: 'Stable 32-byte session and link secrets',
      severity: productionMode(deps.config, deps.env) ? 'required' : 'optional',
      impact: 'Short or unstable secrets invalidate sessions and share links on restore.',
      nextAction: 'Back up LW_SESSION_SECRET and LW_LINK_SECRET in your secret manager.',
      hostAdminRequired: true,
    });
  }
  if (deps.config.render.worker.url && !deps.secrets.renderWorker) {
    missingDependencies.push({
      id: 'render-worker-secret',
      label: 'Render worker secret (LW_RENDER_WORKER_SECRET)',
      severity: 'required',
      impact: 'Configured Chromium render worker cannot authenticate.',
      nextAction: 'Configure LW_RENDER_WORKER_SECRET in the server environment.',
      hostAdminRequired: true,
    });
  }
  if (backupStatus === 'missing') {
    missingDependencies.push({
      id: 'backup-record',
      label: 'Recorded backup schedule',
      severity: 'required',
      impact: 'No recent backup timestamp is recorded for this instance.',
      nextAction: 'Configure automated PostgreSQL backups and record status via LW_BACKUP_STATUS_FILE.',
      hostAdminRequired: true,
    });
  }

  const grants = await deps.store.listGrants();
  const canRehearse = evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'instance.config', ['*'], grants);

  const backupNote = backupStatus === 'missing'
    ? 'No backup record is available. Treat this instance as unbacked until verified.'
    : 'A recorded backup alone does not establish recoverability until a restore is verified.';

  const restoreMessage = restoreStatus === 'verified'
    ? (restoreObs.note || `Last verified restore completed ${restoreAgeDays} day(s) ago (${restoreObs.target ?? 'isolated instance'}).`)
    : restoreStatus === 'stale'
      ? `Last verified restore is ${restoreAgeDays} day(s) old. Rehearse a restore to confirm current recoverability.`
      : restoreStatus === 'failed'
        ? 'The latest restore rehearsal failed. Investigate missing dependencies before relying on backups.'
        : backupObs.present
          ? 'Backup exists, but no verified restore has been recorded. A backup does not prove recoverability.'
          : 'No verified restore has been recorded.';

  const knownSecrets = collectKnownSecrets(deps.secrets, deps.config, env);
  return redactDiagnostics({
    version: 1,
    checkedAt: nowIso,
    backup: {
      present: backupObs.present,
      status: backupStatus,
      lastBackupAt: backupObs.lastBackupAt,
      ageHours: backupAgeHours,
      source: backupObs.source ?? 'unknown',
      note: backupNote,
    },
    restore: {
      verified: restoreObs.verified && restoreStatus === 'verified',
      status: restoreStatus,
      lastVerifiedRestoreAt: restoreObs.lastVerifiedRestoreAt,
      ageDays: restoreAgeDays,
      target: restoreObs.target ?? null,
      rendersVerified: restoreObs.rendersVerified === true,
      backupProvesRecoverability: false,
      message: restoreMessage,
      canRehearse,
    },
    missingDependencies,
    storage: {
      storeKind,
      blobDriver,
      durable,
      portable,
      supportedForRecovery,
      limits,
      exportPortability: {
        configExportable: true,
        auditExportable: storeOk,
        blobsExportable: supportedForRecovery && (blobDriver === 'pg' || blobDriver === 's3'),
        notes: [
          'Configuration export omits secret values; secret managers must be restored separately.',
          ...(supportedForRecovery ? [] : ['Current storage backend has recovery portability limits; see limits above.']),
        ],
      },
    },
    secretsExposed: false,
  }, knownSecrets);
}

/**
 * Rehearse restoring a disposable snapshot inside a fresh isolated in-memory
 * store + blob store, feed the restored fixture payload back into the renderer,
 * and verify the restored fixture opens and renders cleanly.
 */
export async function rehearseDisposableRestore(deps: OperatorConfidenceDeps, user: UserRecord) {
  const report = await deps.setupReport();
  const validTool = report.pack.tools.find((t) => t.valid && t.serverFormats.includes('svg'))
    ?? report.pack.tools.find((t) => t.valid);
  if (!validTool) {
    return { error: { status: 422, code: 'NO_COMPATIBLE_TOOL', message: 'No compatible tool is available in the mounted pack to rehearse rendering.' } };
  }

  // Pick a deterministic verifiable input from the tool's declared inputs (color or text/string).
  // Only report restoredInputsVerified: true when the rendered SVG bytes actually verify that canary.
  const inputSpecs = await readToolInputSpecs(deps, validTool.id);
  const rehearsalInputs: Record<string, unknown> = {};
  let expectedRenderToken: string | null = null;
  const colorInput = inputSpecs?.find((spec) => spec.type === 'color');
  const textInput = inputSpecs?.find((spec) => spec.type === 'text' || spec.type === 'string' || spec.type === 'textarea');
  if (colorInput) {
    rehearsalInputs[colorInput.id] = '#1a4d3e';
    expectedRenderToken = '#1a4d3e';
  } else if (textInput) {
    rehearsalInputs[textInput.id] = 'lw-rehearsal-canary';
    expectedRenderToken = 'lw-rehearsal-canary';
  }

  // Write disposable snapshot into fresh isolated blobs + store (never mutates live data).
  const isolatedStore = createMemoryStore();
  const isolatedBlobs = createMemoryBlobStore();
  const fixtureId = `rehearsal_${Date.now()}`;
  const snapshot = {
    version: 1,
    fixtureId,
    toolId: validTool.id,
    instanceName: deps.config.instance.name,
    capturedAt: deps.now().toISOString(),
    inputs: rehearsalInputs,
  };
  const snapshotBytes = Buffer.from(JSON.stringify(snapshot), 'utf8');
  await isolatedBlobs.put(`rehearsal/${fixtureId}.json`, snapshotBytes, 'application/json');

  // Read the snapshot back out of isolated storage and restore into the isolated store.
  const loaded = await isolatedBlobs.get(`rehearsal/${fixtureId}.json`);
  if (!loaded) {
    return { error: { status: 500, code: 'REHEARSAL_READ_FAILED', message: 'Disposable snapshot could not be read back from isolated storage.' } };
  }
  const chunks: Buffer[] = [];
  const reader = loaded.body.getReader();
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    chunks.push(Buffer.from(step.value));
  }
  const restored = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof snapshot;
  const fixtureOpened = restored.fixtureId === fixtureId && restored.toolId === validTool.id;

  const isolatedPing = await isolatedStore.ping();
  await isolatedStore.putGrant({ principal: 'group:rehearsal', action: 'tool.use', resource: `tool:${restored.toolId}`, effect: 'allow' });
  const restoredGrants = await isolatedStore.listGrants();
  const grantRestored = restoredGrants.some((g) => g.principal === 'group:rehearsal' && g.resource === `tool:${restored.toolId}`);

  // Render using the actually restored snapshot toolId + inputs.
  const format: 'svg' | 'png' = validTool.serverFormats.includes('svg') ? 'svg' : 'png';
  const rendered = deps.options?.renderDisposableSample
    ? await deps.options.renderDisposableSample(restored.toolId, format, restored.inputs)
    : await deps.renderToolForCheck(user, restored.toolId, format, restored.inputs);

  const renderedText = format === 'svg' ? Buffer.from(rendered.bytes).toString('utf8') : '';
  const hasPngSignature = rendered.bytes.byteLength > 8
    && rendered.bytes[0] === 0x89 && rendered.bytes[1] === 0x50
    && rendered.bytes[2] === 0x4e && rendered.bytes[3] === 0x47;
  const restoredInputsVerified = format === 'svg'
    && expectedRenderToken !== null
    && renderedText.toLowerCase().includes(expectedRenderToken.toLowerCase());
  const outputValid = format === 'svg' ? renderedText.includes('<svg') : hasPngSignature;
  const rendersVerified = rendered.bytes.byteLength > 0 && outputValid && (expectedRenderToken === null || format !== 'svg' || restoredInputsVerified);

  const ok = fixtureOpened && isolatedPing && grantRestored && rendersVerified;
  const checkedAt = deps.now().toISOString();

  await deps.audit(`user:${user.id}`, 'recovery.rehearsal', 'recovery:rehearsal', {
    ok,
    toolId: restored.toolId,
    format,
    bytes: rendered.bytes.byteLength,
    isolated: true,
    disposableFixture: true,
    externalPublication: false,
    fixtureOpened,
    rendersVerified,
    restoredInputsVerified,
  });

  const note = restoredInputsVerified
    ? 'Restored disposable snapshot in an isolated instance, verified the restored input rendered into the SVG output, and recorded an audit event without modifying live workspace data. Full database backups still require host-level restore testing.'
    : 'Restored disposable snapshot in an isolated instance and verified valid rendered output, but restored input values could not be independently verified inside binary or parameterless output. Full database backups still require host-level restore testing.';

  return {
    rehearsal: {
      ok,
      checkedAt,
      isolated: true,
      disposableFixture: true,
      externalPublication: false,
      liveDataUntouched: true,
      auditRecorded: true,
      toolId: restored.toolId,
      format,
      bytes: rendered.bytes.byteLength,
      contentType: rendered.contentType,
      fixtureOpened,
      rendersVerified,
      restoredInputsVerified,
      note,
    },
  };
}

/**
 * Build a redacted diagnostic bundle safe for support-only inspection without
 * privilege escalation, secret/token leakage, or unbounded audit scans.
 */
export async function buildDiagnosticBundle(deps: OperatorConfidenceDeps, user: UserRecord) {
  const grants = await deps.store.listGrants();
  const principal: PrincipalCtx = { userId: user.id, groups: user.groups, role: user.role as Role };
  const isOperator = evaluate(principal, 'instance.config', ['*'], grants)
    || evaluate(principal, 'telemetry.view', ['*'], grants)
    || evaluate(principal, 'fleet.view', ['*'], grants);
  const isSupport = evaluate(principal, 'message.send', ['*'], grants);

  if (!isOperator && !isSupport) {
    return { error: { status: 403, code: 'FORBIDDEN', message: 'Diagnostic preview requires operator or support permission.' } };
  }

  const env = deps.env ?? process.env;
  const audience = isOperator ? 'operator-redacted' : 'support-redacted';
  const [health, recovery, report] = await Promise.all([
    // Never run audit reads for support-only callers.
    evaluateHealthChecks(deps, user, { includeAuditCheck: isOperator }),
    evaluateRecovery(deps, user, { includeAuditRead: isOperator }),
    deps.setupReport().catch(() => null),
  ]);

  const knownSecrets = collectKnownSecrets(deps.secrets, deps.config, env);
  const scrub = (s: string) => redactDiagnostics(s, knownSecrets);

  const rawBundle = {
    version: 1,
    generatedAt: deps.now().toISOString(),
    audience,
    redacted: true,
    redactionPolicy: 'Secrets, previous signing keys, 2-segment and 3-segment signed tokens, bearer/proxy/webhook credentials, database URLs with credentials, private keys and email addresses are stripped.',
    instance: {
      name: deps.config.instance.name,
      mode: productionMode(deps.config, deps.env) ? 'production' : 'evaluation',
      workVersion: deps.workVersion,
      engineVersion: deps.engineVersion,
      storeKind: recovery.storage.storeKind,
      blobDriver: recovery.storage.blobDriver,
      accessMode: deps.config.policy.defaultAccessMode,
      packCompatible: report?.pack.compatible ?? null,
      toolCount: report?.pack.tools.length ?? null,
    },
    healthSummary: {
      overallStatus: health.overallStatus,
      checkedAt: health.checkedAt,
      questions: health.questions.map((q) => ({
        id: q.id,
        question: q.question,
        status: q.status,
        freshness: q.freshness,
        checkedAt: q.checkedAt,
        scope: scrub(q.scope),
        impact: scrub(q.impact),
        affectedWork: q.affectedWork.map(scrub),
      })),
      alerts: health.alerts.map((a) => ({
        id: a.id,
        status: a.status,
        scope: scrub(a.scope),
        impact: scrub(a.impact),
      })),
    },
    recoverySummary: {
      backupStatus: recovery.backup.status,
      backupAgeHours: recovery.backup.ageHours,
      restoreStatus: recovery.restore.status,
      lastVerifiedRestoreAt: recovery.restore.lastVerifiedRestoreAt,
      backupProvesRecoverability: false,
      supportedForRecovery: recovery.storage.supportedForRecovery,
      portable: recovery.storage.portable,
      missingDependencyIds: recovery.missingDependencies.map((d) => d.id),
      storageLimits: recovery.storage.limits.map(scrub),
    },
    secretsPresent: {
      sessionSecretPresent: Buffer.byteLength(deps.secrets.session) >= 32,
      linkSecretPresent: Buffer.byteLength(deps.secrets.link) >= 32,
      workerSecretPresent: Boolean(deps.secrets.renderWorker),
      idpSecretPresent: Boolean(deps.secrets.idpClientSecret),
    },
    secretsExposed: false,
  };

  return { bundle: redactDiagnostics(rawBundle, knownSecrets) };
}

/** Register Plan 90 endpoints cleanly onto the app router. */
export function registerOperatorConfidenceRoutes(
  router: ReturnType<typeof createRouter>,
  deps: OperatorConfidenceDeps,
): void {
  const requireAny = async (req: IncomingMessage, res: ServerResponse, actions: string[]): Promise<UserRecord | null> => {
    const user = await deps.currentUser(req);
    if (!user) {
      sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
      return null;
    }
    const grants = await deps.store.listGrants();
    const principal: PrincipalCtx = { userId: user.id, groups: user.groups, role: user.role as Role };
    if (!actions.some((action) => evaluate(principal, action, ['*'], grants))) {
      sendError(res, 403, 'FORBIDDEN', `${actions[0]} required`);
      return null;
    }
    return user;
  };

  // 1. Readiness & guarded setup
  router.add('GET', '/api/v1/system/readiness', async (req, res) => {
    const user = await deps.currentUser(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const readiness = await evaluateReadiness(deps, user);
    sendJson(res, 200, readiness, { 'cache-control': 'no-store' });
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/system/readiness/test-output', async (req, res) => {
    const user = await deps.requireAction(req, res, 'instance.config');
    if (!user) return;
    const body = await readJson(req, JSON_BODY_CONTROL_BYTES) as {
      confirmWrite?: unknown;
      intent?: unknown;
      toolId?: unknown;
      format?: unknown;
    } | null;
    if (!body || body.confirmWrite !== true || body.intent !== 'synthetic-test-output') {
      return sendError(res, 400, 'WRITE_INTENT_REQUIRED', 'Explicit write intent (confirmWrite: true and intent: "synthetic-test-output") is required to run a test output.');
    }
    const report = await deps.setupReport();
    const requestedTool = typeof body.toolId === 'string' && body.toolId.trim() ? body.toolId.trim() : null;
    const picked = requestedTool
      ? report.pack.tools.find((t) => t.id === requestedTool && t.valid)
      : (report.pack.tools.find((t) => t.valid && t.serverFormats.includes('svg')) ?? report.pack.tools.find((t) => t.valid));
    if (!picked) {
      return sendError(res, 422, 'NO_COMPATIBLE_TOOL', 'Choose a compatible tool from the mounted pack.');
    }
    const requestedFormat = body.format === 'png' ? 'png' : 'svg';
    const format: 'svg' | 'png' = picked.serverFormats.includes(requestedFormat)
      ? requestedFormat
      : (picked.serverFormats.includes('svg') ? 'svg' : 'png');
    try {
      const rendered = deps.options?.renderDisposableSample
        ? await deps.options.renderDisposableSample(picked.id, format)
        : await deps.renderToolForCheck(user, picked.id, format);
      const checkedAt = deps.now().toISOString();
      await deps.audit(`user:${user.id}`, 'setup.readiness.test_output', 'setup:readiness', {
        ok: true,
        toolId: picked.id,
        format,
        bytes: rendered.bytes.byteLength,
        disposableFixture: true,
        externalPublication: false,
      });
      sendJson(res, 200, {
        ok: true,
        checkedAt,
        toolId: picked.id,
        format,
        bytes: rendered.bytes.byteLength,
        contentType: rendered.contentType,
        disposableFixture: true,
        externalPublication: false,
        message: `Disposable ${format.toUpperCase()} output verified for "${picked.id}" (${rendered.bytes.byteLength} bytes). Nothing was published externally.`,
      }, { 'cache-control': 'no-store' });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Test render failed.';
      sendError(res, 422, 'TEST_OUTPUT_FAILED', message);
    }
  });

  // 2. Useful health checks
  router.add('GET', '/api/v1/system/health-checks', async (req, res) => {
    const user = await requireAny(req, res, ['telemetry.view', 'fleet.view', 'instance.config']);
    if (!user) return;
    const checks = await evaluateHealthChecks(deps, user);
    sendJson(res, 200, checks, { 'cache-control': 'no-store' });
  }, { delivery: 'person-private' });

  // 3. Policy edit impact preview & safe apply
  router.add('GET', '/api/v1/system/policy-impact/state', async (req, res, ctx) => {
    const kind = (ctx.url.searchParams.get('kind') ?? 'grant') as PolicySettingKind;
    const targetId = ctx.url.searchParams.get('id') ?? undefined;
    if (!['grant', 'tool-overlay', 'feature-flag', 'first-experience'].includes(kind)) {
      return sendError(res, 400, 'INVALID_INPUT', 'kind must be grant, tool-overlay, feature-flag or first-experience');
    }
    const action = kind === 'grant' ? 'grant.edit' : 'policy.edit';
    const user = await deps.requireAction(req, res, action);
    if (!user) return;
    const version = await computePolicyRevision(deps.store, kind, targetId);
    sendJson(res, 200, { version, kind, ...(targetId ? { id: targetId } : {}) }, {
      'cache-control': 'no-store',
      etag: `"${version}"`,
    });
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/system/policy-impact/preview', async (req, res) => {
    const user = await deps.currentUser(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const body = await readJson(req, JSON_BODY_MEDIUM_BYTES) as PolicyChangeRequest | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, 'INVALID_INPUT', 'Policy change payload required.');
    }
    const outcome = await previewPolicyImpact(deps, user, body);
    if ('error' in outcome) {
      return sendError(res, outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.detail);
    }
    sendJson(res, 200, outcome.preview, { 'cache-control': 'no-store', etag: `"${outcome.preview.baseVersion}"` });
  });

  router.add('POST', '/api/v1/system/policy-impact/apply', async (req, res) => {
    const user = await deps.currentUser(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const body = await readJson(req, JSON_BODY_MEDIUM_BYTES) as PolicyChangeRequest | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, 'INVALID_INPUT', 'Policy change payload required.');
    }
    const ifMatch = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : undefined;
    const outcome = await applyPolicyImpact(deps, user, body, ifMatch);
    if ('error' in outcome && outcome.error) {
      return sendError(res, outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.detail);
    }
    sendJson(res, 200, outcome.result, { 'cache-control': 'no-store', etag: `"${outcome.result.version}"` });
  });

  // 4. Recovery status, isolated restore rehearsal & redacted diagnostic bundle
  router.add('GET', '/api/v1/system/recovery', async (req, res) => {
    const user = await requireAny(req, res, ['instance.config', 'telemetry.view', 'fleet.view']);
    if (!user) return;
    const recovery = await evaluateRecovery(deps, user);
    sendJson(res, 200, recovery, { 'cache-control': 'no-store' });
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/system/recovery/rehearse', async (req, res) => {
    const user = await deps.requireAction(req, res, 'instance.config');
    if (!user) return;
    const body = await readJson(req, JSON_BODY_CONTROL_BYTES) as { confirmWrite?: unknown; intent?: unknown } | null;
    if (!body || body.confirmWrite !== true || body.intent !== 'restore-rehearsal') {
      return sendError(res, 400, 'WRITE_INTENT_REQUIRED', 'Explicit write intent (confirmWrite: true and intent: "restore-rehearsal") is required to rehearse a restore.');
    }
    const outcome = await rehearseDisposableRestore(deps, user);
    if ('error' in outcome && outcome.error) {
      return sendError(res, outcome.error.status, outcome.error.code, outcome.error.message);
    }
    sendJson(res, 200, outcome.rehearsal, { 'cache-control': 'no-store' });
  });

  router.add('GET', '/api/v1/system/recovery/diagnostics', async (req, res) => {
    const user = await deps.currentUser(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const outcome = await buildDiagnosticBundle(deps, user);
    if ('error' in outcome && outcome.error) {
      return sendError(res, outcome.error.status, outcome.error.code, outcome.error.message);
    }
    sendJson(res, 200, outcome.bundle, { 'cache-control': 'no-store' });
  }, { delivery: 'person-private' });
}

/** Helper to read pack tool manifest safely if needed by diagnostic helpers. */
export async function readPackToolName(packRoot: string, toolId: string): Promise<string | null> {
  if (!/^[a-z0-9-]+$/i.test(toolId)) return null;
  try {
    const doc = JSON.parse(await readFile(join(packRoot, 'tools', toolId, 'tool.json'), 'utf8')) as { name?: unknown };
    return typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : null;
  } catch {
    return null;
  }
}
