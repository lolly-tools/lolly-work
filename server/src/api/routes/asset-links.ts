/** Signed links onto catalog assets. */
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { AuditEvent, AuditEventBody } from '../../audit/chain.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { type Federation, callerSeesProvider } from '../../catalog/federation.ts';
import {
  INST_PREFIX, type InstanceAssetRecord, instanceAssetVisible, materializedIdFor, submissionServable,
} from '../../catalog/instance-assets.ts';
import type { AssetFormatEntry, AssetIndexEntry, AssetState } from '../../catalog/lifecycle.ts';
import { providerDestination } from '../../catalog/providers/egress.ts';
import { EXT_PREFIX, type ProviderRecord, extAssetId } from '../../catalog/providers/types.ts';
import type { PartnerRightsState } from '../../catalog/rights-mode.ts';
import { composeRightsRecords, loadRightsEngine, rightsAnswer } from '../../catalog/rights.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import { GUEST_GROUP } from '../../collab/guests.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import type { Principal } from '../../iam/sessions.ts';
import { sha256Hex } from '../../lib/crypto.ts';
import { audienceWithin } from '../../links/audience.ts';
import { FieldRequestError } from '../../links/design-fields.ts';
import { stageFieldPhotos } from '../../links/field-attachments.ts';
import { fieldPreview } from '../../links/field-preview.ts';
import { mountFieldRoutes } from '../../links/field-routes.ts';
import { type LinkRecord, linkResourceSelectors } from '../../links/sign.ts';
import { mountPlacementRoutes } from '../../placements/routes.ts';
import { effectivePartner } from '../../programmes/hold.ts';
import { type PinLookup, currentFingerprint, pinLookup } from '../../programmes/rights.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import { type Grant, type Role, evaluate } from '../../rbac/evaluate.ts';
import { type ProjectAccess, accessAtLeast } from '../../rbac/project-access.ts';
import type { ProjectRecord, SessionRecord, Store, UserRecord } from '../../store/types.ts';
import { inputWriteRefusal } from '../../versions/restore.ts';
import type { AppDeps } from '../app.ts';
import { matchesEtag } from '../file-delivery.ts';
import { createRouter, sendError } from '../router.ts';
import { contentType } from '../app-support.ts';

/**
 * Where one linked asset's bytes come from, and whether they may be served at
 * all - decided ONCE, in one function, for every bearer-facing surface.
 *
 * This is the shared gate plans/31 §5 asks a collection to reuse rather than
 * re-implement. A single asset link, a collection page's preview, a per-item
 * download and a member of the zip all resolve through here, so the lifecycle
 * question ("is this asset still available?") is asked in exactly one place
 * and its answer cannot differ between the page a bearer reads and the
 * archive they download. Exposure is NOT asked here: that was settled at mint
 * (`callerSeesAsset` / the collection's own groups), which is what makes a
 * link a bearer credential rather than a session.
 *
 * A `refused` result carries the response the caller should send for a single
 * asset; a collection counts it as withheld and moves on.
 */
export type LinkedSource =
  | { kind: 'blob'; blobId: string; filename: string; format: string }
  | { kind: 'remote'; provider: ProviderRecord; remoteId: string; remoteRef: string; filename: string; format: string; size?: number }
  | { kind: 'file'; absPath: string; filename: string; format: string; size?: number }
  | { kind: 'refused'; status: number; code: string; message: string };

/**
 * The licence gate on a bearer link (plans/82 M4), or null when the gate
 * reports only. For each file the link names it answers whether the bytes
 * may be served and whether they travel by someone's choice. A link a
 * partner made carries what the partner's own gated feed holds, share
 * anyway choices included. A link staff made carries a held file only when
 * its minter chose it at mint and the facts it was chosen against still
 * hold (target.includeHeld). A held file is left out, never counted as
 * withdrawn: the bearer is told nothing about it.
 */
