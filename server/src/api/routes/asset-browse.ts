/** Collection links, asset browse and the workspace's own metadata fields. */
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isEligible } from '../../approvals/engine.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { createBrandChrome } from '../../brand/chrome.ts';
import type { BrandService } from '../../brand/service.ts';
import { browseAssets, normalisedQuery, parseBrowseQuery } from '../../catalog/asset-browse.ts';
import {
  type AssetMetaRecord, MAX_EXTRACTED_TEXT, normalizeCatalogField, normalizeExtractedText, servedFields,
} from '../../catalog/asset-meta.ts';
import type { CollectionRecord } from '../../catalog/collections.ts';
import type { Federation } from '../../catalog/federation.ts';
import { INST_PREFIX, type InstanceAssetRecord, materializedIdFor } from '../../catalog/instance-assets.ts';
import { type AssetIndexEntry, type LifecycleRow, assetState, combinedState } from '../../catalog/lifecycle.ts';
import { EXT_PREFIX, type ProviderRecord } from '../../catalog/providers/types.ts';
import { loadRightsEngine } from '../../catalog/rights.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import type { SourceReviewSubject } from '../../catalog/source-review.ts';
import { visibleSourceStatuses } from '../../catalog/source-status.ts';
import { textIndexFiles, textIndexRevision, textIndexView } from '../../catalog/text-index.ts';
import { type AssetVersionRecord, headVersionOf, versionView } from '../../catalog/versions.ts';
import { type InstanceConfig, linkKeys } from '../../config/instance.ts';
import { type Principal, guestActor } from '../../iam/sessions.ts';
import { sha256Hex } from '../../lib/crypto.ts';
import {
  type CollectionPageItem, accentFromTokens, collectionPageHtml, isPreviewableFormat,
} from '../../links/collection-page.ts';
import { collectionCredits, pageCreditLine } from '../../links/credits.ts';
import type { LinkRecord } from '../../links/sign.ts';
import { ZipBuilder, safeEntryName } from '../../links/zip.ts';
import { effectivePartner } from '../../programmes/hold.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import { currentView } from '../../rbac/view-context.ts';
import { renderReader } from '../../render/read-ticket.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import type { LinkRightsGate, LinkedSource } from './asset-links.ts';
import { serializeApproval } from '../app-support.ts';

export type ServableSource = Exclude<LinkedSource, { kind: 'refused' }>;

export interface ResolvedMember { assetId: string; source: ServableSource; size?: number }

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface AssetBrowseRoutesWiring {
  readonly resolveLinkedSource: (rawId: string, wanted?: string) => Promise<LinkedSource>;
  readonly blobs: BlobStore;
  readonly entriesSeenBy: (groups: string[]) => Promise<Map<string, AssetIndexEntry>>;
  readonly store: Store;
  readonly programmeMakerStillSees: (link: LinkRecord, check: (maker: UserRecord) => Promise<boolean>) => Promise<boolean>;
  readonly callerSeesCollection: (user: { groups: string[]; role?: string; }, collection: CollectionRecord) => boolean;
  readonly linkRightsGate: (link: LinkRecord) => Promise<LinkRightsGate | null>;
  readonly reviewedAssetAllowsLink: (link: LinkRecord, id: string) => Promise<boolean>;
  readonly streamLinkedSource: (req: IncomingMessage, res: ServerResponse, source: LinkedSource, attach: boolean, restricted?: boolean) => Promise<void>;
  readonly safeFilename: (raw: string) => string;
  readonly readLinkedSource: (source: LinkedSource) => Promise<Buffer | null>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly config: InstanceConfig;
  readonly router: ReturnType<typeof createRouter>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly brand: BrandService;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly principalOf: (req: IncomingMessage) => Promise<Principal | null>;
  readonly providersReady: Promise<void>;
  readonly servedIndex: ServedIndexer;
  readonly providerVisibleTo: (rec: ProviderRecord, groups: string[]) => boolean;
  readonly federation: Federation;
  readonly etagMatches: (req: IncomingMessage, etag: string) => boolean;
  readonly scopedCaller: (user: { groups: string[]; role?: string; } | null | undefined) => boolean;
  readonly callerSeesAsset: (user: UserRecord, rawId: string) => Promise<boolean>;
  readonly notAvailable: (res: ServerResponse) => void;
  readonly assetVersionRows: (rec: InstanceAssetRecord) => Promise<AssetVersionRecord[]>;
  readonly versionsAllowedFor: (user: UserRecord | null | undefined, id: string) => Promise<((row: AssetVersionRecord) => boolean) | null>;
  readonly seesSourceReview: (user: UserRecord, subject: SourceReviewSubject) => Promise<boolean>;
  readonly instanceAssetReadable: (user: UserRecord | null | undefined, rec: InstanceAssetRecord) => Promise<boolean>;
  readonly loadAssetIndexById: (pack: string) => Promise<Map<string, AssetIndexEntry>>;
  readonly feedReplacement: (entry: unknown) => { replacedBy?: string; };
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly brandChrome: ReturnType<typeof createBrandChrome>;
  readonly brandFontFile: () => Promise<{ family: string; file: string; } | null>;
}

