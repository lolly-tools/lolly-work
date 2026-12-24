/** Submitting assets to the catalog. */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  type Approval, applyAction, approvalRevision, currentSubjectRevision, eligibleForCurrentStep, isTerminal,
} from '../../approvals/engine.ts';
import { checkArtifactReviewToken } from '../../approvals/export-review.ts';
import { APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE, replaceApproval } from '../../approvals/revision.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import type { BlobStore } from '../../blobs/types.ts';
import {
  applyDescriptivePatch, applyFieldPatch, normalizeExtractedText, parseDescriptivePatch, servedFields,
} from '../../catalog/asset-meta.ts';
import type { CollectionRecord } from '../../catalog/collections.ts';
import {
  type AssetSubmission, INST_PREFIX, type InstanceAssetRecord, instanceAssetVisible, submissionServable,
} from '../../catalog/instance-assets.ts';
import type { AssetIndexEntry, AssetState } from '../../catalog/lifecycle.ts';
import { ProjectSubmissionError, projectSubmissionInput } from '../../catalog/project-source.ts';
import { EXT_PREFIX } from '../../catalog/providers/types.ts';
import { createRulesToolSubmitter } from '../../catalog/rules-tools.ts';
import { type CatalogCaller, callerCanSeeTool } from '../../catalog/signing.ts';
import { previewKindOf } from '../../catalog/sniff.ts';
import { isDataSubmissionType } from '../../catalog/submit-data.ts';
import { listSubmissions, settleSubmission, submissionNotice, submitAsset } from '../../catalog/submit.ts';
import type { InstanceConfig, Secrets } from '../../config/instance.ts';
import { retireApprovalNotices } from '../../inbox/target.ts';
import { randomId } from '../../lib/crypto.ts';
import { parseBoundedJson } from '../../lib/safe-json.ts';
import { type ShareAudience, audienceWithin } from '../../links/audience.ts';
import type { Notifier } from '../../notify/notify.ts';
import { createOwnerMarks } from '../../programmes/owner-mark.ts';
import { isPartnerGroup, isProgrammeScoped } from '../../programmes/types.ts';
import { type Grant, type Role, evaluate, roleFromGroups } from '../../rbac/evaluate.ts';
import type { ProjectAccess } from '../../rbac/project-access.ts';
import type { ProjectRecord, Store, UserRecord } from '../../store/types.ts';
import {
  type UploadRecord, UploadReferenceError, readUploadReference, removeUpload, uploadOwner, uploadPolicy,
} from '../../uploads/scoped.ts';
import type { AppDeps } from '../app.ts';
import { createRouter, readJson, readRaw, sendError, sendJson } from '../router.ts';
import { approvalStatus, serializeApproval, type ActorInfo } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface CatalogSubmitRoutesWiring {
  readonly store: Store;
  readonly blobs: BlobStore;
  readonly config: InstanceConfig;
  readonly ownerMarks: ReturnType<typeof createOwnerMarks>;
  readonly mayStateMark: (user: UserRecord) => Promise<boolean>;
  readonly feedHolds: (groups: string[], rawId: string) => Promise<boolean>;
  readonly deps: AppDeps;
  readonly catalogCallerOf: (user: { id?: string; groups: string[]; role?: string; } | null | undefined, guestToolId?: string) => Promise<CatalogCaller>;
  readonly scopedCaller: (user: { groups: string[]; role?: string; } | null | undefined) => boolean;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly notifier: Notifier;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly router: ReturnType<typeof createRouter>;
  readonly callerSeesAsset: (user: UserRecord, rawId: string) => Promise<boolean>;
  readonly resolveShareAudience: (raw: unknown) => Promise<ShareAudience>;
  readonly entriesSeenBy: (groups: string[]) => Promise<Map<string, AssetIndexEntry>>;
  readonly bustInstanceCatalog: () => void;
  readonly trimVersionHistory: (rec: InstanceAssetRecord) => Promise<number>;
  readonly actorsMap: () => Promise<Map<string, ActorInfo>>;
  readonly instanceAssetReadable: (user: UserRecord | null | undefined, rec: InstanceAssetRecord) => Promise<boolean>;
  readonly notAvailable: (res: ServerResponse) => void;
  readonly catalogBytesGate: (govId: string, useWindow: boolean) => Promise<{ state: AssetState; blocked: boolean; }>;
  readonly INERT_BYTES: Readonly<Record<string, string>>;
  readonly callerSeesCollection: (user: { groups: string[]; role?: string; }, collection: CollectionRecord) => boolean;
  readonly secrets: Secrets;
  readonly readToolManifestInputs: (toolId: string) => Promise<Array<Record<string, unknown>> | null>;
  readonly projectAccessOf: (user: UserRecord, project: ProjectRecord, grants?: Grant[]) => Promise<ProjectAccess>;
}