export type LinkRightsGate = (assetId: string) => { serve: boolean; byChoice: boolean };

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface AssetLinkRoutesWiring {
  readonly store: Store;
  readonly federation: Federation;
  readonly servedIndex: ServedIndexer;
  readonly providersReady: Promise<void>;
  readonly loadAssetIndexById: (pack: string) => Promise<Map<string, AssetIndexEntry>>;
  readonly config: InstanceConfig;
  readonly INERT_BYTES: Readonly<Record<string, string>>;
  readonly catalogBytesGate: (govId: string, useWindow: boolean) => Promise<{ state: AssetState; blocked: boolean; }>;
  readonly blobs: BlobStore;
  readonly deps: AppDeps;
  readonly partnerRightsReady: Promise<PartnerRightsState>;
  readonly entriesSeenBy: (groups: string[]) => Promise<Map<string, AssetIndexEntry>>;
  readonly router: ReturnType<typeof createRouter>;
  readonly linkPageHeaders: { 'x-robots-tag': string; 'content-type': string; 'cache-control': string; 'x-content-type-options': string; 'referrer-policy': string; 'content-security-policy': string; };
  readonly principalOf: (req: IncomingMessage) => Promise<Principal | null>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly auditBody: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => AuditEventBody;
  readonly reviewedAssetAllowsLink: (link: LinkRecord, id: string) => Promise<boolean>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly projectAccessOf: (user: UserRecord, project: ProjectRecord, grants?: Grant[]) => Promise<ProjectAccess>;
}

