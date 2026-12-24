/** Serving the catalog, filtered for each caller. */
import { cachePolicy, publicStaticDeliveryClass } from '@lolly-tools/core/delivery-v1';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, normalize } from 'node:path';
import { Readable, pipeline } from 'node:stream';
import type { BlobStore } from '../../blobs/types.ts';
import type { BrandService } from '../../brand/service.ts';
import { RangeNotSatisfiableError, contentRangeValue, parseByteRange, satisfyByteRange } from '../../catalog/byte-range.ts';
import { type CatalogSnapshotKind, createCatalogDelivery } from '../../catalog/delivery.ts';
import { type ExtCache, extCacheKey } from '../../catalog/ext-cache.ts';
import { type Federation, callerSeesProvider } from '../../catalog/federation.ts';
import { createFilePreview, readPreviewInput } from '../../catalog/file-preview.ts';
import { INST_PREFIX, type InstanceAssetRecord, materializedIdFor, submissionServable } from '../../catalog/instance-assets.ts';
import { type AssetState, assetFormatSha256 } from '../../catalog/lifecycle.ts';
import { providerDestination } from '../../catalog/providers/egress.ts';
import { extAssetId } from '../../catalog/providers/types.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import {
  CATALOG_INDEX_REL, CATALOG_SIG_REL, type CatalogCaller, type CatalogSigning, callerCanSeeTool,
} from '../../catalog/signing.ts';
import { addressedToolArt, isToolKeyedCatalogPath, servedToolSidecar, toolArtAddress } from '../../catalog/tool-sidecars.ts';
import type { AssetVersionRecord } from '../../catalog/versions.ts';
import { type InstanceConfig, linkKeys } from '../../config/instance.ts';
import type { Principal } from '../../iam/sessions.ts';
import { sha256Hex } from '../../lib/crypto.ts';
import { shellDirectories } from '../../lib/shell-release.ts';
import { toolVisibleTo } from '../../policy/overlay.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import { ViewAsEndedError, createViewAs } from '../../programmes/view-as.ts';
import { type Role, evaluate } from '../../rbac/evaluate.ts';
import { renderReader } from '../../render/read-ticket.ts';
import type { WorkerConfig } from '../../render/worker-client.ts';
import { publicCard } from '../../shell/share-cards.ts';
import type { ApiTokenRecord, Store, UserRecord } from '../../store/types.ts';
import type { AppDeps } from '../app.ts';
import { safeFile, sendBytes } from '../file-delivery.ts';
import { type Handler, createRouter, sendError, setDeliveryClass, setDeliveryTags } from '../router.ts';
import { contentType, safeTags } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface CatalogServingRoutesWiring {
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly presentedServiceToken: (req: IncomingMessage) => Promise<{ record: ApiTokenRecord; user: UserRecord; } | false | null>;
  readonly store: Store;
  readonly brand: BrandService;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly principalOf: (req: IncomingMessage) => Promise<Principal | null>;
  readonly catalogCallerOf: (user: { id?: string; groups: string[]; role?: string; } | null | undefined, guestToolId?: string) => Promise<CatalogCaller>;
  readonly config: InstanceConfig;
  readonly catalogDelivery: ReturnType<typeof createCatalogDelivery>;
  readonly catalogBytesGate: (govId: string, useWindow: boolean) => Promise<{ state: AssetState; blocked: boolean; }>;
  readonly assetVersionRows: (rec: InstanceAssetRecord) => Promise<AssetVersionRecord[]>;
  readonly versionsAllowedFor: (user: UserRecord | null | undefined, id: string) => Promise<((row: AssetVersionRecord) => boolean) | null>;
  readonly blobs: BlobStore;
  readonly INERT_BYTES: Readonly<Record<string, string>>;
  readonly providersReady: Promise<void>;
  readonly viewAs: ReturnType<typeof createViewAs>;
  readonly renderWorker: WorkerConfig | undefined;
  readonly federation: Federation;
  readonly etagMatches: (req: IncomingMessage, etag: string) => boolean;
  readonly extCache: ExtCache;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly servedIndex: ServedIndexer;
  readonly deps: AppDeps;
  readonly catalogSigning: CatalogSigning | null;
  readonly loadAssetPathMap: (pack: string) => Promise<Map<string, string>>;
  readonly router: ReturnType<typeof createRouter>;
  readonly scopedCaller: (user: { groups: string[]; role?: string; } | null | undefined) => boolean;
  readonly instanceAssetReadable: (user: UserRecord | null | undefined, rec: InstanceAssetRecord) => Promise<boolean>;
  readonly notAvailable: (res: ServerResponse) => void;
  readonly feedHolds: (groups: string[], rawId: string) => Promise<boolean>;
  readonly feedNamesFile: (groups: string[], rel: string) => Promise<boolean>;
}

