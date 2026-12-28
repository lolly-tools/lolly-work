/** Small helpers and constants the route files (api/routes) share. */
import { type TagPrefix, tag as deliveryTag } from '@lolly-tools/core/delivery-v1';
import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { isPolicyOnlyApproval } from '../approvals/conversation.ts';
import {
  type Approval, type SubjectType, approvalRevision, currentStep, currentSubjectRevision,
  effectiveValidRevisionForStep, nextOwnerOf,
} from '../approvals/engine.ts';
import { exportReviewSubjectWire, exportReviewWire } from '../approvals/export-review.ts';
import { PolicyRefusal } from '../automation/effective-contract.ts';
import { deliveryFileUrl } from '../delivery/review.ts';
import type { LinkKind } from '../links/sign.ts';
import { sendError } from './router.ts';

export const STATE_COOKIE = 'lw_state';

/** The signed half of the password forms' double-submit token (`lw/form`). */
export const FORM_COOKIE = 'lw_form';

export const LINK_KINDS: LinkKind[] = ['share', 'embed', 'download', 'guest-edit'];

/** The query params an open link keeps for itself: its signature, its password
 *  and a guest's name, plus the packed forms, which would carry state past the
 *  readable params a recipient sets. */
export const OPEN_LINK_OWN_PARAMS = new Set(['s', 'pw', 'name', 'z', 'zx']);

/** The RFC 9745 `Deprecation` date (2026-10-17) sent when a credential arrives
 *  in a query string: `?token=` on a job result and `?pw=` on a link (plan 80
 *  E0b). A URL reaches access logs, proxies and CDN logs. Both still work for
 *  one more release. */
export const QUERY_CREDENTIAL_DEPRECATION = '@1792195200';

/** The header a job result token rides in instead of `?token=`. */
export const JOB_TOKEN_HEADER = 'x-lw-job-token';

export const SUBJECT_TYPES: SubjectType[] = ['asset', 'tool-change', 'config', 'guest-link', 'source-review', 'export-review'];

/** What a partner programme member may ask about (plans/357 W1): an export with
 *  its file (`export-review`) or without (`asset`, the app's request when the
 *  instance takes no file), and the source of a file in their feed. The others
 *  are about the workspace's own settings, tools and guest links, which no
 *  partner action reaches. */
export const PARTNER_SUBJECT_TYPES: ReadonlySet<SubjectType> = new Set(['asset', 'source-review', 'export-review']);

/** The vendored engine version, read off engine-pin.json (the manifest the
 *  re-pin cadence maintains). Read once and cached; null when the file is not
 *  beside the process (a bundle that did not copy it) rather than failing a
 *  health-adjacent route. Serves the instance manifest and the fleet drift
 *  line (plans/34 waves 1a + 1d). */
export let cachedPinnedEngine: string | null | undefined;

/** Delivery tags for values that pass the delivery-v1 grammar; any other value is left out rather than failing the response. */
export function safeTags(pairs: Array<[TagPrefix, string]>): string[] {
  return pairs.flatMap(([prefix, value]) => { try { return [deliveryTag(prefix, value)]; } catch { return []; } });
}

/** This server's Lolly Work version: the function bundle states it in its banner
 *  (scripts/build-vercel-fn.mjs); the server reads package.json beside the source.
 *  'unknown' when neither answers, which shows no release as newer. */
