/** Hidden tags. */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AuditEvent } from '../../audit/chain.ts';
import type { BlobStore } from '../../blobs/types.ts';
import {
  type AssetMetaRecord, type DescriptiveKey, applyDescriptivePatch, applyFieldPatch, descriptiveTouched,
  normalizeExtractedText, parseDescriptivePatch, servedFields,
} from '../../catalog/asset-meta.ts';
import type { Federation } from '../../catalog/federation.ts';
import { INST_PREFIX, type InstanceAssetRecord, submissionServable } from '../../catalog/instance-assets.ts';
import type { AssetIndex } from '../../catalog/lifecycle.ts';
import {
  type CatalogTagRule, type CensusInput, INSTANCE_SCOPE, normalizeHiddenTags, tagCensus, validTagScope,
} from '../../catalog/tag-rules.ts';
import {
  type AssetVersionRecord, applyVersionToRecord, headVersionOf, orphanBlobIds, parseReplacedBy,
} from '../../catalog/versions.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import { createOwnerMarks } from '../../programmes/owner-mark.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface TagRuleRoutesWiring {
  readonly store: Store;
  readonly router: ReturnType<typeof createRouter>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly providersReady: Promise<void>;
  readonly config: InstanceConfig;
  readonly federation: Federation;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly callerSeesAsset: (user: UserRecord, rawId: string) => Promise<boolean>;
  readonly ownerMarks: ReturnType<typeof createOwnerMarks>;
  readonly mayStateMark: (user: UserRecord) => Promise<boolean>;
  readonly assetVersionRows: (rec: InstanceAssetRecord) => Promise<AssetVersionRecord[]>;
  readonly bustInstanceCatalog: () => void;
  readonly blobs: BlobStore;
}