export function registerAssetBrowseRoutes(wiring: AssetBrowseRoutesWiring) {
  const { resolveLinkedSource, blobs, entriesSeenBy, store, programmeMakerStillSees, callerSeesCollection, linkRightsGate, reviewedAssetAllowsLink, streamLinkedSource, safeFilename, readLinkedSource, audit, config, router, memberOf, brand, linkVerify, principalOf, providersReady, servedIndex, providerVisibleTo, federation, etagMatches, scopedCaller, callerSeesAsset, notAvailable, assetVersionRows, versionsAllowedFor, seesSourceReview, instanceAssetReadable, loadAssetIndexById, feedReplacement, requireAction } = wiring;

  // ── collection links: a listing page and a zip (plans/31 §5) ──────────────
  // The boundary, restated where it is enforced rather than only where it is
  // described: everything below addresses `rec.members` and nothing else. There
  // is no search, no paging past the set, no self-registration, and no route
  // out of this collection into the rest of the catalog. A bearer holding this
  // signature reaches exactly the assets the curator listed, each one re-gated
  // on lifecycle at the moment it is served.

  /** How much a single zip-all may weigh. Classic ZIP (no ZIP64) tops out at
   *  4 GiB; this sits well under it, and a curated set that genuinely exceeds
   *  2 GiB is a bulk export, which is a different conversation from a link you
   *  send someone. Refused BEFORE any byte of the archive is written, so a
   *  bearer never receives a silently short zip. */
  const COLLECTION_ZIP_MAX_BYTES = 2 * 1024 * 1024 * 1024;

  /** Resolve every member of a collection through the shared gate, once, and
   *  keep what is servable. `withheld` is the count of members lifecycle (or a
   *  vanished record) refused - reported to the bearer as a number and never as
   *  a list, because naming an asset they may not have would be a reach past
   *  the set. */
  const resolveCollectionMembers = async (
    rec: CollectionRecord, gate: LinkRightsGate | null = null,
  ): Promise<{ members: ResolvedMember[]; withheld: number }> => {
    const members: ResolvedMember[] = [];
    let withheld = 0;
    for (const assetId of rec.members) {
      // A file the licence gate holds is left out and not counted (plans/82 M4).
      if (gate && !gate(assetId).serve) continue;
      const source = await resolveLinkedSource(assetId);
      if (source.kind === 'refused') {
        withheld++;
        continue;
      }
      let size = source.kind === 'blob' ? (await blobs.head(source.blobId))?.size : source.size;
      if (size === undefined && source.kind === 'file') {
        size = await stat(source.absPath).then((s) => s.size).catch(() => undefined);
      }
      members.push({ assetId, source, ...(size !== undefined ? { size } : {}) });
    }
    return { members, withheld };
  };

  /** Human byte size for the listing page - the console's own rounding, in one
   *  line, because the page ships no script and no shared bundle. */
  const sizeText = (bytes: number | undefined): string | undefined => {
    if (bytes === undefined || !Number.isFinite(bytes)) return undefined;
    const units = ['B', 'KB', 'MB', 'GB'];
    let n = bytes;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    return `${i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
  };

  /** The pack's brand chrome for the bearer page: the same unauthenticated
   *  logo/font/token sources the sign-in gate inherits, resolved server-side so
   *  the page needs no script and makes no request off this origin. */
  const bearerBrand = async (): Promise<Parameters<typeof collectionPageHtml>[0]['brand']> => {
    const chrome = await wiring.brandChrome.public();
    const accent = chrome ? accentFromTokens(chrome.tokens) : undefined;
    const font = await wiring.brandFontFile();
    return {
      ...(chrome?.logos.light ? { logoLight: chrome.logos.light } : {}),
      ...(chrome?.logos.dark ? { logoDark: chrome.logos.dark } : {}),
      ...(accent ? { accent } : {}),
      ...(font ? { fontFamily: font.family, fontUrl: `/api/brand/font/${font.file}` } : {}),
    };
  };

  /** Each catalog entry a link names, as the link's maker sees it: the
   *  licence and credit a collection ZIP's credits print come from here. */
  const linkMakerEntries = async (link: LinkRecord): Promise<Map<string, AssetIndexEntry>> =>
    entriesSeenBy((await effectivePartner(store, await store.getUser(link.createdBy)))?.groups ?? []);

  const serveLinkedCollection = async (
    req: IncomingMessage, res: ServerResponse, link: LinkRecord, url: URL,
  ): Promise<void> => {
    const rec = await store.getCollection(link.target.collectionId ?? '');
    if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such collection');
    if (!await programmeMakerStillSees(link, async (maker) => callerSeesCollection(maker, rec))) {
      return sendError(res, 410, 'LINK_MAKER_NO_ACCESS', 'the person who made this link no longer has this collection');
    }

    // One member's bytes, addressed from the page. The membership check is the
    // boundary: an id the collection does not name is a 404 here even though
    // the signature is perfectly valid, so the link can never be walked into a
    // general-purpose asset fetcher.
    const wantAsset = url.searchParams.get('asset');
    if (wantAsset !== null) {
      if (!rec.members.includes(wantAsset)) {
        return sendError(res, 404, 'NOT_IN_COLLECTION', 'this link reaches this collection only');
      }
      const gate = await linkRightsGate(link);
      if (gate && !gate(wantAsset).serve) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
      if (!await reviewedAssetAllowsLink(link, wantAsset)) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
      const source = await resolveLinkedSource(wantAsset);
      return streamLinkedSource(req, res, source, url.searchParams.get('dl') === '1' || link.kind === 'download', link.target.audience?.mode === 'restricted' || !!link.pwHash);
    }

    const gate = await linkRightsGate(link);
    const approvedMembers: string[] = [];
    for (const id of rec.members) if (await reviewedAssetAllowsLink(link, id)) approvedMembers.push(id);
    const { members, withheld: previousWithheld } = await resolveCollectionMembers({ ...rec, members: approvedMembers }, gate);
    const withheld = previousWithheld + rec.members.length - approvedMembers.length;

    // A `download` link IS the zip; a `share` link offers it from its page.
    if (link.kind === 'download' || url.searchParams.get('zip') === '1') {
      const known = members.reduce((sum, m) => sum + (m.size ?? 0), 0);
      if (known > COLLECTION_ZIP_MAX_BYTES) {
        return sendError(res, 413, 'COLLECTION_TOO_LARGE',
          'this collection is too large to zip; download the assets individually');
      }
      const zip = new ZipBuilder();
      // Members keep exactly the names they had before credits existed; the
      // credits companion takes the next free name on a clash, such as
      // "CREDITS (2).txt" (plans/82 M4, Andy 2026-11-07).
      const used = new Set<string>();
      const named = members.map((member) => ({ member, path: safeEntryName(member.source.filename, used) }));
      const [engine, entries] = await Promise.all([loadRightsEngine(), linkMakerEntries(link)]);
      const credits = collectionCredits(engine, named.map(({ member, path }) => {
        const entry = entries.get(member.assetId);
        return { id: member.assetId, path, fallbackLabel: member.source.filename, ...(entry ? { entry } : {}), ...(gate?.(member.assetId).byChoice ? { includedByChoice: true } : {}) };
      }));
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${safeFilename(rec.name)}.zip"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      });
      const companion = credits.files.map((file) => ({ ...file, name: safeEntryName(file.name, used) }));
      // Written first, so a download cut short still holds them.
      for (const file of companion) res.write(zip.add(file.name, file.bytes));
      let written = 0;
      for (const { member, path } of named) {
        const bytes = await readLinkedSource(member.source);
        if (!bytes) continue;
        res.write(zip.add(path, bytes));
        written++;
      }
      res.end(zip.end());
      // The archive streamed, so nothing read it back: the companion is
      // recorded as written, never as included.
      await audit(guestActor(link.id), 'catalog.collection.download', `collection:${rec.id}`, {
        linkId: link.id, entries: written, withheld,
        ...(companion.length ? { credits: { state: 'written', files: Object.fromEntries(companion.map((f) => [f.name, f.sha256])) } } : {}),
      });
      return;
    }

    // The credit each file's licence asks for, read as the link's maker sees the file (plans/82 M4).
    const [pageEngine, pageEntries] = await Promise.all([loadRightsEngine(), linkMakerEntries(link)]);
    const items: CollectionPageItem[] = members.map((m) => {
      const source = m.source;
      const entry = pageEntries.get(m.assetId);
      const credit = entry ? pageCreditLine(pageEngine, entry) : null;
      // No password rides in these addresses: a password link's cookie,
      // scoped to this link's path, opens each item and the zip.
      const base = `/l/${link.id}?s=${encodeURIComponent(url.searchParams.get('s') ?? '')}`;
      const asset = `&asset=${encodeURIComponent(m.assetId)}`;
      return {
        assetId: m.assetId,
        name: source.filename,
        format: source.format,
        ...(sizeText(m.size) ? { sizeText: sizeText(m.size) as string } : {}),
        ...(isPreviewableFormat(source.format) ? { previewHref: `${base}${asset}` } : {}),
        downloadHref: `${base}${asset}&dl=1`,
        ...(credit ? { credit } : {}),
      };
    });
    const s = encodeURIComponent(url.searchParams.get('s') ?? '');
    const html = collectionPageHtml({
      instanceName: config.instance.name,
      name: rec.name,
      ...(rec.description ? { description: rec.description } : {}),
      items,
      withheld,
      zipHref: `/l/${link.id}?s=${s}&zip=1`,
      expiresAt: new Date(link.exp * 1000).toISOString().slice(0, 10),
      brand: await bearerBrand(),
    });
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // The page is our own markup and ships no script. Locking it down to
      // same-origin images and inline style is what keeps a bearer surface from
      // becoming a place anything else can be loaded from.
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; font-src 'self'; form-action 'none'; frame-ancestors 'none'",
    });
    res.end(html);
  };

  // Whether an asset's bytes are durable locally. Pack + inst assets are already
  // local; a federated ext/* asset is pinned only once its bytes have been
  // materialized into the instance's own store (hold-implies-pin, plans/27 §3, §5).
  const isPinned = async (assetId: string): Promise<boolean> => {
    if (!assetId.startsWith(EXT_PREFIX)) return true;
    const parts = assetId.split('/'); // ext/<provider>/<remoteId>
    if (parts.length < 3) return false;
    return Boolean(await store.getInstanceAsset(materializedIdFor(parts[1] as string, parts[2] as string)));
  };
  const lifecycleView = async (r: LifecycleRow, now: number): Promise<Record<string, unknown>> => ({
    ...r,
    state: assetState(r, now),
    ...(r.hold ? { pinned: await isPinned(r.assetId) } : {}),
  });

  // ── catalog inspect: full metadata for one asset (member-readable) ────────
  // Metadata only - never bytes; the console links to the existing gated
  // /catalog/ preview path for the thumbnail. Merges the pack index entry with
  // the asset's lifecycle row + resolved state. 404 when the id is in neither.
  // The id carries slashes (e.g. 'lolly/tokens/demo'), so it rides the trailing
  // wildcard, same as the lifecycle admin route.
  // ── paged asset browse (catalog/asset-browse.ts) ──────────────────────────
  // One page of the caller's feed at a time, filtered and faceted, for a
  // client that should not mirror a DAM-sized catalog. Registered before the
  // inspect wildcard below, which would otherwise match the bare path.
  router.add('GET', '/api/v1/catalog/assets', async (req, res, ctx) => {
    const user = await memberOf(req) ?? renderReader(req, brand.current()!.revision, linkVerify);
    const p = await principalOf(req);
    if (config.policy.defaultAccessMode === 'gated' && !user && p?.kind !== 'guest') {
      return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    }
    const query = parseBrowseQuery(ctx.url.searchParams);
    if ('error' in query) return sendError(res, 400, 'INVALID_INPUT', query.error);
    await providersReady;
    const served = await servedIndex.forCaller({ groups: user?.groups ?? [], background: true });
    const represented = new Set(served.providers.map(provider => provider.id));
    // In a view as a partner, a source is listed only when the admin behind the view
    // sees it too (rbac/view-context.ts), pending ones included.
    const viewer = currentView()?.viewer;
    const seesSource = (rec: ProviderRecord, groups: string[]): boolean => providerVisibleTo(rec, groups) && (!viewer || providerVisibleTo(rec, viewer.groups));
    const sourceStatuses = visibleSourceStatuses(await store.listProviders({ includeFragment: false }), await federation.fragments({ background: true }), user?.groups ?? [], new Set((served.index.assets ?? []).map(a => a.id)), seesSource)
      .map(source => !represented.has(source.id) && source.status === 'current' ? { ...source, status: 'pending', count: undefined } : source);
    const sources = query.source ? sourceStatuses.filter(source => source.id === query.source) : sourceStatuses;
    const complete = sources.every(source => source.status === 'current' && !source.truncated && !source.incomplete);
    const etag = `"b${sha256Hex(`${served.version}\n${normalisedQuery(query)}\n${JSON.stringify(sources)}`).slice(0, 32)}"`;
    if (etagMatches(req, etag)) {
      res.writeHead(304, { etag, 'cache-control': 'private, no-cache' });
      res.end();
      return;
    }
    const metaById = query.q ? new Map((await store.listAssetMeta()).map((m) => [m.assetId, m])) : new Map();
    sendJson(res, 200, { ...browseAssets(served, query, metaById), sources, complete, countsScope: 'indexed',
      capabilities: { modes: ['indexed', 'live'], indexedFilters: ['q', 'scope', 'source', 'type', 'types', 'tag', 'section', 'collection', 'taxonomyKind', 'taxonomyId'], liveFilters: ['q', 'source', 'scope'], liveComplete: false } }, { 'cache-control': 'private, no-cache', etag });
  });

  router.add('GET', '/api/v1/catalog/assets/*', async (req, res, ctx) => {
    const user = await memberOf(req);
    const p = await principalOf(req);
    if (config.policy.defaultAccessMode === 'gated' && !user && p?.kind !== 'guest') {
      return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    }
    // `<id>/versions` is the history of one asset's bytes (plans/31 §6). It
    // rides the same wildcard as inspect, the way `<id>/meta` rides the PUT.
    const raw = (ctx.params['*'] ?? '').trim();
    const wantsVersions = raw.endsWith('/versions');
    const id = wantsVersions ? raw.slice(0, -'/versions'.length) : raw;
    if (!id || id.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(id)) {
      return sendError(res, 400, 'INVALID_INPUT', 'bad asset id');
    }
    const instAsset = id.startsWith(INST_PREFIX) ? await store.getInstanceAsset(id) : null;
    if (wantsVersions) {
      // Versions belong to instance-owned bytes: a pack file and a federated
      // asset are versioned where they live, and claiming otherwise here would
      // invent a history this instance does not have.
      if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
      if (scopedCaller(user) && (!instAsset || !(await callerSeesAsset(user, id)))) return notAvailable(res);
      if (!instAsset) return sendError(res, 404, 'NOT_FOUND', 'no such instance asset');
      if (!(await callerSeesAsset(user, id))) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
      const head = headVersionOf(instAsset);
      const rows = await assetVersionRows(instAsset);
      const allowedVersion = await versionsAllowedFor(user, id);
      const sourceReviews = [];
      const reviewGrants = await store.listGrants();
      for (const approval of await store.listApprovals({})) if (approval.sourceReview?.files.some(file => file.assetId === id)
        && (approval.createdBy === user.id || (approval.chain.steps.some(step => isEligible(step, user.groups))
          && evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'approval.act', [`approval:${approval.id}`, `chain:${approval.chainId}`, approval.subjectRef, '*'], reviewGrants)))
        && await seesSourceReview(user, approval.sourceReview)) sourceReviews.push(serializeApproval(approval, user.id));
      return sendJson(res, 200, {
        id, head,
        metadataHistory: 'not-recorded', sourceReviews,
        sourceReviewCapability: instAsset.origin ? null : { kind: 'frozen-instance-originals-v1', maxFiles: 32, maxFileBytes: 64 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024 },
        keep: config.policy.catalog.versionKeep,
        versions: [...rows].filter(allowedVersion ?? (() => true)).sort((a, b) => b.version - a.version).map((r) => versionView(r, head)),
      }, { 'cache-control': 'private, no-store' });
    }
    await providersReady;
    const canEdit = !!user && evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'catalog.edit', ['*'], await store.listGrants());
    // Inspect keeps lifecycle diagnostics and local pins readable to callers
    // with source access, even when lifecycle removes the asset from browse.
    const canInspect = !!user && (await callerSeesAsset(user, id)
      || !!(canEdit && instAsset && await instanceAssetReadable(user, instAsset)));
    if (!canInspect) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
    const entry = (await servedIndex.forCaller({ groups: user?.groups ?? [] })).index.assets?.find(asset => asset.id === id)
      ?? instAsset?.entry ?? (id.startsWith(EXT_PREFIX) ? await federation.entry(id) : (await loadAssetIndexById(config.instance.pack)).get(id));
    if (!entry) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
    const row = await store.getLifecycle(id);
    // For a federated id the effective state can be constrained by an upstream
    // window as well as the local row; surface both so the console can show
    // where each constraint came from (plans/27 §2). Pack ids have no window.
    await providersReady;
    const [window, credential, meta, fieldDefs] = await Promise.all([
      federation.availabilityWindow(id), store.getCredential(id), store.getAssetMeta(id), store.listCatalogFields(),
    ]);
    // A metadata overlay does not grant visibility to its source.
    const { state } = combinedState(row ?? undefined, window, Date.now());
    const fields = servedFields(fieldDefs, meta);
    sendJson(res, 200, {
      ...entry,
      // The org's own metadata, the same bag the feed carries, plus the
      // definitions so the console can label and validate a row without a
      // second call. Absent definitions mean an org that has not defined any.
      ...(Object.keys(fields).length ? { fields } : {}),
      ...(fieldDefs.length ? { fieldDefs } : {}),
      ...(meta ? { fieldsUpdatedBy: meta.updatedBy, fieldsUpdatedAt: meta.updatedAt } : {}),
      // ID-level supersession and the served version (plans/31 §6), so the
      // console can show "replaced by X" and "version N" without a second call.
      // A partner programme member reads the successor only from their own feed's entry,
      // which names one only when that feed carries it (catalog/served-index.ts).
      ...(scopedCaller(user) ? feedReplacement(entry) : meta?.replacedBy ? { replacedBy: meta.replacedBy } : {}),
      ...(instAsset ? { version: headVersionOf(instAsset), ...(instAsset.submission?.sharing ? { sharing: instAsset.submission.sharing } : {}), ...(instAsset.submission?.variationOf ? { variationOf: instAsset.submission.variationOf } : {}) } : {}),
      // Whether THIS caller may edit any of it, so the console offers an editor
      // only where the PUT would actually be allowed rather than teaching
      // people that Save means 403. Descriptive fields are instance-owned
      // assets only, which the id already says.
      canEdit,
      textIndex: textIndexView(entry, meta),
      textIndexFiles: textIndexFiles(entry),
      ...(window ?? {}),
      ...(instAsset?.origin ? { origin: instAsset.origin } : {}),
      ...(credential?.status === 'embedded' ? { credential: 'embedded' } : {}),
      state,
      lifecycle: row || window
        ? {
            state,
            validFrom: row?.validFrom ?? null,
            validUntil: row?.validUntil ?? null,
            revokedAt: row?.revokedAt ?? null,
            onExpiry: row?.onExpiry ?? 'hide',
            ...(row?.hold ? { hold: row.hold, pinned: await isPinned(id) } : {}),
            ...(window ? { upstream: { availableFrom: window.availableFrom ?? null, availableUntil: window.availableUntil ?? null } } : {}),
          }
        : null,
      // Detection, never a verdict: {present, container, when} - validation is
      // the reader's, in the console's verify view (plans/27 §4).
      credentials: credential
        ? { status: credential.status, ...(credential.container ? { container: credential.container } : {}), sniffedAt: credential.sniffedAt, ...(credential.sourceUpdatedAt ? { sourceUpdatedAt: credential.sourceUpdatedAt } : {}) }
        : null,
    }, { 'cache-control': 'private, no-store' });
  });

  router.add('PUT', '/api/v1/catalog/text-index/*', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.edit');
    if (!user) return;
    const id = ctx.params['*'] ?? '';
    if (!/^(ext|inst)\/[A-Za-z0-9._/-]+$/.test(id) || id.includes('..')) return sendError(res, 400, 'INVALID_INPUT', 'bad asset id');
    await providersReady;
    if (!(await callerSeesAsset(user, id))) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
    const body = await readJson(req) as Record<string, unknown> | null;
    const entry = (await servedIndex.forCaller({ groups: user.groups })).index.assets?.find(asset => asset.id === id);
    if (!entry) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
    if (!body || body.sourceRevision !== textIndexRevision(entry)) return sendError(res, 409, 'SOURCE_CHANGED', 'The indexed source has changed. Read the current file again.');
    const stored = await store.getAssetMeta(id);
    if (body.text === null) {
      if (stored) {
        const { extractedText: _text, extractedTextSource: _source, ...rest } = stored;
        await store.putAssetMeta({ ...rest, updatedBy: `user:${user.id}`, updatedAt: new Date().toISOString() });
      }
      await audit(`user:${user.id}`, 'catalog.text-index.clear', `catalog:${id}`, { characters: stored?.extractedText?.length ?? 0 });
      return sendJson(res, 200, { ok: true, textIndex: textIndexView(entry, null) }, { 'cache-control': 'no-store' });
    }
    if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_EXTRACTED_TEXT
      || (body.method !== 'ocr' && body.method !== 'digital') || !textIndexFiles(entry).some(file => file.id === body.fileId)) {
      return sendError(res, 400, 'INVALID_INPUT', `reviewed text, method and a current file are required; text is limited to ${MAX_EXTRACTED_TEXT} characters`);
    }
    const meta: AssetMetaRecord = { ...stored, assetId: id, fields: stored?.fields ?? {},
      extractedText: normalizeExtractedText(body.text)!,
      extractedTextSource: { revision: textIndexRevision(entry), fileId: body.fileId as string, method: body.method,
        reviewedBy: `user:${user.id}`, reviewedAt: new Date().toISOString() },
      updatedBy: `user:${user.id}`, updatedAt: new Date().toISOString() };
    await store.putAssetMeta(meta);
    await audit(`user:${user.id}`, 'catalog.text-index.review', `catalog:${id}`, { characters: meta.extractedText!.length, source: meta.extractedTextSource });
    sendJson(res, 200, { ok: true, textIndex: textIndexView(entry, meta) }, { 'cache-control': 'no-store' });
  });

  // ── org-defined metadata (plans/31 §4) ────────────────────────────────────
  // Flat tags were the only taxonomy an org had, and the OSS asset schema is
  // closed, so the taxonomy sits beside it rather than inside it: DEFINITIONS
  // are policy (the policy-as-code document carries them), VALUES are a local
  // overlay keyed by catalog asset id - which is what lets `inst/*`, `ext/*`
  // and pack ids all take them, since only the first of those three owns a
  // record this instance could have added a column to.

  // The definitions, readable by any member: the editor needs them to render a
  // control, and a client that renders `fields` needs them to label a row.
  router.add('GET', '/api/v1/catalog/fields', async (req, res) => {
    const user = await requireAction(req, res, 'catalog.read');
    if (!user) return;
    const grants = await store.listGrants();
    const canEdit = evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'catalog.edit', ['*'], grants);
    sendJson(res, 200, { fields: await store.listCatalogFields(), canEdit }, { 'cache-control': 'private, no-store' });
  });

  // Defining the taxonomy is `policy.edit`, the same gate as chains and flag
  // governance and for the same reason: it is governance, not content. The
  // route and the policy document share ONE normalizer, so a definition the
  // document accepts is exactly a definition this accepts.
  router.add('PUT', '/api/v1/catalog/fields/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'policy.edit');
    if (!user) return;
    const def = normalizeCatalogField(ctx.params.id as string, await readJson(req));
    if (!def) {
      return sendError(res, 400, 'INVALID_INPUT',
        'a field needs a slug id, a label, and kind text|select|date|url; a select needs options and nothing else may carry them');
    }
    const before = (await store.listCatalogFields()).find((f) => f.id === def.id) ?? null;
    await store.putCatalogField(def);
    await audit(`user:${user.id}`, 'catalog.field.edit', `catalog-field:${def.id}`, { before, after: def });
    sendJson(res, 200, def);
  });

  // Retiring a definition removes the DEFINITION only. Values filed under it
  // survive in the overlay, hidden from every served surface until the
  // definition comes back: a taxonomy change must not destroy the data filed
  // under it, and an org that renames a field by mistake has to be able to undo
  // it. The policy document's prune takes the same path.
  router.add('DELETE', '/api/v1/catalog/fields/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'policy.edit');
    if (!user) return;
    const id = ctx.params.id as string;
    const before = (await store.listCatalogFields()).find((f) => f.id === id);
    if (!before) return sendError(res, 404, 'NOT_FOUND', 'no such field');
    await store.deleteCatalogField(id);
    await audit(`user:${user.id}`, 'catalog.field.delete', `catalog-field:${id}`, { before });
    sendJson(res, 200, { ok: true, id });
  });
  return { serveLinkedCollection, COLLECTION_ZIP_MAX_BYTES, lifecycleView, isPinned };
}