export function registerAssetLinkRoutes(wiring: AssetLinkRoutesWiring) {
  const { store, federation, servedIndex, providersReady, loadAssetIndexById, config, INERT_BYTES, catalogBytesGate, blobs, deps, partnerRightsReady, entriesSeenBy, router, linkPageHeaders, principalOf, memberOf, auditBody, reviewedAssetAllowsLink, requireAction, audit } = wiring;

  // ── signed links onto catalog assets (plans/31 §2 1b) ────────────────────
  // A share/embed/download link may target a catalog asset id instead of a tool
  // render. Two halves, deliberately split: EXPOSURE is settled once at mint
  // (`callerSeesAsset`), and LIFECYCLE is re-resolved on every visit through the
  // one gate the feed and the blob routes already ask (`catalogBytesGate`), so a
  // link that is still live serves nothing once its asset expires or is revoked.

  /** After the exit's cutover an ext/* id aliases to its inst/* successor, so a
   *  link minted before the exit keeps resolving - the same alias table the
   *  /catalog/* route follows for blob paths (plans/27 §5). */
  const resolveAssetAlias = async (assetId: string): Promise<string> =>
    assetId.startsWith(EXT_PREFIX) ? (await store.getAlias(assetId)) ?? assetId : assetId;
  /** The local pins of federated files (plans/27): a choice binds the bytes the pin serves. */
  const pinsNow = async (): Promise<PinLookup> => pinLookup(await store.listInstanceAssets());

  /** The federated feed entry for an ext/* id, or undefined when the provider's
   *  exposure slice does not federate it. */
  const federatedEntry = async (providerId: string, assetId: string): Promise<AssetIndexEntry | undefined> => {
    const frags = await federation.fragments();
    return frags.find((f) => f.rec.id === providerId)?.fragment.assets.find((a) => a.id === assetId);
  };

  /**
   * Whether this member can see an asset at all - the mint-time half of an asset
   * link. It asks exactly what the serving surfaces ask (instance-asset groups,
   * provider group visibility plus the exposure slice, pack membership), so a
   * link can only ever hand on access its minter already had. Lifecycle is not
   * consulted here on purpose: a scheduled asset is a legitimate thing to mint a
   * link for, and an expired one is refused at resolve rather than at mint.
   */
  /** Every /catalog/ file a served feed points at through a field that is a file
   *  reference by definition: a format's url, a locale's format url, and a font's
   *  licence text (`meta.licenceFile`). Names, descriptions, tags and any other free
   *  text never count, so an edited description cannot open a pack file. Kept per
   *  feed object, which the served index memoises until an input changes. */
  const feedAddresses = new WeakMap<object, Set<string>>();
  const feedNamesFile = async (groups: string[], rel: string): Promise<boolean> => {
    const { index } = await servedIndex.forCaller({ groups });
    let names = feedAddresses.get(index);
    if (!names) {
      const found = new Set<string>();
      const add = (value: unknown): void => {
        if (typeof value === 'string' && value.startsWith('/catalog/')) found.add(value.split(/[?#]/, 1)[0]!);
      };
      for (const entry of index.assets ?? []) {
        for (const format of entry.formats ?? []) add(format?.url);
        for (const formats of Object.values(entry.locales ?? {})) if (Array.isArray(formats)) for (const format of formats) add(format?.url);
        const meta = (entry as { meta?: unknown }).meta;
        if (meta && typeof meta === 'object') add((meta as { licenceFile?: unknown }).licenceFile);
      }
      feedAddresses.set(index, found);
      names = found;
    }
    return names.has(`/catalog/${rel}`);
  };
  /** Whether a caller may read an instance asset's bytes or record: a partner programme
   *  member exactly what their feed holds (callerSeesAsset, plans/82 M1), anyone else by
   *  the asset's own groups. One rule for every instance-asset route. */
  const instanceAssetReadable = async (user: UserRecord | null | undefined, rec: InstanceAssetRecord): Promise<boolean> =>
    user && isProgrammeScoped(user.groups, user.role) ? callerSeesAsset(user, rec.id) : instanceAssetVisible(rec, user?.groups ?? []);
  /** One answer for a partner programme member, whether a thing is missing or kept from
   *  them, so a refusal never says that something exists (plans/82 M1). */
  const notAvailable = (res: ServerResponse): void => sendError(res, 404, 'NOT_FOUND', 'not available');
  const scopedCaller = (user: { groups: string[]; role?: string } | null | undefined): boolean => !!user && isProgrammeScoped(user.groups, user.role);
  /** Whether a group set's served feed holds an asset, under its current id. The one
   *  question every partner programme check asks (plans/82 M1). */
  const feedHolds = async (groups: string[], rawId: string): Promise<boolean> => {
    const assetId = await resolveAssetAlias(rawId);
    await providersReady;
    return !!(await servedIndex.forCaller({ groups })).index.assets?.some((entry) => entry.id === assetId);
  };
  const callerSeesAsset = async (user: UserRecord, rawId: string): Promise<boolean> => {
    const assetId = await resolveAssetAlias(rawId);
    // A partner programme member sees exactly what their feed holds (plans/82
    // M1): essentials and what their programmes include, never the rest of the
    // pack. Their feed is lifecycle-gated, so they cannot link a scheduled asset.
    if (isProgrammeScoped(user.groups, user.role)) return feedHolds(user.groups, assetId);
    if (assetId.startsWith(INST_PREFIX)) {
      const rec = await store.getInstanceAsset(assetId);
      // A submission that is not live yet is not linkable: it is not in the
      // feed and its bytes do not serve, so a link to it could only ever 403.
      return Boolean(rec && submissionServable(rec) && instanceAssetVisible(rec, user.groups));
    }
    if (assetId.startsWith(EXT_PREFIX)) {
      const [, providerId] = assetId.split('/');
      if (!providerId) return false;
      await providersReady;
      const rec = await store.getProvider(providerId, { includeFragment: false });
      if (!rec || !rec.enabled || !callerSeesProvider(rec, user.groups)) return false;
      return Boolean(await federatedEntry(providerId, assetId));
    }
    return (await loadAssetIndexById(config.instance.pack)).has(assetId);
  };

  /** A filename safe to put in a Content-Disposition header: the minter chose
   *  the target, so nothing from it reaches the header unsanitized. */
  const safeFilename = (raw: string): string =>
    raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 120) || 'asset';

  /** Response headers for linked asset bytes: private, inert, sniff-proof, and
   *  never CDN-cacheable (plans/26 §6) - the same posture as /catalog/*, and
   *  the same INERT_BYTES, which matter most here because this is the one
   *  surface an UNAUTHENTICATED bearer reaches. `attach` is the download
   *  decision: a `download` link attaches, `share` and `embed` serve inline,
   *  and a collection page's per-item button attaches on its own say-so. */
  const linkedAssetHeaders = (
    attach: boolean, mime: string, filename: string, extra: Record<string, string> = {},
  ): Record<string, string> => ({
    'content-type': mime,
    ...INERT_BYTES,
    'cache-control': 'private, max-age=300',
    ...(attach ? { 'content-disposition': `attachment; filename="${safeFilename(filename)}"` } : {}),
    ...extra,
  });

  const refuse = (status: number, code: string, message: string): LinkedSource =>
    ({ kind: 'refused', status, code, message });
  const goneSource = (): LinkedSource => refuse(410, 'ASSET_EXPIRED', 'this asset is no longer available');

  const resolveLinkedSource = async (rawId: string, wanted?: string): Promise<LinkedSource> => {
    const assetId = await resolveAssetAlias(rawId.trim());

    // Instance-owned bytes: straight out of the BlobStore, gated on whichever id
    // governs them (a pin is still governed by its ext/* row).
    if (assetId.startsWith(INST_PREFIX)) {
      const rec = await store.getInstanceAsset(assetId);
      if (!rec) return refuse(404, 'NOT_FOUND', 'no such instance asset');
      // A submission returned after the link was minted stops serving on it,
      // for the same reason a revoked asset does (plans/31 §3).
      if (!submissionServable(rec)) return goneSource();
      const isPin = !rec.exited && !!rec.origin;
      const govId = isPin ? extAssetId(rec.origin!.provider, rec.origin!.remoteId) : assetId;
      if ((await catalogBytesGate(govId, isPin)).blocked) return goneSource();
      const fmt = wanted ?? (rec.entry.formats?.[0]?.format as string | undefined) ?? Object.keys(rec.blobs)[0];
      const blobId = fmt ? rec.blobs[fmt] : undefined;
      if (!blobId || !fmt) return refuse(404, 'NOT_FOUND', 'no such format');
      const name = typeof rec.entry.name === 'string' ? rec.entry.name : assetId.split('/').pop() ?? assetId;
      return { kind: 'blob', blobId, filename: `${name}.${fmt}`, format: fmt };
    }

    // Federated bytes: pin-prefers-local, then the driver - identical to the
    // ext blob route, so a link survives upstream deletion exactly as a member's
    // own fetch does.
    if (assetId.startsWith(EXT_PREFIX)) {
      const [, providerId, remoteId] = assetId.split('/');
      if (!providerId || !remoteId) return refuse(404, 'NOT_FOUND', 'bad federated asset id');
      await providersReady;
      const rec = await store.getProvider(providerId, { includeFragment: false });
      if (!rec) return refuse(404, 'NOT_FOUND', 'no such provider');
      if (!rec.enabled) return refuse(410, 'PROVIDER_DISABLED', 'this provider is disabled');
      if ((await catalogBytesGate(assetId, true)).blocked) return goneSource();
      const entry = await federatedEntry(providerId, assetId);
      const formats = (entry?.formats ?? []) as AssetFormatEntry[];
      const chosen = wanted ? formats.find((f) => f.format === wanted || f.url?.endsWith(`/${wanted}`)) : formats[0];
      const remoteRef = (chosen?.url ?? '').split('/').pop();
      if (!remoteRef) return refuse(404, 'NOT_FOUND', 'no such format');
      const format = String(chosen?.format ?? remoteRef);
      const filename = typeof chosen?.filename === 'string'
        ? chosen.filename
        : `${typeof entry?.name === 'string' ? entry.name : remoteId}.${format}`;
      const size = typeof chosen?.size === 'number' ? chosen.size : undefined;
      const pinned = await store.getInstanceAsset(materializedIdFor(providerId, remoteId));
      const localId = pinned ? pinned.blobs[pinned.refMap?.[remoteRef] ?? remoteRef] : undefined;
      if (localId && await blobs.head(localId)) return { kind: 'blob', blobId: localId, filename, format };
      return { kind: 'remote', provider: rec, remoteId, remoteRef, filename, format, ...(size !== undefined ? { size } : {}) };
    }

    // A pack asset: the file the index points at, read off the pack mount.
    const entry = (await loadAssetIndexById(config.instance.pack)).get(assetId);
    if (!entry) return refuse(404, 'NOT_FOUND', 'no such asset');
    if ((await catalogBytesGate(assetId, false)).blocked) return goneSource();
    const formats = entry.formats ?? [];
    const chosen = wanted ? formats.find((f) => f.format === wanted) : formats[0];
    const relPath = (chosen?.url ?? '').replace(/^\/+/, '').replace(/^catalog\//, '');
    if (!relPath || relPath.includes('..')) return refuse(404, 'NOT_FOUND', 'no such format');
    return {
      kind: 'file',
      absPath: join(config.instance.pack, 'catalog', relPath),
      filename: relPath.split('/').pop() ?? assetId,
      format: String(chosen?.format ?? relPath.split('.').pop() ?? ''),
      ...(typeof chosen?.size === 'number' ? { size: chosen.size } : {}),
    };
  };

  /** Read a resolved source into one Buffer, for the surfaces that cannot
   *  stream (the zip needs each member's CRC and length before its header goes
   *  out). `null` means the bytes could not be had - a driver that answers a
   *  redirect instead of a stream is the one real case, and the archive leaves
   *  that member out rather than the server chasing an upstream URL to
   *  manufacture bytes it was told to redirect for. */
  const readLinkedSource = async (source: LinkedSource): Promise<Buffer | null> => {
    if (source.kind === 'blob') {
      const blob = await blobs.get(source.blobId);
      if (!blob) return null;
      return Buffer.from(await new Response(blob.body as unknown as ReadableStream<Uint8Array>).arrayBuffer());
    }
    if (source.kind === 'file') {
      try {
        return await readFile(source.absPath);
      } catch {
        return null;
      }
    }
    if (source.kind === 'remote') {
      try {
        const blob = await federation.instantiate(source.provider).resolveBlob(source.remoteId, source.remoteRef);
        if (blob.kind === 'redirect') return null;
        return Buffer.from(await new Response(blob.body as unknown as ReadableStream<Uint8Array>).arrayBuffer());
      } catch {
        return null;
      }
    }
    return null;
  };

  /** Stream a resolved source to a bearer. One writer for every bearer-facing
   *  byte route, so the inert headers, the ETag and the attach decision cannot
   *  drift between a single asset link and a collection's per-item download. */
  const streamLinkedSource = async (
    req: IncomingMessage, res: ServerResponse, source: LinkedSource, attach: boolean, restricted = false,
  ): Promise<void> => {
    const accessHeaders: Record<string, string> = restricted ? { 'cache-control': 'private, no-store' } : {};
    if (source.kind === 'refused') return sendError(res, source.status, source.code, source.message);
    if (source.kind === 'blob') {
      const stat = await blobs.head(source.blobId);
      if (!stat) return sendError(res, 404, 'NOT_FOUND', 'no such format');
      const etag = `"${stat.checksum}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag, 'cache-control': 'private, max-age=300', ...accessHeaders });
        res.end();
        return;
      }
      const blob = await blobs.get(source.blobId);
      if (!blob) return sendError(res, 404, 'NOT_FOUND', 'no such format');
      res.writeHead(200, linkedAssetHeaders(attach, blob.stat.contentType, source.filename, {
        etag, 'content-length': String(blob.stat.size), ...accessHeaders,
      }));
      Readable.fromWeb(blob.body as import('node:stream/web').ReadableStream<Uint8Array>).pipe(res);
      return;
    }
    if (source.kind === 'file') {
      let bytes: Buffer;
      try {
        bytes = await readFile(source.absPath);
      } catch {
        return sendError(res, 404, 'NOT_FOUND', 'no such catalog file');
      }
      const etag = `"${sha256Hex(bytes)}"`;
      if (matchesEtag(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { etag, 'cache-control': 'private, max-age=300', ...accessHeaders });
        res.end();
        return;
      }
      res.writeHead(200, linkedAssetHeaders(attach, contentType(source.absPath), source.filename, {
        etag, 'content-length': String(bytes.length), ...accessHeaders,
      }));
      res.end(bytes);
      return;
    }
    try {
      const blob = await federation.instantiate(source.provider).resolveBlob(source.remoteId, source.remoteRef);
      // A redirect hands the bearer the provider's own URL, exactly as the
      // member-facing blob route does - the driver, not us, decides whether a
      // format can be streamed.
      if (blob.kind === 'redirect') {
        await providerDestination(blob.url, config.network.providers, deps.providerResolver);
        res.writeHead(302, { location: blob.url, 'cache-control': 'private, no-store' });
        res.end();
        return;
      }
      res.writeHead(200, linkedAssetHeaders(attach, blob.contentType, source.filename,
        { ...(blob.size !== undefined ? { 'content-length': String(blob.size) } : {}), ...accessHeaders }));
      Readable.fromWeb(blob.body as import('node:stream/web').ReadableStream<Uint8Array>).pipe(res);
    } catch {
      sendError(res, 502, 'PROVIDER_UNAVAILABLE', 'the upstream provider did not return this asset');
    }
  };

  /** Whether the person who made a link may still hand on its target. A link's
   *  exposure is settled when it is made, with one exception: a link a partner
   *  programme member made follows what their programmes include now, so
   *  leaving a programme stops its links (plans/82, Andy decision 8). */
  const programmeMakerStillSees = async (link: LinkRecord, check: (maker: UserRecord) => Promise<boolean>): Promise<boolean> => {
    const maker = await store.getUser(link.createdBy);
    if (!maker || !isProgrammeScoped(maker.groups, maker.role)) return true;
    const effective = await effectivePartner(store, maker);
    return !!effective && check(effective);
  };
  const linkRightsGate = async (link: LinkRecord): Promise<LinkRightsGate | null> => {
    if ((await partnerRightsReady).mode !== 'gate') return null;
    const maker = await effectivePartner(store, await store.getUser(link.createdBy));
    const engine = await loadRightsEngine();
    // Each file is judged as the bytes route serves it: through its alias, so a
    // cutover to an instance file is judged by the instance file's record.
    const targets = link.target.collectionId ? (await store.getCollection(link.target.collectionId))?.members ?? [] : [link.target.assetId ?? ''];
    const resolved = new Map(await Promise.all(targets.map(async (id) => [id, await resolveAssetAlias(id)] as const)));
    if (maker && isProgrammeScoped(maker.groups, maker.role)) {
      const gated = await entriesSeenBy(maker.groups);
      const companies = new Set(maker.groups.filter((g) => g.startsWith('company-')).map((g) => g.slice('company-'.length)));
      return (assetId) => {
        const entry = gated.get(resolved.get(assetId) ?? assetId);
        return entry ? { serve: true, byChoice: rightsAnswer(engine, entry, companies).state === 'held' } : { serve: false, byChoice: false };
      };
    }
    const seen = await entriesSeenBy(maker?.groups ?? []);
    const [marks, licences, pins] = await Promise.all([store.listAssetRightsMarks(), store.listAssetLicences(), pinsNow()]);
    const chosen = new Map((link.target.includeHeld ?? []).map((h) => [h.id, h.fingerprint]));
    const answers = new Map<string, { serve: boolean; byChoice: boolean }>();
    for (const assetId of targets) {
      // The maker's own feed first; a file it no longer lists is read from its
      // source with the marks and licence records composed, as the feed would.
      // A file with no record to judge is not served.
      const id = resolved.get(assetId) ?? assetId;
      let entry = seen.get(id);
      if (!entry) {
        const raw = id.startsWith(EXT_PREFIX) ? await federation.entry(id)
          : id.startsWith(INST_PREFIX) ? (await store.getInstanceAsset(id))?.entry : (await loadAssetIndexById(config.instance.pack)).get(id);
        entry = raw ? composeRightsRecords(engine, [raw], marks, licences)[0] : undefined;
      }
      if (!entry) { answers.set(assetId, { serve: false, byChoice: false }); continue; }
      if (rightsAnswer(engine, entry).state !== 'held') { answers.set(assetId, { serve: true, byChoice: false }); continue; }
      const fingerprint = chosen.get(assetId);
      const byChoice = !!fingerprint && fingerprint === currentFingerprint(engine, entry, 'link', pins);
      answers.set(assetId, { serve: byChoice, byChoice });
    }
    return (assetId) => answers.get(assetId) ?? { serve: false, byChoice: false };
  };
  async function canEditDesignFields(user: UserRecord, session: SessionRecord): Promise<boolean> {
    const [project, grants, overlays] = await Promise.all([store.getProject(session.projectId), store.listGrants(), store.listOverlays()]);
    if (!project || project.archivedAt || user.disabledAt || !accessAtLeast(await wiring.projectAccessOf(user, project, grants), 'editor')) return false;
    if (!evaluate({ userId: user.id, groups: user.groups, role: user.role as Role }, 'session.edit', ['*', 'session:' + session.id, 'project:' + project.id], grants)) return false;
    const overlay = overlays.get('design');
    const types = new Map([['boxes', 'blocks'], ['textDocument', 'longtext']]);
    return ['boxes', 'textDocument'].every(id => {
      const write = id === 'boxes' ? { lane: 'box' as const } : { lane: 'param' as const, value: '' };
      return !inputWriteRefusal({ groups: user.groups, declared: null, types, overlay, isGuest: false }, id, write)
        && !inputWriteRefusal({ groups: [GUEST_GROUP], declared: null, types, overlay, isGuest: true }, id, write);
    });
  }

  mountFieldRoutes(router, { store, workspace: config.instance.name, headers: linkPageHeaders, principal: principalOf, member: memberOf,
    rooms: deps.versionRooms, canEdit: canEditDesignFields,
    canMint: async (user, session) => config.policy.guestLinks.enabled && evaluate({ userId: user.id, groups: user.groups, role: user.role as Role },
      'link.create-guest', linkResourceSelectors({ sessionId: session.id, toolId: session.toolId }), await store.listGrants()),
    stage: async (user, session, reply) => {
      if (Object.values(reply.payload.changes).some(value => typeof value !== 'string') && !evaluate({ userId: user.id, groups: user.groups, role: user.role as Role },
        'session.create', ['*'], await store.listGrants())) throw new FieldRequestError(403, 'Adding a replacement photo requires project file access.');
      return stageFieldPhotos(config, store, blobs, user, session, reply);
    },
    audit: (actor, session, reply) => auditBody(actor, 'session.update', 'session:' + session, { fieldResponse: reply }),
    preview: (link, user, session, value) => fieldPreview(store, blobs, session, value, async id => {
      if (!await callerSeesAsset(user, id)) return null;
      const fileLink = { ...link, target: { ...link.target, assetId: id } };
      const gate = await linkRightsGate(fileLink);
      if (gate && !gate(id).serve || !await reviewedAssetAllowsLink(fileLink, id)) return null;
      const source = await resolveLinkedSource(id);
      if (source.kind === 'refused' || source.kind === 'remote') return null;
      const size = source.kind === 'file' ? (await stat(source.absPath)).size : (await blobs.head(source.blobId))?.size;
      if (!size || size > 16 * 1024 * 1024) return null;
      return readLinkedSource(source);
    }),
  });

  const serveLinkedAsset = async (req: IncomingMessage, res: ServerResponse, link: LinkRecord): Promise<void> => {
    if (!await programmeMakerStillSees(link, (maker) => callerSeesAsset(maker, link.target.assetId ?? ''))) {
      return sendError(res, 410, 'LINK_MAKER_NO_ACCESS', 'the person who made this link no longer has this asset');
    }
    const gate = await linkRightsGate(link);
    if (gate && !gate(link.target.assetId ?? '').serve) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
    if (!await reviewedAssetAllowsLink(link, link.target.assetId ?? '')) return sendError(res, 410, 'ASSET_REVIEW_CHANGED', 'This file or its approved audience changed.');
    const source = await resolveLinkedSource(link.target.assetId ?? '', link.target.format);
    await streamLinkedSource(req, res, source, link.kind === 'download', link.target.audience?.mode === 'restricted' || !!link.pwHash);
  };

  // A placement asks the same gates as a public link that staff made, except
  // that a newly approved version is served as it goes live, because following
  // the piece is what a placement is for. The alias is read once, so every gate
  // judges the file that is served. No maker is named: a placement belongs to
  // the organisation, never to what one person or partner may share.
  const placementSource = async (rawId: string, format: string | undefined): Promise<LinkedSource> => {
    await providersReady;
    const assetId = await resolveAssetAlias(rawId);
    const gate = await linkRightsGate({ id: 'placement', kind: 'embed', target: { assetId }, exp: 0, createdBy: '', createdAt: '' });
    if (gate && !gate(assetId).serve) return refuse(409, 'HELD_BY_LICENCE', 'This file is held back by its licence.');
    const rec = await store.getInstanceAsset(assetId);
    const review = rec?.submission;
    if (review?.sharing && (review.state !== 'live' || !audienceWithin(review.sharing, { mode: 'public' }, false)
      || !(rec!.entry.formats ?? []).every((f) => f.checksum === review.checksum))) {
      return refuse(409, 'AUDIENCE_NOT_APPROVED', 'This file is not approved for a public audience.');
    }
    return resolveLinkedSource(assetId, format);
  };
  mountPlacementRoutes(router, {
    store, baseUrl: config.instance.baseUrl, workspace: config.instance.name,
    manager: (req, res) => requireAction(req, res, 'placement.manage'),
    sees: callerSeesAsset,
    audit: (user, action, id, detail) => audit(`user:${user.id}`, action, `placement:${id}`, detail),
    read: async (assetId, format, maxBytes) => {
      const refused = (status: number, code: string, message: string) => ({ kind: 'refused' as const, status, code, message });
      const source = await placementSource(assetId, format);
      if (source.kind === 'refused') return source;
      if (source.kind === 'remote') return refused(409, 'NOT_LOCAL', 'Pin this file first, so it is served from here.');
      const size = source.kind === 'file' ? (await stat(source.absPath).catch(() => null))?.size : (await blobs.head(source.blobId))?.size;
      if (!size) return refused(404, 'NOT_FOUND', 'no such asset');
      if (size > maxBytes) return refused(409, 'TOO_LARGE', 'This picture is too large to place.');
      const bytes = await readLinkedSource(source);
      return bytes ? { kind: 'bytes' as const, bytes } : refused(404, 'NOT_FOUND', 'no such asset');
    },
  });
  return { scopedCaller, feedHolds, pinsNow, resolveAssetAlias, canEditDesignFields, callerSeesAsset, serveLinkedAsset, programmeMakerStillSees, notAvailable, instanceAssetReadable, feedNamesFile, resolveLinkedSource, linkRightsGate, streamLinkedSource, safeFilename, readLinkedSource };
}