export function packageVersion(): string {
  const bundled = (globalThis as { __LW_WORK_VERSION?: unknown }).__LW_WORK_VERSION;
  if (typeof bundled === 'string' && bundled) return bundled;
  try {
    return String((JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8')) as { version?: unknown }).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

export function pinnedEngineVersion(): string | null {
  if (cachedPinnedEngine !== undefined) return cachedPinnedEngine;
  try {
    const fnRoot = (globalThis as { __LW_FN_ROOT?: string }).__LW_FN_ROOT;
    const path = fnRoot
      ? fileURLToPath(new URL('engine-pin.json', fnRoot))
      : fileURLToPath(new URL('../../../engine-pin.json', import.meta.url));
    const pin = JSON.parse(readFileSync(path, 'utf8')) as { engine?: { version?: string } };
    cachedPinnedEngine = pin.engine?.version ?? null;
  } catch {
    cachedPinnedEngine = null;
  }
  return cachedPinnedEngine;
}

/** The Preview row for a template's colourway and mode (plans/82 M2). */
export const COLOURWAY_ROW = 'Colourway and mode';

/** A value taken from the design system: a token reference such as `{color.semantic.primary}`. */
export const isTokenRef = (value: unknown): boolean => typeof value === 'string' && /^\{[^{}]+\}$/.test(value);

export type ProviderReach = 'all' | { folders: string[] } | null;

/** A live collaboration room holds the session's lease (`Store.collabLeaseActive`,
 *  or `putSession` throwing `collab-active`), so REST may not write it yet. */
export function sendCollabActive(res: ServerResponse): void {
  sendError(res, 409, 'COLLAB_ACTIVE', 'This session has a live collaboration room. Close it before saving through this API.');
}

/** Let a browser on any origin read this response. Used by the two routes a
 *  client fetches cross-origin when someone adds a hosted design system by URL
 *  (OSS plans/186 section 3.6) - the unauthenticated manifest, and the pack
 *  download on an open instance. A wildcard is the right shape for both: they
 *  carry nothing per-user, no cookie is sent with them, and a wildcard plus
 *  credentials is refused by browsers, so there is no credentialed variant to
 *  vary on. `expose` names a response header script may read on top of the
 *  handful CORS allows by default (the pack's `ETag`, which is the whole point
 *  of the conditional request). No `Vary: Origin` - the answer is the same
 *  whoever asks. */
export function allowCrossOriginRead(res: ServerResponse, expose?: string): void {
  res.setHeader('access-control-allow-origin', '*');
  if (expose) res.setHeader('access-control-expose-headers', expose);
}

/** Answer the preflight for one of those reads. Browsers preflight a GET that
 *  carries `If-None-Match`, which is exactly what a client holding a copy of
 *  the pack sends. A day of caching, so the check costs one extra request per
 *  client per day rather than one per poll. */
export function sendReadPreflight(res: ServerResponse): void {
  res.writeHead(204, {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET',
    'access-control-allow-headers': 'If-None-Match',
    'access-control-max-age': '86400',
  });
  res.end();
}

/** A compile or package that tool policy refuses answers like a refused render:
 *  the first violation's code, the input it names and the overlay that decided. */
export function sendPolicyRefusal(res: ServerResponse, e: PolicyRefusal): void {
  const v = e.violations[0]!;
  sendError(res, e.status, e.code, e.message, { input: v.param, ...(v.by ? { by: v.by } : {}), ...(v.reason ? { reason: v.reason } : {}) });
}

export type ActorInfo = { name: string; email: string };

/** id → display name, falling back to the id itself so an unknown/opaque actor
 *  still renders something readable. */
export function actorName(actors: Map<string, ActorInfo> | undefined, id: string): string {
  return actors?.get(id)?.name ?? id;
}

/** Shape an Approval for the wire: the caller's viewer id resolves `mine`, and
 *  the current step name/rule is surfaced so clients render step context without
 *  re-deriving it. `relation` is set by the list route. */
export function serializeApproval(
  a: Approval,
  viewerId: string,
  relation?: 'mine' | 'inbox' | 'waiting' | 'reviewed',
  actors?: Map<string, ActorInfo>,
) {
  const step = currentStep(a);
  const rev = currentSubjectRevision(a);
  return {
    id: a.id,
    subjectType: a.subjectType,
    ...(a.sourceReview ? { sourceReview: a.sourceReview } : {}),
    ...(a.exportReview ? { exportReview: exportReviewWire(a) } : {}),
    ...(a.deliveryReview ? { deliveryReview: { ...a.deliveryReview, fileUrl: deliveryFileUrl(a.id) } } : {}),
    ...(a.brandPage ? { brandPage: { ...a.brandPage, preview: `/api/v1/brand-pages/${a.brandPage.slug}/revisions/${a.brandPage.revision}/preview/` } } : {}),
    ...(a.brandEdit ? { brandEdit: { ...a.brandEdit, detail: `/api/v1/brand/edits/revisions/${a.brandEdit.revision}?source=${encodeURIComponent(a.brandEdit.sourceId)}` } } : {}),
    subjectRef: a.subjectRef,
    title: a.title,
    objectName: a.objectName ?? a.title,
    ...(a.destination ? { destination: a.destination } : {}),
    ...(a.dueAt ? { dueAt: a.dueAt } : {}),
    approvalMode: isPolicyOnlyApproval(a) ? 'policy-only' : 'visual',
    ...(a.policyDecision ? { policyDecision: a.policyDecision } : {}),
    chainId: a.chainId,
    chainName: a.chain.name,
    state: a.state,
    nextOwner: nextOwnerOf(a),
    approvable: a.state === 'submitted' || a.state === 'in_review',
    subjectRevision: rev,
    approvalRevision: approvalRevision(a),
    validFromRevision: a.validFromRevision ?? 1,
    ...(a.stepValidFromRevision ? { stepValidFromRevision: a.stepValidFromRevision } : {}),
    ...(a.currentRenditionDigest || a.exportReview?.sha256 ? { currentRenditionDigest: a.currentRenditionDigest ?? a.exportReview!.sha256 } : {}),
    stepIndex: a.stepIndex,
    stepCount: a.chain.steps.length,
    stepName: step?.name ?? null,
    stepRule: step?.rule ?? null,
    // Full ordered step list - the console derives every node's name/group/rule
    // from here (stepName goes null at the approved terminal, so it can't).
    steps: a.chain.steps.map((s) => ({ name: s.name, rule: s.rule, groups: s.approvers.groups })),
    nominees: a.nominees,
    nomineeNames: a.nominees.map((id) => actorName(actors, id)),
    // Resolve opaque actor ids to display names so "who acted" is readable.
    actions: a.actions.map((x) => ({
      ...x,
      actorName: actorName(actors, x.actor),
      actorEmail: actors?.get(x.actor)?.email ?? null,
      ...(x.action === 'approve' && (x.subjectRevision ?? 1) < effectiveValidRevisionForStep(a, x.step) ? { superseded: true } : {}),
    })),
    comments: (a.comments ?? []).map((c) => ({
      ...c,
      actorName: actorName(actors, c.actor),
      actorEmail: actors?.get(c.actor)?.email ?? null,
    })),
    revisions: (a.revisions ?? []).map((snap) => ({
      revision: snap.revision,
      at: snap.at,
      by: snap.by,
      byName: actorName(actors, snap.by),
      summary: snap.summary,
      changes: snap.changes,
      scopeChanged: snap.scopeChanged,
      subjectRef: snap.subjectRef,
      title: snap.title,
      ...(snap.destination ? { destination: snap.destination } : {}),
      ...(snap.dueAt ? { dueAt: snap.dueAt } : {}),
      ...(snap.renditionDigest ? { renditionDigest: snap.renditionDigest } : {}),
      ...(snap.exportReview
        ? {
            exportReview: exportReviewSubjectWire(
              snap.exportReview,
              `/api/v1/approvals/${encodeURIComponent(a.id)}/artifact?revision=${snap.revision}`,
            ),
          }
        : {}),
      ...(snap.reassessment ? { reassessment: snap.reassessment } : {}),
    })),
    createdBy: a.createdBy,
    createdByName: actorName(actors, a.createdBy),
    createdAt: a.createdAt,
    mine: a.createdBy === viewerId,
    ...(relation ? { relation } : {}),
  };
}

/** Map an ApprovalError code to an HTTP status for the act/withdraw routes. */
export function approvalStatus(code: string): number {
  if (code === 'SEPARATION_OF_DUTIES' || code === 'NOT_ELIGIBLE') return 403;
  if (code === 'TERMINAL' || code === 'NO_STEP' || code === 'WAITING_FOR_PROOF' || code === 'CHANGES_REQUESTED' || code === 'STALE_REVISION' || code === 'SUBJECT_IMMUTABLE') return 409;
  return 400;
}

export function contentType(path: string): string {
  if (path.endsWith('.xml')) return 'application/xml; charset=utf-8';
  if (path.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (path.endsWith('.md')) return 'text/markdown; charset=utf-8';
  if (path.endsWith('.json') || path.endsWith('.map')) return 'application/json; charset=utf-8';
  if (path.endsWith('.js') || path.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.jpg') || path.endsWith('.jpeg')) return 'image/jpeg';
  if (path.endsWith('.webp')) return 'image/webp';
  if (path.endsWith('.avif')) return 'image/avif';
  if (path.endsWith('.gif')) return 'image/gif';
  if (path.endsWith('.ico')) return 'image/x-icon';
  if (path.endsWith('.woff2')) return 'font/woff2';
  if (path.endsWith('.woff')) return 'font/woff';
  if (path.endsWith('.ttf')) return 'font/ttf';
  if (path.endsWith('.otf')) return 'font/otf';
  if (path.endsWith('.wasm')) return 'application/wasm';
  if (path.endsWith('.webmanifest')) return 'application/manifest+json';
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  return 'application/octet-stream';
}