export function registerTagRuleRoutes(wiring: TagRuleRoutesWiring) {
  const { store, router, memberOf, providersReady, config, federation, audit, requireAction, callerSeesAsset, ownerMarks, mayStateMark, assetVersionRows, bustInstanceCatalog, blobs } = wiring;

  // ── hidden tags (plan 299, catalog/tag-rules.ts) ──────────────────────────
  // Hiding the instance-wide list is `policy.edit`, the gate the field
  // definitions use, because it is how the org's taxonomy reads. One
  // provider's list is `catalog.provider.manage`, the gate the rest of that
  // provider's mapping already has. Either right opens the census.
  const tagRightsOf = async (user: UserRecord): Promise<{ instance: boolean; providers: boolean }> => {
    const grants = await store.listGrants();
    const pctx = { userId: user.id, groups: user.groups, role: user.role as Role };
    return {
      instance: evaluate(pctx, 'policy.edit', ['*'], grants),
      providers: evaluate(pctx, 'catalog.provider.manage', ['*'], grants),
    };
  };

  /**
   * Every label the catalog carries, counted per source and UNHIDDEN, with the
   * rules that hide each one right now. `?provider=<id>` narrows the census to
   * one provider's entries. Counts come from what is already held - the pack
   * index, live instance assets and each provider's last synced fragment - so
   * reading the census never calls a provider.
   */
  router.add('GET', '/api/v1/catalog/tags', async (req, res, ctx) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const rights = await tagRightsOf(user);
    if (!rights.instance && !rights.providers) return sendError(res, 403, 'FORBIDDEN', 'hiding tags needs policy.edit or catalog.provider.manage');
    await providersReady;
    const only = (ctx.url.searchParams.get('provider') ?? '').trim();
    const providers = await store.listProviders({ includeFragment: false });
    if (only && !providers.some((p) => p.id === only)) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    const inputs: CensusInput[] = [];
    if (!only) {
      try {
        const pack = JSON.parse(await readFile(join(config.instance.pack, 'catalog', 'assets', 'index.json'), 'utf8')) as AssetIndex;
        inputs.push({ source: 'pack', entries: pack.assets ?? [] });
      } catch { /* a federated-only instance has no pack index */ }
      const records = (await store.listInstanceAssets()).filter((r) => (r.exited || !r.origin) && submissionServable(r));
      inputs.push({ source: 'instance', entries: records.map((r) => r.entry) });
    }
    for (const { rec, fragment } of await federation.fragments()) {
      if (!only || rec.id === only) inputs.push({ source: rec.id, entries: fragment.assets });
    }
    const rules = await store.listCatalogTagRules();
    const rows = tagCensus(inputs, rules, providers);
    const LIMIT = 5000;
    sendJson(res, 200, {
      rules,
      providers: providers.map((p) => ({
        id: p.id, label: p.label, managedBy: p.managedBy, enabled: p.enabled,
        assetCount: p.state.assetCount,
        declared: Array.isArray(p.mapping.hiddenTags) ? p.mapping.hiddenTags : [],
      })),
      canEdit: rights,
      total: rows.length,
      tags: rows.slice(0, LIMIT),
      ...(rows.length > LIMIT ? { truncated: true } : {}),
    }, { 'cache-control': 'private, no-store' });
  });

  /**
   * Change one scope's hidden list. `hidden` replaces it; `hide` and `show`
   * edit it, which is what the console's per-row toggles and bulk buttons
   * send so two admins working the same list do not overwrite each other.
   * `show` removes a pattern spelled the same way, without regard to case.
   * Takes effect on the next index read: the rules are applied when the
   * index is served, so nothing re-syncs.
   */
  router.add('PUT', '/api/v1/catalog/tags/rules', async (req, res) => {
    const user = await memberOf(req);
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const body = (await readJson(req)) as Record<string, unknown> | null;
    const scope = typeof body?.scope === 'string' ? body.scope.trim() : '';
    if (!validTagScope(scope)) return sendError(res, 400, 'INVALID_INPUT', 'scope must be * or provider:<id>');
    const rights = await tagRightsOf(user);
    if (scope === INSTANCE_SCOPE ? !rights.instance : !rights.providers) {
      return sendError(res, 403, 'FORBIDDEN', scope === INSTANCE_SCOPE ? 'needs policy.edit' : 'needs catalog.provider.manage');
    }
    await providersReady;
    if (scope !== INSTANCE_SCOPE && !(await store.getProvider(scope.slice('provider:'.length)))) {
      return sendError(res, 404, 'NOT_FOUND', 'no such provider');
    }
    const before = (await store.listCatalogTagRules()).find((r) => r.scope === scope) ?? null;
    let wanted: unknown;
    if (body?.hidden !== undefined) {
      if (body.hide !== undefined || body.show !== undefined) return sendError(res, 400, 'INVALID_INPUT', 'send hidden, or hide and show, not both');
      wanted = body.hidden;
    } else {
      const hide = body?.hide ?? [];
      const show = body?.show ?? [];
      if (!Array.isArray(hide) || !Array.isArray(show)) return sendError(res, 400, 'INVALID_INPUT', 'hide and show must be lists of tags');
      if (!hide.length && !show.length) return sendError(res, 400, 'INVALID_INPUT', 'nothing to change');
      const drop = new Set(show.filter((t): t is string => typeof t === 'string').map((t) => t.trim().toLowerCase()));
      wanted = [...(before?.hidden ?? []).filter((t) => !drop.has(t.toLowerCase())), ...hide];
    }
    const hidden = normalizeHiddenTags(wanted);
    if ('error' in hidden) return sendError(res, 400, 'INVALID_INPUT', hidden.error);
    const next: CatalogTagRule = { scope, hidden, updatedBy: `user:${user.id}`, updatedAt: new Date().toISOString() };
    if (hidden.length) await store.putCatalogTagRule(next);
    else await store.deleteCatalogTagRule(scope);
    await audit(`user:${user.id}`, 'catalog.tags.update', `catalog-tags:${scope}`, {
      before: before?.hidden ?? [], after: hidden,
    });
    sendJson(res, 200, { ok: true, rule: hidden.length ? next : { scope, hidden: [] } }, { 'cache-control': 'no-store' });
  });

  /**
   * Edit one asset's metadata: `PUT /api/v1/catalog/assets/<id>/meta`.
   *
   * The id carries slashes ('lolly/tokens/demo'), so it rides the trailing
   * wildcard with '/meta' as its last segment, the same shape the inspect and
   * lifecycle routes use.
   *
   * Two halves with different reach, and the asymmetry is the design:
   *   - `fields` (the org's own taxonomy) applies to ANY asset this caller can
   *     see, because the overlay is keyed by id and needs nothing from the
   *     record;
   *   - `name` / `description` / `tags` apply to `inst/*` only, and write
   *     through to the instance-asset record where the submit pipeline already
   *     keeps them. A federated asset keeps the upstream name: this instance
   *     does not own that record, and quietly shadowing a DAM's own title would
   *     make the two disagree with no way to tell which was authored here.
   *   - `replacedBy` (plans/31 §6) applies to any asset too, for the same
   *     reason `fields` does: it names a SUCCESSOR id, and a pack or federated
   *     asset can be retired in favour of a newer one just as an instance asset
   *     can.
   *
   * Exposure is `callerSeesAsset` - the same question link minting asks - so
   * nobody edits an asset they cannot see, and a submission still under review
   * is not editable here at all (it is not visible yet; its own PATCH is the
   * door, plans/31 section 3). Every change is audited with before and after.
   */
  router.add('PUT', '/api/v1/catalog/assets/*', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.edit');
    if (!user) return;
    const rest = (ctx.params['*'] ?? '').trim();
    const isHeadOp = rest.endsWith('/head');
    if (!rest.endsWith('/meta') && !isHeadOp) return sendError(res, 404, 'NOT_FOUND', 'no such route');
    const id = rest.slice(0, -(isHeadOp ? '/head' : '/meta').length);
    if (!id || id.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(id)) {
      return sendError(res, 400, 'INVALID_INPUT', 'bad asset id');
    }
    await providersReady;
    // A partner kit (plans/82 M8) changes only through its company's kit route,
    // which audits the revision and holds a change when the kit's review switch is on.
    if (id.startsWith(INST_PREFIX) && (await store.getInstanceAsset(id))?.entry.type === 'partner-kit') {
      return sendError(res, 409, 'PARTNER_KIT', 'a partner kit changes through its company kit route');
    }
    // ROLLBACK (plans/31 §6): point the head at a version that already exists.
    // Nothing is copied and nothing is deleted - the version that was head
    // stays in the history, so a rollback is itself reversible. It is a
    // curation act on bytes that are already in the catalog, which is why it
    // rides `catalog.edit` beside the metadata editor rather than the
    // contribution right.
    if (isHeadOp) {
      if (!(await callerSeesAsset(user, id))) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
      if (!id.startsWith(INST_PREFIX) || !(await store.getInstanceAsset(id))) return sendError(res, 400, 'INVALID_INPUT', 'only an instance-owned asset has versions');
      // A file carrying the workspace's own mark changes head only for someone who may withdraw it.
      if (await ownerMarks.markOn(id) && !(await mayStateMark(user))) {
        return sendError(res, 403, 'FORBIDDEN', 'this file carries the workspace\'s own mark: a rollback needs catalog.edit');
      }
      const body = (await readJson(req)) as { version?: unknown } | null;
      const wanted = Number((body ?? {}).version);
      if (!Number.isInteger(wanted) || wanted < 1) return sendError(res, 400, 'INVALID_INPUT', 'version must be a version number');
      // The head moves under the asset's lock, with the mark checked against it there.
      const done = await store.withAssetLock(id, async () => {
      // Asked again here: a mark stated since the check above binds this rollback too.
      if (await ownerMarks.markOn(id) && !(await mayStateMark(user))) {
        return sendError(res, 403, 'FORBIDDEN', 'this file carries the workspace\'s own mark: a rollback needs catalog.edit');
      }
      const rec = (await store.getInstanceAsset(id))!;
      const rows = await assetVersionRows(rec);
      const row = rows.find((r) => r.version === wanted);
      if (!row) return sendError(res, 404, 'NOT_FOUND', `no version ${wanted} of this asset`);
      const from = headVersionOf(rec);
      if (from === wanted) {
        return sendJson(res, 200, { ok: true, id, version: wanted, changed: false }, { 'cache-control': 'no-store' });
      }
      await store.putInstanceAsset(applyVersionToRecord(rec, row));
      // A rollback is a head change too: the workspace's own mark answers to the head it restored.
      await ownerMarks.recheckLocked(user, id);
      await audit(`user:${user.id}`, 'catalog.rollback', `catalog:${id}`, { before: { version: from }, after: { version: wanted } });
      return from;
      });
      if (typeof done !== 'number') return;
      const from = done;
      // The bytes behind a stable id just changed, so every cached render that
      // could have consumed them has to miss (plans/31 §6).
      bustInstanceCatalog();
      return sendJson(res, 200, { ok: true, id, version: wanted, changed: true, previous: from }, { 'cache-control': 'no-store' });
    }
    if (!(await callerSeesAsset(user, id))) return sendError(res, 404, 'NOT_FOUND', 'no such asset');

    const body = (await readJson(req)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return sendError(res, 400, 'INVALID_INPUT', 'body required');

    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const defs = await store.listCatalogFields();

    // BOTH halves are parsed and validated before EITHER is written: an edit
    // that touches the name and a bad field value must refuse whole, or a
    // refusal would still have moved half of what it refused.

    // The descriptive half, bound for the instance-asset record.
    const instAsset = id.startsWith(INST_PREFIX) ? await store.getInstanceAsset(id) : null;
    const wantsDescriptive = (['name', 'description', 'tags'] as const).some((k) => body[k] !== undefined);
    if (wantsDescriptive && !instAsset) {
      return sendError(res, 400, 'INVALID_INPUT',
        'only an instance-owned asset carries an editable name, description and tags; a federated or pack asset takes org-defined fields only');
    }
    const allowed: DescriptiveKey[] = ['name', 'description', 'tags'];
    const parsed = instAsset && wantsDescriptive ? parseDescriptivePatch(body, instAsset.entry, allowed) : null;
    if (parsed && 'error' in parsed) return sendError(res, 400, 'INVALID_INPUT', parsed.error);

    // The org-defined half, bound for the overlay.
    const stored = await store.getAssetMeta(id);
    let meta: AssetMetaRecord | null = stored;
    if (body.fields !== undefined) {
      if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) {
        return sendError(res, 400, 'INVALID_INPUT', 'fields must be an object of fieldId to value');
      }
      const applied = applyFieldPatch(defs, stored?.fields ?? {}, body.fields as Record<string, unknown>);
      if ('errors' in applied) return sendError(res, 400, 'INVALID_FIELDS', applied.errors.join('; '));
      meta = {
        assetId: id, fields: applied.values,
        ...(stored?.replacedBy ? { replacedBy: stored.replacedBy } : {}),
        ...(stored?.extractedText ? { extractedText: stored.extractedText, ...(stored.extractedTextSource ? { extractedTextSource: stored.extractedTextSource } : {}) } : {}),
        updatedBy: `user:${user.id}`, updatedAt: new Date().toISOString(),
      };
      before.fields = servedFields(defs, stored);
      after.fields = servedFields(defs, meta);
    }

    // Supersession (plans/31 §6): retire this asset in favour of another id.
    // The successor must be one this caller can SEE, for the reason a
    // collection may only hold visible members - a pointer at an id they were
    // never shown is a way to have the catalog name it for them. A cleared
    // value ('' or null) removes the pointer; the asset itself is untouched
    // either way, because supersession is advice to consumers and never a
    // takedown (that is what lifecycle is for, and the two compose).
    if (body.replacedBy !== undefined) {
      const parsedReplacement = parseReplacedBy(body.replacedBy, id);
      if ('error' in parsedReplacement) return sendError(res, 400, 'INVALID_INPUT', parsedReplacement.error);
      const successor = parsedReplacement.value;
      if (successor && !(await callerSeesAsset(user, successor))) {
        return sendError(res, 400, 'INVALID_INPUT', `you cannot see ${successor} - an asset can only be replaced by one you can see`);
      }
      const base = meta ?? stored;
      before.replacedBy = stored?.replacedBy ?? null;
      after.replacedBy = successor;
      meta = {
        assetId: id,
        fields: base?.fields ?? {},
        ...(successor ? { replacedBy: successor } : {}),
        ...(base?.extractedText ? { extractedText: base.extractedText, ...(base.extractedTextSource ? { extractedTextSource: base.extractedTextSource } : {}) } : {}),
        updatedBy: `user:${user.id}`,
        updatedAt: new Date().toISOString(),
      };
    }

    // On-device OCR text (plans/31 §7): the submitting or curating client posts
    // the words on the asset so search can find it by them; the server never
    // runs a model. It rides the same overlay as fields and supersession, so a
    // pack or federated asset (which owns no record here) gets it too. The audit
    // records the LENGTH that moved, never the text - the words are search
    // input, not something the audit trail needs to carry. A cleared value ('',
    // null, or whitespace that collapses to nothing) removes it.
    if (body.extractedText !== undefined) {
      const text = normalizeExtractedText(body.extractedText);
      const base = meta ?? stored;
      before.extractedText = stored?.extractedText?.length ?? 0;
      after.extractedText = text?.length ?? 0;
      meta = {
        assetId: id,
        fields: base?.fields ?? {},
        ...(base?.replacedBy ? { replacedBy: base.replacedBy } : {}),
        ...(text ? { extractedText: text } : {}),
        updatedBy: `user:${user.id}`,
        updatedAt: new Date().toISOString(),
      };
    }
    if (parsed && !('error' in parsed) && descriptiveTouched(parsed)) {
      Object.assign(before, parsed.before);
      Object.assign(after, parsed.after);
    }
    if (!Object.keys(after).length) return sendError(res, 400, 'INVALID_INPUT', 'nothing to change');

    let name = instAsset?.entry.name;
    const writeAndAudit = async (): Promise<void> => {
      if (instAsset && parsed && !('error' in parsed) && descriptiveTouched(parsed)) {
        // A fresh read under the asset's lock, so a version committing meanwhile
        // keeps its head (programmes/owner-mark.ts).
        const current = (await store.getInstanceAsset(instAsset.id)) ?? instAsset;
        const entry = applyDescriptivePatch(current.entry, parsed);
        await store.putInstanceAsset({ ...current, entry });
        name = entry.name;
      }
      if (meta && meta !== stored) await store.putAssetMeta(meta);
      await audit(`user:${user.id}`, 'catalog.edit', `catalog:${id}`, { before, after });
    };
    // An instance asset's write and its audit happen under the asset's lock.
    if (instAsset) await store.withAssetLock(instAsset.id, writeAndAudit);
    else await writeAndAudit();
    sendJson(res, 200, {
      ok: true,
      id,
      ...(instAsset ? { name } : {}),
      fields: servedFields(defs, meta),
      ...(meta?.replacedBy ? { replacedBy: meta.replacedBy } : {}),
      // The char count, never the text: the client learns what it stored
      // without the response echoing back a page of OCR it just sent.
      ...(meta?.extractedText ? { extractedTextChars: meta.extractedText.length } : {}),
    }, { 'cache-control': 'no-store' });
  });

  /**
   * Delete one stored version: `DELETE /api/v1/catalog/assets/<id>/versions/<n>`.
   *
   * Two refusals do the work. The HEAD cannot be deleted - those are the bytes
   * the asset is serving, and rolling back first is the honest way to retire
   * them - and a HELD asset refuses entirely with `409 ASSET_HELD`, the same
   * answer a hold gives revocation, because a hold in this codebase only ever
   * preserves availability (plans/27 §3, plans/31 §6). Version numbers are
   * never reused afterwards.
   */
  router.add('DELETE', '/api/v1/catalog/assets/*', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.edit');
    if (!user) return;
    const match = /^(.+)\/versions\/(\d+)$/.exec((ctx.params['*'] ?? '').trim());
    if (!match) return sendError(res, 404, 'NOT_FOUND', 'no such route');
    const [, id, num] = match as unknown as [string, string, string];
    if (id.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(id)) {
      return sendError(res, 400, 'INVALID_INPUT', 'bad asset id');
    }
    await providersReady;
    if (!(await callerSeesAsset(user, id))) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
    const rec = id.startsWith(INST_PREFIX) ? await store.getInstanceAsset(id) : null;
    if (!rec) return sendError(res, 400, 'INVALID_INPUT', 'only an instance-owned asset has versions');
    const version = Number(num);
    if (version === headVersionOf(rec)) {
      return sendError(res, 409, 'VERSION_IS_HEAD', 'this is the version the asset serves; roll back to another one first');
    }
    const hold = (await store.getLifecycle(id))?.hold;
    if (hold) {
      return sendError(res, 409, 'ASSET_HELD',
        hold.note ? `this asset is on hold: ${hold.note}` : 'this asset is on hold; release the hold before deleting any of its versions');
    }
    const rows = await store.listAssetVersions(id);
    const row = rows.find((r) => r.version === version);
    if (!row) return sendError(res, 404, 'NOT_FOUND', `no version ${version} of this asset`);
    await store.deleteAssetVersion(id, version);
    for (const blobId of orphanBlobIds([row], rows.filter((r) => r.version !== version))) await blobs.delete(blobId);
    await audit(`user:${user.id}`, 'catalog.version.delete', `catalog:${id}`, { version, at: row.at, by: row.by });
    sendJson(res, 200, { ok: true, id, version }, { 'cache-control': 'no-store' });
  });
}