export function registerCatalogSubmitRoutes(wiring: CatalogSubmitRoutesWiring) {
  const { store, blobs, config, ownerMarks, mayStateMark, feedHolds, deps, catalogCallerOf, scopedCaller, audit, notifier, memberOf, serviceAccountOf, requireAction, router, callerSeesAsset, resolveShareAudience, entriesSeenBy, bustInstanceCatalog, trimVersionHistory, actorsMap, instanceAssetReadable, notAvailable, catalogBytesGate, INERT_BYTES, callerSeesCollection, secrets } = wiring;

  // ── catalog submit (plans/31 §3) ─────────────────────────────────────────
  // The inbound-bytes route for members: `catalog.submit` finally has something
  // behind it, so an org can ADD to its catalog rather than only govern what a
  // DAM already holds. Bytes ride the raw body and the declared metadata rides
  // query params, exactly like publish-out one surface over.

  const submitDeps = (submitter: { id: string; groups: string[]; role?: string }) => ({
    store, blobs, policy: config.policy.submit,
    mayPublishDirect: async () => {
      const person = await store.getUser(submitter.id);
      return !!person && !person.disabledAt && evaluate({ userId: person.id, groups: person.groups, role: person.role as Role }, 'catalog.submit.direct', ['*'], await store.listGrants());
    },
    // Every head change checks the workspace's own mark against the new head.
    // Called inside the commit's asset lock, so the unlocked recheck.
    onHeadMoved: (rec: InstanceAssetRecord, submitter: { id: string }) => ownerMarks.recheckLocked(submitter, rec.id),
    // The same rule as the routes' early check, asked again where the head moves.
    mayMoveHead: async (rec: InstanceAssetRecord, submitter: { id: string }) => {
      if (!(await ownerMarks.markOn(rec.id))) return true;
      const person = await store.getUser(submitter.id);
      return !!person && mayStateMark(person);
    },
    duplicateVisible: async (submitter: { groups: string[]; role?: string }, rec: InstanceAssetRecord) =>
      !isProgrammeScoped(submitter.groups, submitter.role ?? roleFromGroups(submitter.groups, config.idp.roleGroups)) || feedHolds(submitter.groups, rec.id),
    ...(config.submit.scanHook ? { scanHook: config.submit.scanHook } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    // A template or user tool must seed a tool this pack has (plan 299). The
    // same manifest reader the policy editor uses answers it, plus the name
    // the review queue shows.
    toolLookup: async (toolId: string) => {
      if (isProgrammeScoped(submitter.groups, submitter.role ?? roleFromGroups(submitter.groups, config.idp.roleGroups))
        && !callerCanSeeTool(await catalogCallerOf(submitter), toolId)) return null;
      const inputs = await wiring.readToolManifestInputs(toolId);
      if (!inputs) return null;
      let name: string | undefined;
      try {
        const manifest = JSON.parse(await readFile(join(config.instance.pack, 'tools', toolId, 'tool.json'), 'utf8')) as { name?: unknown };
        if (typeof manifest.name === 'string') name = manifest.name;
      } catch { /* the inputs read already proved the file is there */ }
      return { inputs: inputs.map((i) => String(i.id)), ...(name ? { name } : {}) };
    },
    // A Share with rules file (plans/82 M2), rebuilt from its data here.
    rulesTools: createRulesToolSubmitter({
      store, pack: () => config.instance.pack,
      toolExists: async (toolId: string) => existsSync(join(config.instance.pack, 'tools', toolId, 'tool.json')),
    }),
  });

  /** The console/CLI view of one submission: the record's own descriptive entry
   *  plus the submission block, with the submitter resolved to a display name. */
  const submissionView = (
    rec: InstanceAssetRecord, actors: Map<string, ActorInfo>, fields: Record<string, string> = {},
  ): Record<string, unknown> => {
    const s = rec.submission as AssetSubmission;
    const who = actors.get(s.by.replace(/^user:/, ''));
    return {
      id: rec.id,
      name: rec.entry.name ?? rec.id,
      type: rec.entry.type ?? 'image',
      ...(rec.entry.description ? { description: rec.entry.description } : {}),
      tags: rec.entry.tags ?? [],
      formats: (rec.entry.formats ?? []).map((f) => f.format),
      groups: rec.groups ?? '*',
      state: s.state,
      ...(s.sharing ? { sharing: s.sharing } : {}),
      ...(s.variationOf ? { variationOf: s.variationOf } : {}),
      ...(s.reviewDigest ? { frozen: true } : {}),
      ...(s.publication ? { publication: s.publication } : {}),
      by: s.by,
      byName: who?.name ?? s.by,
      at: s.at,
      size: s.size,
      checksum: s.checksum,
      ...(s.contentType ? { contentType: s.contentType } : {}),
      // What the review panel can show for the stored bytes: a picture, a player,
      // a PDF link or nothing. Read from the stored type, so a file kept as
      // application/octet-stream before the table grew still shows none. The
      // recorded type describes the first version only, so a record now serving
      // a later one, which may be another kind of file, names no preview.
      ...(s.contentType && (rec.headVersion ?? 1) === 1 ? { previewKind: previewKindOf(s.contentType) } : {}),
      ...(s.width && s.height ? { width: s.width, height: s.height } : {}),
      ...(s.approvalId ? { approvalId: s.approvalId } : {}),
      ...(s.decidedBy ? { decidedBy: s.decidedBy } : {}),
      ...(s.decidedAt ? { decidedAt: s.decidedAt } : {}),
      ...(s.comment ? { comment: s.comment } : {}),
      ...(s.withdrawn ? { withdrawn: true } : {}),
      // A template or user tool (plan 299): what it seeds, for the reviewer.
      ...(s.data ? { data: s.data } : {}),
      ...(s.collectionId ? { collectionId: s.collectionId } : {}),
      ...(s.joinedCollection ? { joinedCollection: s.joinedCollection } : {}),
      ...(s.clientRef ? { clientRef: s.clientRef } : {}),
      ...(s.note ? { note: s.note } : {}),
      // The org's own metadata (plans/31 section 4), so the review queue shows
      // and edits the same taxonomy the published asset will carry.
      ...(Object.keys(fields).length ? { fields } : {}),
      preview: `/api/v1/catalog/submissions/${rec.id.slice(INST_PREFIX.length)}/bytes`,
    };
  };

  /** The resources `approval.act` is checked against for one request, as the
   *  decide routes check them. */
  const approvalActResources = (approval: Approval): string[] => [`approval:${approval.id}`, `chain:${approval.chainId}`, approval.subjectRef, '*'];
  /**
   * Whether this person may decide the request's current step: in one of the
   * step's groups, and holding `approval.act` on the request (plans/357 W2).
   * Deciding asks both, so seeing a pending submission asks both too.
   */
  const mayDecideStep = (approval: Approval, user: { id: string; groups: string[]; role?: string }, grants: Grant[]): boolean =>
    eligibleForCurrentStep(approval, user.groups)
    && evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'approval.act', approvalActResources(approval), grants);

  /**
   * What this caller is to one submission: `mine` when they submitted it,
   * `inbox` when they may decide the approval's current step, and null when it
   * is neither. The queue rows, the pre-publication preview and the metadata
   * edit all ask this one question, and the reviewer email asks mayDecideStep,
   * so none of them reaches anyone the decision would refuse.
   */
  const submissionRelation = async (
    rec: InstanceAssetRecord, user: { id: string; groups: string[]; role?: string },
  ): Promise<'mine' | 'inbox' | null> => {
    const s = rec.submission as AssetSubmission;
    if (s.by === `user:${user.id}`) return 'mine';
    if (scopedCaller(user)) return null;
    if (!s.approvalId) return null;
    const approval = await store.getApproval(s.approvalId);
    if (!approval || !eligibleForCurrentStep(approval, user.groups)) return null;
    return mayDecideStep(approval, user, await store.listGrants()) ? 'inbox' : null;
  };

  /**
   * Settle one terminal approval against the submission it gates, then audit
   * and tell the submitter. Called from BOTH decision paths - the catalog
   * review queue and the plain approvals inbox - so an asset can never be left
   * in `submitted` behind a closed approval.
   */
  const settleAssetSubmission = async (approval: Approval, actorId: string): Promise<boolean> => {
    const settled = await settleSubmission(store, approval, new Date().toISOString());
    if (!settled) return false;
    const action = settled.state === 'live' ? 'catalog.approve-submission'
      : settled.withdrawn ? 'catalog.withdraw-submission' : 'catalog.return-submission';
    await audit(actorId.startsWith('svc_') ? `service:${actorId}` : `user:${actorId}`, action, `catalog:${settled.record.id}`, {
      approvalId: approval.id, ...(settled.comment ? { comment: settled.comment } : {}),
      ...(settled.collection ? { collection: settled.collection } : {}),
    });
    const submitterId = (settled.record.submission?.by ?? '').replace(/^user:/, '');
    if (!submitterId) return true;
    const notice = submissionNotice(settled);
    await store.putMessage({
      id: `msg_${randomId(8)}`,
      kind: 'approval', severity: notice.severity,
      audience: { users: [submitterId] },
      title: notice.title,
      body: notice.body,
      cta: { label: 'View', url: '/admin#/catalog' },
      data: { assetId: settled.record.id, state: settled.state },
      dismissible: true,
    });
    if (notice.email !== null) {
      const submitter = await store.getUser(submitterId);
      notifier.email([submitter?.email], notice.title, `${notice.email}\n\nView it: ${config.instance.baseUrl}/admin#/catalog`);
    }
    notifier.event('submission.decided', { assetId: settled.record.id, state: settled.state, ...(settled.withdrawn ? { withdrawn: true } : {}) });
    return true;
  };

  /**
   * The person submitting to the catalog, holding `action` (plans/357 W3). A
   * service token is refused whatever its role, as the comment on service-token
   * resolution says: a submission records that a person offered the file, and
   * with no review chain the file is live at once. A scoped token never reaches
   * this route, because the scope table opens no scope for it. An opt-in token
   * path for a token's own renders would be admitted here, before this refusal,
   * and nowhere else.
   */
  const catalogSubmitter = async (req: IncomingMessage, res: ServerResponse, action: 'catalog.submit' | 'catalog.edit'): Promise<UserRecord | null> => {
    if (!(await memberOf(req)) && (await serviceAccountOf(req))) {
      sendError(res, 403, 'HUMAN_SUBMISSION_REQUIRED', 'A person submits files to the catalog. A service token cannot submit a file or add a version.');
      return null;
    }
    return requireAction(req, res, action);
  };

  router.add('POST', '/api/v1/catalog/submit', async (req, res, ctx) => {
    // `?assetId=inst/<id>` makes this a NEW VERSION of an asset that is already
    // in the catalog (plans/31 §6) rather than a new asset. Same route, same
    // pipeline, different gate: contributing an asset is `catalog.submit`, and
    // replacing the bytes of a published one is `catalog.edit`, the curation
    // right that already governs editing what a served asset says. That split
    // is also why a submit chain does not gate a version: an approver already
    // decided this asset belongs here.
    const targetId = (ctx.url.searchParams.get('assetId') ?? '').trim();
    const user = await catalogSubmitter(req, res, targetId ? 'catalog.edit' : 'catalog.submit');
    if (!user) return;
    let target: InstanceAssetRecord | null = null;
    if (targetId) {
      if (!targetId.startsWith(INST_PREFIX)) {
        return sendError(res, 400, 'INVALID_INPUT', 'only an instance-owned asset takes new versions; a federated or pack asset is versioned where it lives');
      }
      target = await store.getInstanceAsset(targetId);
      // Someone who manages partner programmes publishes into them without
      // joining (plans/82 M1), so they version what they published there too
      // (M2): an asset whose groups are all programme or company groups.
      const managesTarget = !!target && Array.isArray(target.groups) && target.groups.length > 0 && target.groups.every(isPartnerGroup)
        && evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'programme.manage', ['*'], await store.listGrants());
      if (!target || !(managesTarget || await callerSeesAsset(user, targetId))) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
      // A PIN is a local copy of a federated asset whose IDENTITY is still the
      // provider's (plans/27 §5): the feed serves the ext/* entry and the ext
      // blob route maps its formats through `refMap`. Versioning one would fork
      // it from the upstream record it still claims to be, so it is refused
      // until the exit's cutover makes the identity this instance's own.
      if (target.origin && !target.exited) {
        return sendError(res, 409, 'ASSET_IS_PINNED',
          `these bytes are a local copy of ${target.origin.provider}'s asset and still carry its identity; cut the provider over before versioning them here`);
      }
      // A file carrying the workspace's own mark changes head only for someone who may withdraw it.
      if (await ownerMarks.markOn(target.id) && !(await mayStateMark(user))) {
        return sendError(res, 403, 'FORBIDDEN', 'this file carries the workspace\'s own mark: a new version needs catalog.edit');
      }
      // Descriptive metadata and exposure have their own doors, and quietly
      // ignoring them here would let a caller believe they had moved.
      for (const key of ['groups', 'type', 'description', 'tags'] as const) {
        if (ctx.url.searchParams.get(key) !== null) {
          return sendError(res, 400, 'INVALID_INPUT', `${key} is not part of a new version - edit it with PUT /api/v1/catalog/assets/${targetId}/meta`);
        }
      }
    }
    let sharing: ShareAudience | undefined;
    if (ctx.url.searchParams.has('sharing')) {
      if (target) return sendError(res, 400, 'INVALID_INPUT', 'A replacement keeps its existing sharing policy.');
      try { sharing = await resolveShareAudience(parseBoundedJson(ctx.url.searchParams.get('sharing')!)); }
      catch (error) { return sendError(res, 400, 'INVALID_INPUT', (error as Error).message); }
    }
    if (!sharing && !target && isProgrammeScoped(user.groups, user.role)) sharing = { mode: 'public' };
    const variationId = ctx.url.searchParams.get('variationOf')?.trim();
    let variationOf: AssetSubmission['variationOf'];
    let variationRights: Record<string, unknown> | undefined;
    let variationGroups: string[] | '*' | undefined;
    let variationType: string | undefined;
    if (variationId) {
      if (target) return sendError(res, 400, 'INVALID_INPUT', 'Choose a variation or a replacement version.');
      const source = await store.getInstanceAsset(variationId);
      const sourceEntry = (await entriesSeenBy(user.groups)).get(variationId);
      if (!sourceEntry || !await callerSeesAsset(user, variationId)) return sendError(res, 404, 'NOT_FOUND', 'no such source asset');
      const checksum = source?.entry.formats?.[0]?.checksum ?? sourceEntry.formats?.[0]?.checksum;
      if (typeof checksum !== 'string' || !checksum) return sendError(res, 409, 'SOURCE_CHANGED', 'The source needs a stable file checksum.');
      if (source?.submission?.sharing && (!sharing || !audienceWithin(source.submission.sharing, sharing, sharing.mode === 'password'))) return sendError(res, 403, 'AUDIENCE_NOT_APPROVED', 'A variation cannot widen its source audience.');
      variationOf = { id: variationId, version: source?.headVersion ?? 1, checksum };
      variationType = typeof sourceEntry.type === 'string' ? sourceEntry.type : undefined;
      variationRights = Object.fromEntries(['license', 'attribution', 'rights'].filter(key => sourceEntry[key] !== undefined).map(key => [key, sourceEntry[key]]));
      const provider = variationId.startsWith(EXT_PREFIX) ? await store.getProvider(variationId.split('/')[1]!, { includeFragment: false }) : null;
      variationGroups = source?.groups ?? provider?.exposure.groups ?? (isProgrammeScoped(user.groups, user.role) ? user.groups.filter(isPartnerGroup) : '*');
    }
    const name = (ctx.url.searchParams.get('name') ?? '').trim();
    // A template or user tool names itself in its JSON (plan 299), so only a
    // file has to be named by the caller.
    const declaredType = (ctx.url.searchParams.get('type') ?? '').trim();
    if (variationOf && declaredType && declaredType !== variationType) return sendError(res, 400, 'INVALID_INPUT', 'A variation keeps its source asset type.');
    if (!name && !target && !isDataSubmissionType(variationType ?? declaredType)) return sendError(res, 400, 'INVALID_INPUT', 'name query param required');
    const maxBytes = config.policy.submit.maxBytes;
    let projectInput: Awaited<ReturnType<typeof projectSubmissionInput>> = null;
    // `?uploadId=…&checksum=…` names a finished catalog-submission upload
    // (uploads/scoped.ts) in place of the request body: the resumable route for
    // an original too large for one request.
    let uploaded: { upload: UploadRecord; bytes: Buffer } | null = null;
    if (ctx.url.searchParams.has('uploadId')) {
      if (ctx.url.searchParams.has('projectId') || ctx.url.searchParams.has('fileId')) return sendError(res, 400, 'INVALID_INPUT', 'name a project file or an upload, not both');
      try {
        uploaded = await readUploadReference({ store, blobs, policy: uploadPolicy(config) },
          { id: ctx.url.searchParams.get('uploadId'), checksum: ctx.url.searchParams.get('checksum') }, uploadOwner(user), 'catalog-submission', maxBytes);
      } catch (error) {
        if (error instanceof UploadReferenceError) return sendError(res, error.status, error.code, error.message);
        throw error;
      }
    } else {
      try { projectInput = await projectSubmissionInput(ctx.url.searchParams, { config, store, blobs, user, currentUser: () => memberOf(req), access: wiring.projectAccessOf }); }
      catch (error) {
        if (error instanceof ProjectSubmissionError) return sendError(res, error.status, error.code, error.message);
        throw error;
      }
    }
    let bytes: Buffer;
    try {
      if (projectInput) {
        if ((await readRaw(req, 1)).length) return sendError(res, 400, 'INVALID_INPUT', 'a project source takes no uploaded body');
        bytes = projectInput.bytes;
      } else if (uploaded) {
        if ((await readRaw(req, 1)).length) return sendError(res, 400, 'INVALID_INPUT', 'an upload reference takes no request body');
        bytes = uploaded.bytes;
      } else bytes = await readRaw(req, maxBytes);
    } catch {
      return sendError(res, 413, 'PAYLOAD_TOO_LARGE', `submission exceeds the ${maxBytes} byte cap (policy.submit.maxBytes)`);
    }
    if (!bytes.length) return sendError(res, 400, 'INVALID_INPUT', 'empty submission body');
    const list = (key: string): string[] =>
      (ctx.url.searchParams.get(key) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    // Exposure can only ever be narrowed to groups the submitter is in: nobody
    // publishes into a group they are not a member of. One exception: someone
    // who manages partner programmes publishes into a programme's group without
    // joining it (plans/82 M1, Andy decision 3), because joining would narrow
    // their own view to that programme.
    const declaredGroups = list('groups');
    const managesProgrammes = evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'programme.manage', ['*'], await store.listGrants());
    const outsider = declaredGroups.filter((g) => !user.groups.includes(g) && !(managesProgrammes && isPartnerGroup(g)));
    if (outsider.length) return sendError(res, 403, 'FORBIDDEN', `you are not in ${outsider.join(', ')}, so you cannot submit into it`);
    const type = variationType ?? declaredType;
    if (type && !/^[a-z0-9-]{1,32}$/i.test(type)) return sendError(res, 400, 'INVALID_INPUT', 'type must be a short slug');
    const toolIdParam = (ctx.url.searchParams.get('toolId') ?? '').trim();
    const clientRef = (ctx.url.searchParams.get('clientRef') ?? '').trim();

    const release = projectInput ? await store.claimCatalogSubmission(`${user.id}:${projectInput.source.projectId}:${projectInput.source.fileId}:${projectInput.source.checksum}`)
      : uploaded ? await store.claimCatalogSubmission(`${user.id}:upload:${uploaded.upload.id}`) : undefined;
    if (release === null) return sendError(res, 409, 'SUBMISSION_BUSY', projectInput ? 'this project file is already being submitted; retry shortly' : 'this upload is already being submitted; retry shortly');
    // A submission that finished while this one read the bytes has used the upload.
    if (uploaded && !await store.getUpload(uploaded.upload.id)) { await release?.(); return sendError(res, 404, 'NOT_FOUND', 'no such finished upload'); }
    let outcome: Awaited<ReturnType<typeof submitAsset>>;
    try { outcome = await submitAsset(submitDeps(user), {
      bytes,
      ...(sharing ? { sharing } : {}),
      ...(variationOf ? { variationOf } : {}),
      ...(variationRights ? { variationRights } : {}),
      ...(projectInput ? { projectSource: projectInput.source } : {}),
      ...((projectInput || variationOf) ? { sourceStillReadable: async () => {
        if (projectInput && !await projectInput.stillReadable()) return false;
        if (!variationOf) return true;
        const person = await store.getUser(user.id);
        if (!person || person.disabledAt || !await callerSeesAsset(person, variationOf.id)) return false;
        const source = await store.getInstanceAsset(variationOf.id);
        const entry = (await entriesSeenBy(person.groups)).get(variationOf.id);
        const currentRights = entry && Object.fromEntries(['license', 'attribution', 'rights'].filter(key => entry[key] !== undefined).map(key => [key, entry[key]]));
        const provider = variationOf.id.startsWith(EXT_PREFIX) ? await store.getProvider(variationOf.id.split('/')[1]!, { includeFragment: false }) : null;
        const groups = source?.groups ?? provider?.exposure.groups ?? (isProgrammeScoped(person.groups, person.role) ? person.groups.filter(isPartnerGroup) : '*');
        return !!entry && (source?.entry.formats?.[0]?.checksum ?? entry.formats?.[0]?.checksum) === variationOf.checksum && (source?.headVersion ?? 1) === variationOf.version
          && entry.type === variationType
          && JSON.stringify(groups) === JSON.stringify(variationGroups)
          && JSON.stringify(currentRights) === JSON.stringify(variationRights)
          && (!source?.submission?.sharing || !!sharing && audienceWithin(source.submission.sharing, sharing, sharing.mode === 'password'));
      } } : {}),
      ...(target ? { target } : {}),
      ...(ctx.url.searchParams.get('note') ? { note: (ctx.url.searchParams.get('note') as string).slice(0, 500) } : {}),
      name: (name || String(target?.entry.name ?? targetId)).slice(0, 200),
      ...(ctx.url.searchParams.get('description') ? { description: (ctx.url.searchParams.get('description') as string).slice(0, 500) } : {}),
      tags: list('tags').slice(0, 32),
      ...(type ? { type } : {}),
      ...(variationOf && Array.isArray(variationGroups) ? { groups: variationGroups } : declaredGroups.length ? { groups: declaredGroups } : {}),
      ...(projectInput ? { contentType: projectInput.contentType } : uploaded ? { contentType: uploaded.upload.contentType }
        : req.headers['content-type'] ? { contentType: req.headers['content-type'] } : {}),
      submitter: { id: user.id, groups: user.groups, role: user.role },
      ...(toolIdParam ? { toolId: toolIdParam } : {}),
      ...(clientRef ? { clientRef } : {}),
    }); } finally { await release?.(); }
    // A submission used its upload, whatever the review decides next. A removal
    // that fails leaves the upload to expire.
    if (outcome.ok && uploaded) await removeUpload(store, blobs, uploaded.upload).catch(() => false);

    if (!outcome.ok) {
      // The verdict is audited either way: a refusal is exactly the event an
      // operator needs to see, and nothing was stored to hang it off otherwise.
      await audit(`user:${user.id}`, 'catalog.submit', `catalog:rejected`, {
        outcome: outcome.code, detail: outcome.detail, name, size: bytes.length,
      });
      // A misconfigured review chain is the instance's fault, not the
      // submitter's, so it reads as unavailable rather than as a bad request.
      const status = outcome.code === 'SUBMISSION_INCOMPLETE' ? 503 : outcome.code === 'SOURCE_CHANGED' || outcome.code === 'MARKED_HEAD' ? 403 : outcome.code === 'QUOTA_EXCEEDED' ? 409
        : outcome.code === 'SCAN_REJECTED' || outcome.code === 'INVALID_SUBMISSION' ? 422
          : outcome.code === 'SUBMIT_CHAIN_MISSING' ? 503 : 502;
      return sendError(res, status, outcome.code, outcome.detail);
    }

    // Whatever the ending, the bytes an instance asset serves have changed, so
    // the render cache key's instance half has to move with them (plans/31 §6).
    if (!outcome.duplicate) bustInstanceCatalog();
    // Retention runs AFTER the version is stored, never before: a trim that made
    // room first would delete history for a submission that then failed.
    const trimmed = target && !outcome.duplicate ? await trimVersionHistory(outcome.record) : 0;

    const state = outcome.record.submission?.state ?? 'live';
    await audit(`user:${user.id}`, target ? 'catalog.version' : 'catalog.submit', `catalog:${outcome.record.id}`, {
      outcome: outcome.duplicate ? 'duplicate' : state,
      checksum: outcome.checksum, size: bytes.length, scan: outcome.scan,
      ...(projectInput ? { projectSource: projectInput.source } : {}),
      ...(uploaded ? { uploadId: uploaded.upload.id } : {}),
      credential: outcome.credential,
      ...(outcome.record.submission?.sharing ? { sharing: outcome.record.submission.sharing, reviewDigest: outcome.record.submission.reviewDigest } : {}),
      ...(outcome.record.submission?.publication ? { publication: outcome.record.submission.publication, permission: 'catalog.submit.direct' } : {}),
      ...(variationOf ? { variationOf } : {}),
      ...(outcome.version ? { version: outcome.version } : {}),
      ...(trimmed ? { trimmed } : {}),
      ...(outcome.approval ? { approvalId: outcome.approval.id } : {}),
    });
    // Egress (plans/35 wave 1): a submission entering review reaches the
    // people who may decide its first step, the same people its queue row
    // reaches (submissionRelation) - the queue is only useful to people who
    // know something is in it.
    if (outcome.approval) {
      const review = outcome.approval;
      const grants = await store.listGrants();
      const queueReviewers = (await store.listUsers()).filter((u) =>
        !u.disabledAt && u.id !== user.id && mayDecideStep(review, u, grants));
      const assetName = String(outcome.record.entry.name ?? outcome.record.id);
      notifier.email(queueReviewers.map((u) => u.email), `Submission to review: ${assetName}`,
        `${user.email} submitted “${assetName}” to the catalog.\n\nReview it: ${config.instance.baseUrl}/admin#/catalog`);
      notifier.event('submission.queued', { assetId: outcome.record.id, name: assetName, by: user.email });
    }
    sendJson(res, outcome.duplicate ? 200 : 201, {
      ok: true,
      assetId: outcome.record.id,
      duplicate: outcome.duplicate,
      state,
      checksum: outcome.checksum,
      size: bytes.length,
      scan: outcome.scan,
      credential: outcome.credential,
      formats: (outcome.record.entry.formats ?? []).map((f) => f.format),
      type: outcome.record.entry.type ?? null,
      ...(outcome.version ? { version: outcome.version } : {}),
      ...(trimmed ? { trimmed } : {}),
      ...(outcome.approval ? { approvalId: outcome.approval.id } : {}),
    }, { 'cache-control': 'no-store' });
  });

  // The review queue. `catalog.read` gates it, and the ROWS are the gate: a
  // caller sees their own submissions plus the ones open on a step their groups
  // may act on, the same two-sided rule the approvals list uses.
  router.add('GET', '/api/v1/catalog/submissions', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.read');
    if (!user) return;
    const wanted = ctx.url.searchParams.get('state');
    const state = wanted === 'submitted' || wanted === 'live' || wanted === 'returned' ? wanted : undefined;
    const actors = await actorsMap();
    const [defs, metas] = await Promise.all([store.listCatalogFields(), store.listAssetMeta()]);
    const metaById = new Map(metas.map((m) => [m.assetId, m]));
    const rows: Array<Record<string, unknown>> = [];
    // A partner programme member's live rows also follow their feed (plans/82 M1):
    // once published, their own submission is theirs only while their programme
    // includes it. Rows still waiting for a decision keep the relationship alone.
    const scoped = isProgrammeScoped(user.groups, user.role);
    for (const rec of listSubmissions(await store.listInstanceAssets(), state)) {
      const relation = await submissionRelation(rec, user);
      if (!relation || (scoped && submissionServable(rec) && !(await instanceAssetReadable(user, rec)))) continue;
      const apr = rec.submission?.approvalId ? await store.getApproval(rec.submission.approvalId) : null;
      rows.push({
        ...submissionView(rec, actors, servedFields(defs, metaById.get(rec.id))),
        relation,
        ...(apr ? { subjectRevision: currentSubjectRevision(apr), approvalRevision: approvalRevision(apr) } : {}),
      });
    }
    sendJson(res, 200, { submissions: rows }, { 'cache-control': 'no-store' });
  });

  // Preview bytes for a submission still under review. The public blob route
  // refuses a non-live submission on purpose, so the reviewer's preview needs
  // its own door - open to the submitter and to whoever may act on the step.
  router.add('GET', '/api/v1/catalog/submissions/:id/bytes', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.read');
    if (!user) return;
    const rec = await store.getInstanceAsset(`${INST_PREFIX}${ctx.params.id as string}`);
    if (!rec?.submission) return scopedCaller(user) ? notAvailable(res) : sendError(res, 404, 'NOT_FOUND', 'no such submission');
    // Only the submitter and whoever may act on the step see a PENDING
    // submission's bytes, which are the submitter's own upload: nothing can
    // replace them before the decision. Once it is live, staff keep that
    // relationship beside the ordinary exposure rule, so this route keeps
    // working for an already-published asset. A partner programme member
    // reads a live one only while their feed holds it, their own included
    // (plans/82 M1).
    // A partner kit (plans/82 M8) is never reached as someone's submission: only
    // its own company, or whoever may manage programmes now, reads its bytes, so a
    // manager who saved one revision and was later moved reads no later one.
    const kitRow = rec.entry.type === 'partner-kit';
    const allowed = kitRow
      ? (isProgrammeScoped(user.groups, user.role) ? await instanceAssetReadable(user, rec)
        : instanceAssetVisible(rec, user.groups) || evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'programme.manage', ['*'], await store.listGrants()))
      : !submissionServable(rec) ? !!(await submissionRelation(rec, user))
        : isProgrammeScoped(user.groups, user.role) ? await instanceAssetReadable(user, rec)
          : !!(await submissionRelation(rec, user)) || instanceAssetVisible(rec, user.groups);
    if (!allowed) {
      return scopedCaller(user) ? notAvailable(res) : sendError(res, 403, 'FORBIDDEN', 'not yours to review');
    }
    // Once it is published this row is an ordinary catalog asset, so it answers
    // to the ordinary lifecycle gate: a revoked, expired or scheduled asset
    // stops serving HERE too, or a takedown would leave the bytes one URL away
    // for its submitter and for every member who can see it. Only a submission
    // still awaiting its decision skips the gate, and only because it has no
    // lifecycle row yet - it gets one when it goes live.
    if (submissionServable(rec) && (await catalogBytesGate(rec.id, false)).blocked) {
      return sendError(res, 410, 'ASSET_EXPIRED', 'this asset is no longer available');
    }
    const blobId = Object.values(rec.blobs)[0];
    const blob = blobId ? await blobs.get(blobId) : null;
    if (!blob) return sendError(res, 404, 'NOT_FOUND', 'no stored bytes');
    res.writeHead(200, {
      'content-type': blob.stat.contentType,
      ...INERT_BYTES,
      'cache-control': 'private, no-store',
      'content-length': String(blob.stat.size),
    });
    Readable.fromWeb(blob.body as import('node:stream/web').ReadableStream<Uint8Array>).pipe(res);
  });

  // Metadata edit BEFORE approval (plans/31 section 3), the middle affordance
  // of the review queue. A reviewer who would otherwise return a submission
  // over a mistyped name can correct it and publish instead, and a submitter
  // can fix their own while it waits. Two limits keep it from quietly becoming
  // a second asset editor: it touches DESCRIPTIVE metadata only - never the
  // bytes, never exposure, which stays where the submitter set it - and it
  // refuses once the submission has settled, because after that the row is an
  // ordinary catalog asset and belongs to the asset editor plans/31 section 4
  // builds. Every field that moves is audited with its before and after.
  router.add('PATCH', '/api/v1/catalog/submissions/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.read');
    if (!user) return;
    const rec = await store.getInstanceAsset(`${INST_PREFIX}${ctx.params.id as string}`);
    // A partner reads their own pending submission, or a submission in their feed.
    if (scopedCaller(user) && (!rec?.submission || !(rec.submission.state === 'submitted' && rec.submission.by === `user:${user.id}`)
      && !(await feedHolds(user.groups, rec.id)))) return notAvailable(res);
    if (!rec?.submission) return sendError(res, 404, 'NOT_FOUND', 'no such submission');
    if (rec.submission.reviewDigest) return sendError(res, 409, 'REVIEW_PAYLOAD_FROZEN', 'Submit a new request to change reviewed contribution details.');
    if (rec.submission.state !== 'submitted') {
      return sendError(res, 409, 'ALREADY_SETTLED', `this submission is already ${rec.submission.state}`);
    }
    const relation = await submissionRelation(rec, user);
    if (!relation) return sendError(res, 403, 'FORBIDDEN', 'not yours to edit');
    const body = (await readJson(req)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return sendError(res, 400, 'INVALID_INPUT', 'body required');
    // The descriptive rules live in ONE place (catalog/asset-meta.ts) because
    // two surfaces edit exactly these four fields - here, before publication,
    // and the asset editor afterwards (plans/31 section 4). They differ in when
    // they apply and in which keys they allow, never in what a name may be.
    // A template or user tool keeps its kind: retyping one would serve JSON
    // to shells that expect a picture (plan 299).
    const parsed = parseDescriptivePatch(body, rec.entry, rec.submission.data ? ['name', 'description', 'tags'] : ['name', 'type', 'description', 'tags']);
    if (rec.submission.data && body.type !== undefined && body.type !== rec.entry.type) {
      return sendError(res, 400, 'INVALID_INPUT', `a ${rec.submission.data.kind} keeps its type`);
    }
    // A partner kit is made only through its company's kit route (plans/82 M8):
    // nothing becomes one, and one never becomes anything else, by a type edit.
    if (body.type !== undefined && body.type !== rec.entry.type && (body.type === 'partner-kit' || rec.entry.type === 'partner-kit')) {
      return sendError(res, 400, 'INVALID_INPUT', 'a partner kit is saved through its company kit route');
    }
    if ('error' in parsed) return sendError(res, 400, 'INVALID_INPUT', parsed.error);
    const before: Record<string, unknown> = { ...parsed.before };
    const after: Record<string, unknown> = { ...parsed.after };

    // Org-defined fields ride the same overlay a published asset uses, so a
    // reviewer fills the taxonomy in BEFORE publishing and the values are
    // already there the moment the asset reaches the feed - no second edit on
    // the other side of the decision, and no second store to reconcile.
    let meta = await store.getAssetMeta(rec.id);
    if (body.fields !== undefined) {
      if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) {
        return sendError(res, 400, 'INVALID_INPUT', 'fields must be an object of fieldId to value');
      }
      const defs = await store.listCatalogFields();
      const applied = applyFieldPatch(defs, meta?.fields ?? {}, body.fields as Record<string, unknown>);
      if ('errors' in applied) return sendError(res, 400, 'INVALID_FIELDS', applied.errors.join('; '));
      before.fields = servedFields(defs, meta);
      meta = {
        assetId: rec.id, fields: applied.values,
        ...(meta?.extractedText ? { extractedText: meta.extractedText } : {}),
        updatedBy: `user:${user.id}`, updatedAt: new Date().toISOString(),
      };
      after.fields = servedFields(defs, meta);
    }

    // The submitting client attaches the on-device OCR text here, before
    // publication (plans/31 §7): it is the submitter's own reading of their own
    // file, so it rides the review queue's door rather than needing the
    // curation right the live asset editor asks for. Same overlay, whitespace
    // collapsed and capped, folded into search and kept off the feed - and the
    // fields it shares the row with survive an OCR-only edit.
    if (body.extractedText !== undefined) {
      const text = normalizeExtractedText(body.extractedText);
      before.extractedText = meta?.extractedText?.length ?? 0;
      after.extractedText = text?.length ?? 0;
      meta = {
        assetId: rec.id,
        fields: meta?.fields ?? {},
        ...(text ? { extractedText: text } : {}),
        updatedBy: `user:${user.id}`, updatedAt: new Date().toISOString(),
      };
    }
    // The collection this asset joins once it is approved (plan 299). Choosing
    // one is curation of a named set, so it asks the collection right rather
    // than the review right, and only a collection the caller can see is a
    // choice. `null` clears an earlier choice.
    let collectionId = rec.submission.collectionId;
    if (body.collectionId !== undefined) {
      if (!(await requireAction(req, res, 'catalog.collection.manage'))) return;
      if (body.collectionId === null || body.collectionId === '') collectionId = undefined;
      else {
        const wanted = typeof body.collectionId === 'string' ? body.collectionId.trim() : '';
        const collection = wanted ? await store.getCollection(wanted) : null;
        if (!collection || !callerSeesCollection(user, collection)) return sendError(res, 404, 'NOT_FOUND', 'no such collection');
        collectionId = collection.id;
      }
      before.collectionId = rec.submission.collectionId ?? null;
      after.collectionId = collectionId ?? null;
    }
    if (!Object.keys(after).length) return sendError(res, 400, 'INVALID_INPUT', 'nothing to change');
    // The record is read again under the asset's lock, which settlement also
    // holds, and the edit applies to that copy. A decision that published or
    // returned the asset while this request was checked is never written back
    // to `submitted` from the copy read at the start.
    const next = await store.withAssetLock(rec.id, async (): Promise<InstanceAssetRecord | string> => {
      const current = await store.getInstanceAsset(rec.id);
      if (!current?.submission) return 'removed';
      if (current.submission.state !== 'submitted') return current.submission.state;
      const { collectionId: _prior, ...submissionRest } = current.submission;
      const edited: InstanceAssetRecord = {
        ...current, entry: applyDescriptivePatch(current.entry, parsed),
        submission: { ...submissionRest, ...(collectionId ? { collectionId } : {}) },
      };
      await store.putInstanceAsset(edited);
      if ((after.fields !== undefined || after.extractedText !== undefined) && meta) await store.putAssetMeta(meta);
      return edited;
    });
    if (typeof next === 'string') return sendError(res, 409, 'ALREADY_SETTLED', `this submission is already ${next}`);
    await audit(`user:${user.id}`, 'catalog.edit-submission', `catalog:${rec.id}`, { before, after, relation });
      const apr = next.submission?.approvalId ? await store.getApproval(next.submission.approvalId) : null;
      sendJson(res, 200, {
        ok: true,
        submission: {
          ...submissionView(next, await actorsMap(), servedFields(await store.listCatalogFields(), meta)),
          relation,
          ...(apr ? { subjectRevision: currentSubjectRevision(apr), approvalRevision: approvalRevision(apr) } : {}),
        },
      }, { 'cache-control': 'no-store' });
  });

  // Approve or return one submission. Delegates to the approvals engine, so
  // separation of duties and step eligibility are decided in exactly one place;
  // this route only exists so the catalog review queue does not have to send
  // its reviewers to a different screen.
  router.add('POST', '/api/v1/catalog/submissions/:id/act', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const rec = await store.getInstanceAsset(`${INST_PREFIX}${ctx.params.id as string}`);
    // A partner never acts on a submission's review, so nothing about one is said to them.
    if (scopedCaller(user)) return notAvailable(res);
    if (!rec?.submission) return sendError(res, 404, 'NOT_FOUND', 'no such submission');
    if (rec.submission.state !== 'submitted') return sendError(res, 409, 'ALREADY_SETTLED', `this submission is already ${rec.submission.state}`);
    const approvalId = rec.submission.approvalId;
    if (!approvalId) return sendError(res, 409, 'NO_CHAIN', 'this submission is not under review');
    const approval = await store.getApproval(approvalId);
    if (!approval) return sendError(res, 404, 'NOT_FOUND', 'the approval for this submission is gone');
    if (approval.createdBy === user.id) return sendError(res, 403, 'SEPARATION_OF_DUTIES', 'A requester cannot act on their own approval.');
    if (!(await requireAction(req, res, 'approval.act', approvalActResources(approval)))) return;
    const body = (await readJson(req)) as {
      action?: string; comment?: string; subjectRevision?: unknown; approvalRevision?: unknown;
      artifactFingerprint?: string; reviewToken?: string;
    } | null;
    if (body?.action !== 'approve' && body?.action !== 'reject') return sendError(res, 400, 'INVALID_INPUT', 'action must be approve or reject');
    let expectedSubjectRevision: number | undefined;
    if (body.subjectRevision !== undefined) {
      if (typeof body.subjectRevision !== 'number' || !Number.isSafeInteger(body.subjectRevision) || body.subjectRevision < 1) {
        return sendError(res, 400, 'INVALID_INPUT', 'subjectRevision must be a positive integer');
      }
      expectedSubjectRevision = body.subjectRevision;
      if (expectedSubjectRevision !== currentSubjectRevision(approval)) {
        return sendError(res, 409, 'SUBJECT_REVISION_CHANGED', 'A newer revision was submitted. Reopen and inspect the latest version before deciding.');
      }
    }
    if (body.approvalRevision !== undefined) {
      if (typeof body.approvalRevision !== 'number' || !Number.isSafeInteger(body.approvalRevision)) {
        return sendError(res, 400, 'INVALID_INPUT', 'approvalRevision must be an integer');
      }
      if (body.approvalRevision !== approvalRevision(approval)) {
        return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
      }
    }
    if (body.action === 'approve') {
      const hasBeenRevised = currentSubjectRevision(approval) > 1 || (approval.revisions?.length ?? 0) > 1;
      if (hasBeenRevised && expectedSubjectRevision === undefined) {
        return sendError(res, 409, 'SUBJECT_REVISION_CHANGED', 'This request has been revised. Reopen and confirm the current revision before approving.');
      }
      if (approval.exportReview) {
        if (body.artifactFingerprint !== approval.exportReview.fingerprint) {
          return sendError(res, 409, 'ARTIFACT_SUBJECT_CHANGED', 'Reopen this request before you decide.');
        }
        if (approval.exportReview.removedAt) return sendError(res, 410, 'ARTIFACT_REMOVED', 'This request no longer holds its file.');
        if (!checkArtifactReviewToken(body.reviewToken, [secrets.session, secrets.sessionPrevious], approval, user.id)) {
          return sendError(res, 409, 'ARTIFACT_NOT_LOADED', 'Open the file before you approve it.');
        }
      }
    }
    const comment = typeof body.comment === 'string' && body.comment.trim() ? body.comment.slice(0, 2000) : undefined;
    let next: Approval;
    try {
      next = applyAction(approval, { id: user.id, groups: user.groups }, body.action, comment, new Date().toISOString(), {
        ...(expectedSubjectRevision !== undefined ? { expectedSubjectRevision } : {}),
      });
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'INVALID_INPUT';
      return sendError(res, approvalStatus(code), code, (err as Error).message);
    }
    // A reviewer who decided the same submission a moment earlier, here or in
    // the approvals inbox, wins: this decision is not stored and settles nothing.
    const written = await replaceApproval(store, approval, next);
    if (!written) return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
    next = written;
    await audit(`user:${user.id}`, body.action === 'approve' ? 'approval.approve' : 'approval.reject',
      `approval:${next.id}`, { state: next.state, step: approval.stepIndex });
    await retireApprovalNotices(store, next.id, isTerminal(next.state) ? {} : { completedBeforeStep: next.stepIndex, actorId: user.id });
    if (isTerminal(next.state)) await settleAssetSubmission(next, user.id);
    const settled = await store.getInstanceAsset(rec.id);
    sendJson(res, 200, {
      ok: true, assetId: rec.id, state: settled?.submission?.state ?? rec.submission.state,
      approval: serializeApproval(next, user.id, undefined, await actorsMap()),
    }, { 'cache-control': 'no-store' });
  });
  return { submitDeps, settleAssetSubmission };
}