export function registerCatalogServingRoutes(wiring: CatalogServingRoutesWiring) {
  const { memberOf, presentedServiceToken, store, brand, linkVerify, principalOf, catalogCallerOf, config, catalogDelivery, catalogBytesGate, assetVersionRows, versionsAllowedFor, blobs, INERT_BYTES, providersReady, viewAs, renderWorker, federation, etagMatches, extCache, requireAction, servedIndex, deps, catalogSigning, loadAssetPathMap, router } = wiring;

  // ── catalog serving (pack mount, per-caller filtered, lifecycle-enforced) ──
  const serveCatalog: Handler = async (req, res, ctx) => {
    const member = await memberOf(req);
    // A service token reads the catalogue as its synthetic principal: a member
    // with no groups, so visibility, overlays and lifecycle apply exactly as
    // they do to one. Reading is the whole of it, and it is action-gated on
    // `catalog.read`, so a deny grant on `user:svc_<id>` takes it away. A token
    // that is presented but unknown, revoked or expired is refused outright
    // rather than served the anonymous view.
    const token = member ? null : await presentedServiceToken(req);
    if (token === false) return sendError(res, 401, 'UNAUTHORIZED', 'this service token is unknown, revoked or expired');
    if (token && !evaluate({ userId: token.user.id, groups: token.user.groups, role: token.user.role as Role }, 'catalog.read', ['*'], await store.listGrants())) {
      return sendError(res, 403, 'FORBIDDEN', 'catalog.read required');
    }
    const user = member ?? token?.user ?? renderReader(req, brand.current()!.revision, linkVerify);
    const p = await principalOf(req);
    // Share cards answer before the sign-in gate: a link unfurler never signs in.
    // A tool's card follows the tool's own visibility for this caller, so a card
    // for a tool hidden from some groups is never public; only a card every caller
    // may see is marked cacheable by shared caches. The pack's copy wins; instance
    // packs usually exclude catalog/og, so the shell build's copy serves otherwise.
    const card = publicCard(normalize(ctx.params['*'] ?? ''));
    if (card) {
      let everyone = true;
      const caller = await catalogCallerOf(user, p?.kind === 'guest' ? p.guest.toolId : undefined);
      if (card.kind === 'tool') {
        if (!callerCanSeeTool(caller, card.toolId)) return sendError(res, 404, 'NOT_FOUND', 'no such catalog file');
        // A deny for anyone means not every caller may see this card.
        everyone = toolVisibleTo(caller.overlays.get(card.toolId), [])
          && !(caller.grants ?? []).some(g => g.action === 'tool.use' && g.effect === 'deny' && (g.resource === '*' || g.resource === `tool:${card.toolId}`));
      }
      const cardShells = shellDirectories(config.instance);
      for (const root of [config.instance.pack, ...(publicStaticDeliveryClass('/catalog/' + card.rel) === 'public-immutable' ? cardShells : cardShells.slice(0, 1))]) {
        let bytes: Buffer;
        try {
          if (toolArtAddress(card.rel)) {
            const art = await addressedToolArt(root, card.rel, caller, config.instance.pack);
            if (!art) continue;
            bytes = art.bytes;
          } else {
            const file = await safeFile(root, `catalog/${card.rel}`);
            if (!file) continue;
            bytes = await readFile(file.path);
          }
        } catch {
          continue;
        }
        const delivery = everyone ? 'public-bounded' : 'instance-private';
        setDeliveryClass(res, delivery, everyone ? { boundedAgeSec: 3600 } : {});
        // t_ lets a visibility change evict a card an edge holds (plan 80 section 6.2).
        if (card.kind === 'tool') setDeliveryTags(res, safeTags([['t', card.toolId]]));
        sendBytes(req, res, bytes, { contentType: contentType(card.rel),
          headers: { 'cache-control': cachePolicy(delivery, everyone ? { boundedAgeSec: 3600 } : {}).cacheControl,
            'x-content-type-options': 'nosniff' } });
        return;
      }
      return sendError(res, 404, 'NOT_FOUND', 'no such catalog file');
    }
    if (config.policy.defaultAccessMode === 'gated' && !user && p?.kind !== 'guest') {
      return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    }
    if ((ctx.params['*'] ?? '').includes('..')) return sendError(res, 400, 'INVALID_INPUT', 'bad path');
    let rel = normalize(ctx.params['*'] ?? '').replace(/^(\.\.[/\\])+/, '');
    if (rel.includes('..')) return sendError(res, 400, 'INVALID_INPUT', 'bad path');
    const addressedIndex = /^(tools\/index(?:\.slim)?|assets\/index)\.([0-9a-f]{16})\.json$/.exec(rel);
    if (addressedIndex) {
      const kind: CatalogSnapshotKind = addressedIndex[1] === 'assets/index' ? 'assets' : addressedIndex[1] === 'tools/index.slim' ? 'slim' : 'tools';
      const bytes = await catalogDelivery.snapshot(config.instance.pack, { ...await catalogCallerOf(user, p?.kind === 'guest' ? p.guest.toolId : undefined),
        pagedAssets: ctx.url.searchParams.get('paged') === '1' }, kind, addressedIndex[2]!);
      if (!bytes) return sendError(res, 404, 'NOT_FOUND', 'no accessible catalog snapshot');
      sendBytes(req, res, bytes, { contentType: 'application/json; charset=utf-8', headers: { 'cache-control': cachePolicy('instance-private').cacheControl } }); return;
    }
    // After the exit's cutover, an old ext/* blob URL (baked into already-rendered
    // SVGs and live sessions) resolves through a persistent alias to the new
    // inst/* path - nothing that referenced the federated identity breaks (plans/27 §5).
    // An aliased request may carry the `?v=<entry version>` an ext/* tile URL
    // adds for caching; that is not an instance version number, so the inst
    // branch below ignores a `v` it cannot read on an aliased request.
    let aliasedFromExt = false;
    if (rel.startsWith('ext/')) {
      const aliased = await store.getAlias(rel);
      if (aliased) {
        rel = aliased;
        aliasedFromExt = true;
      }
    }
    // Instance-owned blobs stream from the BlobStore: /catalog/inst/<id>/<format>.
    if (rel.startsWith(INST_PREFIX)) {
      const parts = rel.split('/');
      if (parts.length !== 3) return sendError(res, 404, 'NOT_FOUND', 'bad instance asset path');
      const [, sid, formatRef] = parts as [string, string, string];
      const id = `${INST_PREFIX}${sid}`;
      const rec = await store.getInstanceAsset(id);
      if (wiring.scopedCaller(user) && (!rec || !(await wiring.instanceAssetReadable(user, rec)))) return wiring.notAvailable(res);
      if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such instance asset');
      // A partner programme member reads exactly what their feed holds (plans/82 M1),
      // the same rule as their federated bytes, links and asset records: an internal
      // asset shared with everyone (`*`) is not theirs unless their programme includes
      // it, and one their programme includes through a collection is.
      if (!(await wiring.instanceAssetReadable(user, rec))) return sendError(res, 403, 'FORBIDDEN', 'not visible to your groups');
      // A submission under review (or returned) has no public bytes: the feed
      // does not carry it and this route does not serve it. Reviewers preview
      // it through /api/v1/catalog/submissions/:id/bytes instead (plans/31 §3).
      if (!submissionServable(rec)) {
        return sendError(res, 403, 'SUBMISSION_PENDING', 'this submission is not published');
      }
      // A pin's identity stays ext/* until cutover, so gate it EXACTLY like the
      // ext blob route would - the local lifecycle row AND the upstream
      // availability window - never a phantom inst-keyed row (plans/27 §3, §5).
      // An exited or submit asset gates on its own inst row (no window).
      const isPin = !rec.exited && !!rec.origin;
      const govId = isPin ? extAssetId(rec.origin!.provider, rec.origin!.remoteId) : id;
      if ((await catalogBytesGate(govId, isPin)).blocked) {
        return sendError(res, 410, 'ASSET_EXPIRED', 'this asset is no longer available');
      }
      // `?v=N` serves a PRIOR version's bytes (plans/31 §6), through every gate
      // the head goes through - exposure, submission state, lifecycle - because
      // an old version of a revoked asset is still that asset. It exists for
      // the session that pinned a specific render: the id keeps resolving to
      // the head for everyone else, and a pinned copy does not have to break
      // for a brand refresh to land.
      let blobId = rec.blobs[formatRef];
      const askedVersion = ctx.url.searchParams.get('v');
      const wantedVersion = aliasedFromExt && askedVersion !== null && !/^[1-9]\d*$/.test(askedVersion) ? null : askedVersion;
      if (wantedVersion !== null) {
        const n = Number(wantedVersion);
        if (!Number.isInteger(n) || n < 1) return sendError(res, 400, 'INVALID_INPUT', 'v must be a version number');
        const row = (await assetVersionRows(rec)).find((r) => r.version === n);
        const fmt = row?.formats.find((f) => f.format === formatRef);
        if (!fmt) return sendError(res, 404, 'NOT_FOUND', `no version ${n} of this asset in ${formatRef}`);
        // A partner sent this file anyway receives the bytes it was chosen
        // against, never an older version of it (plans/82 M4).
        const allowed = await versionsAllowedFor(user, id);
        if (allowed && !allowed(row!)) return wiring.notAvailable(res);
        blobId = fmt.blobId;
      }
      const stat = blobId ? await blobs.head(blobId) : null;
      if (!stat) return sendError(res, 404, 'NOT_FOUND', 'no such format');
      const etag = `"${stat.checksum}"`;
      // Who may read these bytes depends on the caller (their groups, or their feed
      // for a partner), and a browser cache is not keyed by person. So the browser
      // asks again on every use: the checks above run for whoever is signed in now,
      // by cookie or by Authorization, before a 304 hands back a cached copy.
      const instBytesCache = cachePolicy('instance-private').cacheControl;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag, 'cache-control': instBytesCache });
        res.end();
        return;
      }
      const blob = await blobs.get(blobId as string);
      if (!blob) return sendError(res, 404, 'NOT_FOUND', 'no such format');
      res.writeHead(200, {
        'content-type': blob.stat.contentType,
        ...INERT_BYTES,
        'cache-control': instBytesCache,
        etag,
        'content-length': String(blob.stat.size),
      });
      Readable.fromWeb(blob.body as import('node:stream/web').ReadableStream<Uint8Array>).pipe(res);
      return;
    }
    // Federated blobs never touch the filesystem: /catalog/ext/<provider>/<remoteId>/<formatRef>
    // resolves through the provider driver per request (plans/17 §8).
    if (rel.startsWith('ext/')) {
      const parts = rel.split('/');
      if (parts.length !== 4) return sendError(res, 404, 'NOT_FOUND', 'bad federated asset path');
      const [, providerId, remoteId, formatRef] = parts as [string, string, string, string];
      await providersReady;
      const assetId = extAssetId(providerId, remoteId);
      const scopedReader = wiring.scopedCaller(user);
      if (scopedReader && !(await wiring.feedHolds(user!.groups, assetId))) return wiring.notAvailable(res);
      const rec = await store.getProvider(providerId, { includeFragment: false });
      if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
      if (!rec.enabled) return sendError(res, 410, 'PROVIDER_DISABLED', 'this provider is disabled');
      // A partner programme member reads only the federated assets their feed
      // holds: a granted collection can name one asset of a provider they do
      // not otherwise see (plans/82 M1).
      // Staff keep the bytes for five minutes (plan 80 D6). A partner programme
      // member, and an admin viewing as one, is answered no-cache instead (Andy,
      // 2026-11-07, D6 changed for programme members only): what they may read
      // follows their feed, and a browser cache is not keyed by person, so the
      // browser asks again and the checks run for whoever asks.
      const extBytesCache = scopedReader ? cachePolicy('instance-private').cacheControl : 'private, max-age=300';
      if (!scopedReader && !callerSeesProvider(rec, user?.groups ?? [])) return sendError(res, 403, 'FORBIDDEN', 'not visible to your groups');
      const filePreview = ctx.url.searchParams.get('preview') === '1';
      const convertedPreview = ctx.url.searchParams.get('view') === '1';
      if (convertedPreview && filePreview) return sendError(res, 400, 'INVALID_INPUT', 'choose one preview representation');
      // One byte range of the file itself, for viewers that read a large PDF in
      // parts (plan 294). Each part is its own request, so every gate below runs
      // again for it and an upstream part resolves the asset afresh. HTTP defines
      // ranges for GET only, and a stale If-Range validator means the whole file.
      const wantedRange = req.method !== 'GET' || filePreview || convertedPreview ? null : parseByteRange(req.headers.range);
      const rangeFor = (validator: string) => wantedRange === null
        || (req.headers['if-range'] !== undefined && req.headers['if-range'] !== validator) ? null : wantedRange;
      const unsatisfiable = (size?: number): void => {
        res.writeHead(416, { ...(size !== undefined ? { 'content-range': `bytes */${size}` } : {}), 'cache-control': 'private, no-store' });
        res.end();
      };
      const sendPart = (headers: Record<string, string>, part: { start: number; end: number; size: number }, body: ReadableStream<Uint8Array>): void => {
        res.writeHead(206, { ...headers, ...INERT_BYTES, 'accept-ranges': 'bytes', 'content-range': contentRangeValue(part), 'content-length': String(part.end - part.start + 1) });
        pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>), res, () => {});
      };

      // The local row combined with any upstream availability window imported
      // from the DAM (plans/27 §2), read off the in-process fragment beside the
      // lifecycle row. Upstream expiry blocks bytes even under onExpiry:'warn' -
      // that only ever softens a purely-local expiry.
      if ((await catalogBytesGate(assetId, true)).blocked) {
        return sendError(res, 410, 'ASSET_EXPIRED', 'this asset is no longer available');
      }
      // A converted preview is made on request; a view never starts that work, and
      // none is kept to serve instead, so the app can say the preview is not ready.
      if (convertedPreview && viewAs.viewing(req)) return sendError(res, 409, 'PREVIEW_NOT_READY', 'This preview is not ready. Previews are not made while viewing as a partner.');
      if (convertedPreview && !renderWorker) return sendError(res, 501, 'PREVIEW_UNAVAILABLE', 'This instance has no preview service.');
      // hold-implies-pin (plans/27 §3, §5): when this asset's bytes have been
      // materialized into the instance's own store, prefer the local copy - the
      // federated identity stays, but the bytes survive upstream deletion.
      const pinned = await store.getInstanceAsset(materializedIdFor(providerId, remoteId));
      if (pinned && !filePreview && !convertedPreview) {
        const fmtName = pinned.refMap?.[formatRef] ?? formatRef;
        const localId = pinned.blobs[fmtName];
        const localStat = localId ? await blobs.head(localId) : null;
        if (localStat) {
          const etag = `"${localStat.checksum}"`;
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { etag, 'cache-control': extBytesCache });
            res.end();
            return;
          }
          const local = await blobs.get(localId as string);
          if (local) {
            // Always the whole file, even when a range was asked for. The blob
            // store reads a file from its first byte, so each part would cost a
            // whole read of the file, and parallel parts would multiply it.
            res.writeHead(200, {
              'content-type': local.stat.contentType, ...INERT_BYTES,
              'cache-control': extBytesCache, etag, 'content-length': String(local.stat.size),
            });
            Readable.fromWeb(local.body as import('node:stream/web').ReadableStream<Uint8Array>).pipe(res);
            return;
          }
        }
      }
      // The fragment entry names this file's format and the entry version.
      // The version keys the byte cache and the ETag, so a change in the DAM
      // is a miss. A staff browser keeps the bytes for five minutes and then
      // asks again, which the ETag answers with a 304: provider bytes sit behind
      // access checks, so a person who loses access must not keep a cached copy
      // that stays valid for longer (plan 80 D6; partners: extBytesCache above).
      const fragEntry = await federation.entry(assetId);
      const entryVersion = typeof fragEntry?.version === 'string' && fragEntry.version ? fragEntry.version : '';
      const fileEntry = fragEntry?.formats?.find((f) => f.url === `/catalog/${assetId}/${formatRef}`);
      const declaredSvg = !filePreview && (fileEntry?.format === 'svg' || /\.svg$/i.test(typeof fileEntry?.filename === 'string' ? fileEntry.filename : ''));
      const cacheKey = entryVersion && !convertedPreview
        ? extCacheKey({ provider: providerId, remoteId, formatRef, preview: filePreview, version: entryVersion })
        : '';
      const etag = cacheKey ? `"x${sha256Hex(cacheKey).slice(0, 32)}"` : '';
      const bytesCache = extBytesCache;
      if (etag && etagMatches(req, etag)) {
        res.writeHead(304, { etag, 'cache-control': bytesCache });
        res.end();
        return;
      }
      const cached = cacheKey ? extCache.get(cacheKey) : undefined;
      if (cached) {
        const range = rangeFor(etag);
        const part = range ? satisfyByteRange(range, cached.bytes.length) : null;
        if (range === false || part === false) return unsatisfiable(cached.bytes.length);
        if (part) {
          res.writeHead(206, { 'content-type': cached.contentType, ...INERT_BYTES, 'cache-control': bytesCache, etag,
            'accept-ranges': 'bytes', 'content-range': contentRangeValue(part), 'content-length': String(part.end - part.start + 1) });
          res.end(cached.bytes.subarray(part.start, part.end + 1));
          return;
        }
        res.writeHead(200, {
          'content-type': cached.contentType, ...INERT_BYTES,
          'cache-control': bytesCache, etag, ...(filePreview ? {} : { 'accept-ranges': 'bytes' }), 'content-length': String(cached.bytes.length),
        });
        res.end(cached.bytes);
        return;
      }
      try {
        const driver = federation.instantiate(rec);
        if (filePreview && !driver.resolveFilePreview) return sendError(res, 404, 'NOT_FOUND', 'this provider has no file preview');
        // Only a driver that declares ranges is asked for part of a file. Any
        // other answers with the whole file, which HTTP allows.
        const rangeable = !filePreview && !convertedPreview && driver.capabilities.ranges === true;
        const range = rangeable ? rangeFor(etag) : null;
        if (range === false) return unsatisfiable();
        const blob = filePreview ? await driver.resolveFilePreview!(remoteId, formatRef) : await driver.resolveBlob(remoteId, formatRef, range ? { range } : undefined);
        if (convertedPreview) {
          if (blob.kind !== 'stream') return sendError(res, 422, 'PREVIEW_UNAVAILABLE', 'This source does not support conversion previews.');
          const controller = new AbortController(); const disconnected = () => { if (!res.writableFinished) controller.abort(); }; res.once('close', disconnected);
          try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
            const bytes = await readPreviewInput(blob.body, signal);
            const output = await createFilePreview(renderWorker!, bytes, signal);
            const currentUser = await requireAction(req, res, 'catalog.read'); if (!currentUser) return;
            const currentProvider = await store.getProvider(providerId, { includeFragment: false });
            if (!currentProvider?.enabled || (isProgrammeScoped(currentUser.groups, currentUser.role)
              ? !(await servedIndex.forCaller({ groups: currentUser.groups })).index.assets?.some((entry) => entry.id === assetId)
              : !callerSeesProvider(currentProvider, currentUser.groups)) || (await catalogBytesGate(assetId, true)).blocked) return sendError(res, 410, 'ASSET_EXPIRED', 'This asset is no longer available.');
            res.writeHead(200, { 'content-type': 'application/pdf', ...INERT_BYTES, 'cache-control': 'private, no-store', 'content-length': String(output.length) }); res.end(output); return;
          } finally { res.removeListener('close', disconnected); }
        }
        if (blob.kind === 'redirect') {
          await providerDestination(blob.url, config.network.providers, deps.providerResolver);
          res.writeHead(302, { location: blob.url, 'cache-control': 'private, no-store' });
          res.end();
          return;
        }
        // A DAM often labels an SVG as a generic download. Naming the file for
        // what the fragment says lets an <img> draw the SVG; INERT_BYTES keeps
        // the bytes script-free and sandboxed when opened directly.
        const servedType = declaredSvg ? 'image/svg+xml' : blob.contentType;
        // A part is never kept in the byte cache, which holds whole files only.
        if (blob.range) {
          if (!range) throw new Error('the provider returned a part nobody asked for');
          return sendPart({ 'content-type': servedType, 'cache-control': bytesCache, ...(etag ? { etag } : {}) }, blob.range, blob.body);
        }
        res.writeHead(200, {
          'content-type': servedType,
          ...INERT_BYTES,
          'cache-control': bytesCache,
          ...(etag ? { etag } : {}),
          ...(rangeable ? { 'accept-ranges': 'bytes' } : {}),
          ...(blob.size !== undefined ? { 'content-length': String(blob.size) } : {}),
        });
        const body = Readable.fromWeb(blob.body as import('node:stream/web').ReadableStream<Uint8Array>);
        if (cacheKey) body.pipe(extCache.tee(cacheKey, servedType)).pipe(res);
        else body.pipe(res);
      } catch (error) {
        if (error instanceof ViewAsEndedError) throw error;
        if (error instanceof RangeNotSatisfiableError) return unsatisfiable(error.size);
        return sendError(res, 502, 'PROVIDER_UNAVAILABLE', 'the upstream provider did not return this asset');
      }
      return;
    }
    // The tool index and, when a signing key is configured, its signature come
    // from ONE producer per caller (catalog/signing.ts), so the envelope's
    // indexHash is always the hash of the bytes this same caller receives.
    // Without a key the pack's build-time signature is never served (see below).
    if (rel === CATALOG_INDEX_REL || (catalogSigning && rel === CATALOG_SIG_REL)) {
      const view = await catalogDelivery.current(config.instance.pack, {
        ...await catalogCallerOf(user, p?.kind === 'guest' ? p.guest.toolId : undefined),
        pagedAssets: ctx.url.searchParams.get('paged') === '1',
      });
      if (!view) return sendError(res, 404, 'NOT_FOUND', 'no such catalog file');
      if (rel === CATALOG_SIG_REL && catalogSigning) {
        if (!view.envelope) return sendError(res, 503, 'CATALOG_SIGNING_UNAVAILABLE', 'the catalog signature could not be produced; see the server log');
        sendBytes(req, res, view.envelope, { contentType: 'application/json; charset=utf-8', headers: { 'cache-control': cachePolicy('instance-private').cacheControl } }); return;
      }
      sendBytes(req, res, view.tools.bytes, { contentType: view.tools.json ? 'application/json; charset=utf-8' : contentType(rel),
        headers: { 'cache-control': cachePolicy('instance-private').cacheControl } }); return;
    }
    // Other files that name tools (the slim index, the pack's build-time
    // signature, preview art, social cards and their manifests) follow the same
    // per-caller visibility, so a hidden tool's id never reaches a caller through
    // them either (catalog/tool-sidecars.ts).
    if (isToolKeyedCatalogPath(rel)) {
      const decided = await servedToolSidecar(config.instance.pack, rel, await catalogCallerOf(user, p?.kind === 'guest' ? p.guest.toolId : undefined));
      if (decided.kind === 'not-found') return sendError(res, 404, 'NOT_FOUND', 'no such catalog file');
      if (decided.kind === 'json') {
        sendBytes(req, res, decided.bytes, { contentType: 'application/json; charset=utf-8', headers: { 'cache-control': cachePolicy('instance-private').cacheControl } }); return;
      }
    }
    // The asset feed: composed per caller from the pack, federated sources,
    // instance assets and every governance overlay, memoised until an input
    // changes (catalog/served-index.ts). The ETag lets an unchanged feed cost
    // a 304; `no-cache` keeps every client revalidating. `?paged=1` leaves
    // large providers out for the paged browse route to serve instead.
    if (rel === 'assets/index.json') {
      await providersReady;
      const served = await servedIndex.forCaller({ groups: user?.groups ?? [], paged: ctx.url.searchParams.get('paged') === '1', background: ctx.url.searchParams.get('paged') === '1' });
      if (served.status === 'missing') return sendError(res, 404, 'NOT_FOUND', 'no such catalog file');
      sendBytes(req, res, served.bytes, { contentType: served.status === 'composed' ? 'application/json; charset=utf-8' : contentType(rel),
        headers: { 'cache-control': cachePolicy('instance-private').cacheControl } }); return;
    }
    const previewOwner = toolArtAddress(rel)?.kind === 'preview' ? await loadAssetPathMap(config.instance.pack) : null;
    // A preview explicitly owned by an asset keeps that asset's lifecycle gate.
    if (previewOwner && !previewOwner.has(rel) && !previewOwner.has(rel.replace(/\.[0-9a-f]{16}(\.[a-z0-9]{1,16})$/, '$1'))) {
      const art = await addressedToolArt(config.instance.pack, rel, await catalogCallerOf(user, p?.kind === 'guest' ? p.guest.toolId : undefined));
      if (!art) return sendError(res, 404, 'NOT_FOUND', 'no such tool preview release');
      sendBytes(req, res, art.bytes, { contentType: contentType(rel), ranges: true, modified: art.modified,
        headers: { ...INERT_BYTES, 'cache-control': cachePolicy('instance-private').cacheControl } }); return;
    }
    const address = /^(.*)\.([0-9a-f]{16})(\.[a-z0-9]{1,16})$/.exec(rel);
    let actualRel = rel, addressedAssetId: string | undefined, addressedAssetSha: string | undefined;
    if (address) {
      const legacy = `${address[1]}${address[3]}`;
      const current = await servedIndex.forCaller({ groups: user?.groups ?? [] });
      const formats = current.index.assets?.flatMap(entry => [...(entry.formats ?? []), ...Object.values(entry.locales ?? {}).flat()]
        .filter(format => format.url === `/catalog/${rel}` || format.url === `/catalog/${legacy}`)
        .map(format => ({ id: entry.id, hash: assetFormatSha256(format) }))) ?? [];
      const owners = new Set(formats.map(format => format.id)), hashes = new Set(formats.map(format => format.hash));
      const first = formats[0];
      if (!first?.hash || owners.size !== 1 || hashes.size !== 1 || first.hash.slice(0, 16) !== address[2]) return sendError(res, 404, 'NOT_FOUND', 'no currently accessible asset release');
      addressedAssetId = first.id; addressedAssetSha = first.hash;
    }
    // A partner programme member: ownership and the feed are asked before the file system
    // is, so neither the answer nor its timing says whether a file is there (plans/82 M1).
    if (wiring.scopedCaller(user)) {
      const owner = addressedAssetId ?? (await loadAssetPathMap(config.instance.pack)).get(actualRel);
      if (!(owner ? await wiring.feedHolds(user!.groups, owner) : await wiring.feedNamesFile(user!.groups, rel))) return wiring.notAvailable(res);
    }
    let file = await safeFile(join(config.instance.pack, 'catalog'), actualRel);
    if (!file && address) {
      actualRel = `${address[1]}${address[3]}`; file = await safeFile(join(config.instance.pack, 'catalog'), actualRel);
    }
    let bytes: Buffer;
    try {
      if (!file) throw new Error('missing');
      bytes = await readFile(file.path);
    } catch {
      return sendError(res, 404, 'NOT_FOUND', 'no such catalog file');
    }
    if (address && sha256Hex(bytes) !== addressedAssetSha) return sendError(res, 404, 'NOT_FOUND', 'no such asset release');
    // Any other catalog file: if it's a format entry owned by an asset
    // whose lifecycle blocks it (revoked, scheduled, or expired-and-hidden),
    // the blob dies too - a guessed/cached URL doesn't bypass the feed.
    const assetId = addressedAssetId ?? (await loadAssetPathMap(config.instance.pack)).get(actualRel);
    // A partner programme member is told nothing about a file their feed leaves out,
    // its lifecycle included: the feed is asked first, and the denial is plain (plans/82 M1).
    if (assetId && user && isProgrammeScoped(user.groups, user.role) && !(await wiring.feedHolds(user.groups, assetId))) return wiring.notAvailable(res);
    if (assetId) {
      const { state, blocked } = await catalogBytesGate(assetId, false);
      if (blocked) {
        const message = state === 'revoked' ? 'this asset has been revoked' : state === 'scheduled' ? 'this asset is not yet published' : 'this asset has expired';
        return sendError(res, 410, 'ASSET_EXPIRED', message);
      }
      const current = await servedIndex.forCaller({ groups: user?.groups ?? [] });
      if (!current.index.assets?.some(entry => entry.id === assetId)) return sendError(res, 404, 'NOT_FOUND', 'no currently accessible asset');
    } else if (user && isProgrammeScoped(user.groups, user.role) && !(await wiring.feedNamesFile(user.groups, rel)) && !(await wiring.feedNamesFile(user.groups, actualRel))) {
      // A partner programme member reads only what their feed names: a pack file no
      // asset owns (a release inventory, a rendition, a licence text) answers only when
      // an entry in their own feed points at it (plans/82 M1).
      return wiring.notAvailable(res);
    }
    sendBytes(req, res, bytes, { contentType: contentType(rel), ranges: true,
      modified: file!.modified, headers: { ...INERT_BYTES, 'cache-control': cachePolicy('instance-private').cacheControl } });
  };
  router.add('GET', '/catalog/*', serveCatalog, { delivery: 'instance-private' });
  router.add('HEAD', '/catalog/*', serveCatalog, { delivery: 'instance-private' });
  // Font availability probes follow the same admission and lifecycle gates as GET.
  router.add('HEAD', '/catalog/fonts/*', async (req, res, ctx) => {
    const rel = ctx.params['*'] ?? '';
    if (rel.includes('..')) return sendError(res, 400, 'INVALID_INPUT', 'bad path');
    await serveCatalog(req, res, { ...ctx, params: { '*': `fonts/${rel}` } });
  }, { delivery: 'instance-private' });
}
