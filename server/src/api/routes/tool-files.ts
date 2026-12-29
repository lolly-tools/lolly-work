/** Asset versions, web shell files, on-device models and tool files. */
import { type DeliveryClass, cachePolicy, publicStaticDeliveryClass } from '@lolly-tools/core/delivery-v1';
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, normalize } from 'node:path';
import { Readable, pipeline } from 'node:stream';
import type { BlobStore } from '../../blobs/types.ts';
import type { BrandService } from '../../brand/service.ts';
import { createCatalogDelivery, retainedToolBytes } from '../../catalog/delivery.ts';
import type { InstanceAssetRecord } from '../../catalog/instance-assets.ts';
import type { PartnerRightsState } from '../../catalog/rights-mode.ts';
import { loadRightsEngine, rightsAnswer } from '../../catalog/rights.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import { type CatalogCaller, type InstanceTool, callerCanSeeTool, toolDirectoryDigests } from '../../catalog/signing.ts';
import {
  type AssetVersionRecord, backfillVersionOne, headVersionOf, orphanBlobIds, versionsToTrim,
} from '../../catalog/versions.ts';
import { type InstanceConfig, linkKeys } from '../../config/instance.ts';
import type { Principal } from '../../iam/sessions.ts';
import { shellDirectories } from '../../lib/shell-release.ts';
import type { TemplatesOnly } from '../../programmes/templates-only.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import { renderReader } from '../../render/read-ticket.ts';
import { shellStubFor } from '../../shell/share-cards.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { INERT_BYTE_HEADERS, safeFile, sendBytes, sendFile } from '../file-delivery.ts';
import { type Handler, SERVICE_WORKER_CACHE_CONTROL, createRouter, sendError, setDeliveryClass } from '../router.ts';
import { isPublicCanonicalOrigin } from '../shell-docs.ts';
import { shellSecurityHeaders } from '../shell-headers.ts';
import { contentType } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface ToolFileRoutesWiring {
  readonly store: Store;
  readonly partnerRightsReady: Promise<PartnerRightsState>;
  readonly providersReady: Promise<void>;
  readonly servedIndex: ServedIndexer;
  readonly config: InstanceConfig;
  readonly blobs: BlobStore;
  readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly instanceToolsFor: (groups: string[]) => Promise<Map<string, InstanceTool>>;
  readonly templatesOnlyOf: (groups: string[], role?: string) => Promise<TemplatesOnly>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly brand: BrandService;
  readonly linkVerify: ReturnType<typeof linkKeys>;
  readonly principalOf: (req: IncomingMessage) => Promise<Principal | null>;
  readonly catalogDelivery: ReturnType<typeof createCatalogDelivery>;
  readonly router: ReturnType<typeof createRouter>;
}

export function registerToolFileRoutes(wiring: ToolFileRoutesWiring) {
  const { store, partnerRightsReady, providersReady, servedIndex, config, blobs, fetchImpl, instanceToolsFor, templatesOnlyOf, memberOf, brand, linkVerify, principalOf, catalogDelivery, router } = wiring;

  // ── asset versions (plans/31 §6) ──────────────────────────────────────────

  /**
   * One asset's version history, oldest first. An asset that has never been
   * versioned answers with a SYNTHESIZED version 1 built from the record
   * itself, so every surface can speak in version numbers from the first day
   * without migration 0020 having to backfill a row for every asset that
   * predates it. The row is written for real the moment a second version
   * arrives (submit.ts), which is the only point at which it starts to matter.
   */
  const assetVersionRows = async (rec: InstanceAssetRecord): Promise<AssetVersionRecord[]> => {
    const rows = await store.listAssetVersions(rec.id);
    return rows.length ? rows : [backfillVersionOne(rec)];
  };

  /**
   * Which stored versions of an instance file a partner may read with the
   * licence gate on (plans/82 M4), or null for everyone else. A file their
   * feed holds on its own licence: every version, since the licence names the
   * asset. A file it holds only through a share anyway choice: the versions
   * whose bytes are the head's, the bytes the choice was made against.
   */
  const versionsAllowedFor = async (user: UserRecord | null | undefined, id: string): Promise<((row: AssetVersionRecord) => boolean) | null> => {
    if (!user || !isProgrammeScoped(user.groups, user.role) || (await partnerRightsReady).mode !== 'gate') return null;
    await providersReady;
    const entry = (await servedIndex.forCaller({ groups: user.groups })).index.assets?.find((e) => e.id === id);
    if (!entry) return () => false;
    const companies = new Set(user.groups.filter((g) => g.startsWith('company-')).map((g) => g.slice('company-'.length)));
    if (rightsAnswer(await loadRightsEngine(), entry, companies).state !== 'held') return () => true;
    // The feed states a checksum as `sha256-<base64>`, a version row as hex.
    const sri = (c: string | undefined): string => (c && /^[0-9a-f]{64}$/i.test(c) ? `sha256-${Buffer.from(c, 'hex').toString('base64')}` : c ?? '');
    const head = new Map((entry.formats ?? []).map((f) => [f.format, sri((f as { checksum?: string }).checksum)]));
    return (row) => row.formats.length === head.size && row.formats.every((f) => !!f.checksum && head.get(f.format) === sri(f.checksum));
  };

  /**
   * Apply `policy.catalog.versionKeep` to one asset, returning how many
   * versions it dropped. Two things are never trimmed: the HEAD (a rollback
   * deliberately makes an old version current, and retention must not delete
   * the bytes the asset is serving) and anything on a HELD asset, because in
   * this codebase a hold only ever preserves availability - the same reason it
   * refuses revocation and an explicit version delete.
   */
  const trimVersionHistory = async (rec: InstanceAssetRecord): Promise<number> => {
    const keep = config.policy.catalog.versionKeep;
    if (keep <= 0) return 0;
    if ((await store.getLifecycle(rec.id))?.hold) return 0;
    const rows = await store.listAssetVersions(rec.id);
    const drop = versionsToTrim(rows, headVersionOf(rec), keep);
    if (!drop.length) return 0;
    const dropped = new Set(drop.map((r) => r.version));
    const surviving = rows.filter((r) => !dropped.has(r.version));
    for (const row of drop) await store.deleteAssetVersion(rec.id, row.version);
    // Blobs go only after the rows that named them, and only when no surviving
    // version still points at the same bytes.
    for (const blobId of orphanBlobIds(drop, surviving)) await blobs.delete(blobId);
    return drop.length;
  };

  // ── the Lolly web shell's files (instance.shellDir) ─────────────────────
  // Defined ahead of the routes because two of them hand over to it: the bare
  // `/tools` gallery route (the `/tools/*` file route below also matches it) and
  // the SPA fallback registered last. Absent shellDir → null, and neither does.
  const shellDir = config.instance.shellDir;
  const serveShell = shellDir ? async (req: IncomingMessage, res: ServerResponse, rel: string): Promise<void> => {
    const directories = shellDirectories(config.instance), active = directories[0]!;
    const clean = normalize(rel.replace(/^\/+/, '')).replace(/^(\.\.[/\\])+/, '');
    if (clean.includes('..')) return sendError(res, 400, 'INVALID_INPUT', 'bad path');
    // A path ending in a file extension is a real asset, and so is a file the dist
    // really has without one (pdf.js ships LICENSE files; answering those with the
    // app page failed the shell's "Download the app" for offline use). Anything
    // else is an SPA route: a tool or a view answers the shell build's landing
    // stub, whose head carries that page's share card (shell/share-cards.ts);
    // every other route answers index.html, and the shell routes from there. Docs
    // paths never get here: serveShellDocs answers them first, from the same
    // info/ pages.
    const asset = /\.[a-z0-9]+$/i.test(clean) || (!!clean && clean !== '.' && !!await safeFile(active, clean));
    const target = clean === '.well-known/lolly.json' ? 'info/well-known-lolly.json'
      : asset && clean ? clean : (shellStubFor(clean, (r) => existsSync(join(active, r))) ?? 'index.html');
    const delivery: DeliveryClass = publicStaticDeliveryClass('/' + target);
    setDeliveryClass(res, delivery);
    const policy = cachePolicy(delivery);
    for (const directory of delivery === 'public-immutable' ? directories : [active]) {
      if (await sendFile(req, res, directory, target, { contentType: contentType(target), ranges: true,
        headers: { ...shellSecurityHeaders(rel, undefined, config.instance.connectorOrigins),
          ...(isPublicCanonicalOrigin(config.instance.baseUrl) ? {} : { 'x-robots-tag': 'noindex, nofollow' }),
          'cache-control': target === 'sw.js' ? SERVICE_WORKER_CACHE_CONTROL : policy.cacheControl } })) return;
    }
    sendError(res, 404, 'NOT_FOUND', asset ? 'no such file' : 'shell index not found: check instance.shellDir');
  } : null;

  // ── on-device models (instance.modelOrigin) ─────────────────────────────
  // The shell fetches its models at /models/<family>[@<hash>]/<file>. A dist that
  // carries them answers from disk. The public build does not (1.2 GB of weights
  // live on the release host), and this server used to answer 404, so every model
  // download on such an instance failed (lolly.ing, 2026-10-19). What the dist
  // cannot answer goes to modelOrigin the way lolly.tools' own proxy sends it: the
  // browser stays same-origin, so there is no CORS preflight, and Range, If-Range
  // and the validators pass through, so an interrupted download resumes.
  const MODEL_PATH = /^models\/[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+[\]-]+)+$/;
  const MODEL_FORWARD = ['range', 'if-range', 'if-none-match', 'if-modified-since'] as const;
  const MODEL_REPLY = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'] as const;
  /** How long the model host has to start answering; the body itself may take minutes. */
  const MODEL_HEADERS_TIMEOUT_MS = 30_000;
  const serveModel = async (req: IncomingMessage, res: ServerResponse, rel: string): Promise<void> => {
    if (!MODEL_PATH.test(rel) || rel.split('/').some(part => part === '.' || part === '..')) return sendError(res, 404, 'NOT_FOUND', 'no such model file');
    // A content-addressed path (`<family>@<hash>/`) never changes under its name.
    const delivery: DeliveryClass = /^models\/[^/]+@[0-9a-f]{16}\//.test(rel) ? 'public-immutable' : 'public-revalidate';
    setDeliveryClass(res, delivery);
    const cacheControl = cachePolicy(delivery).cacheControl;
    if (shellDir && await sendFile(req, res, shellDirectories(config.instance)[0]!, rel, { contentType: contentType(rel), ranges: true, compression: false,
      headers: { 'x-content-type-options': 'nosniff', 'cache-control': cacheControl } })) return;
    const origin = config.instance.modelOrigin;
    if (!origin) return sendError(res, 404, 'NOT_FOUND', 'no such model file');
    // Identity bytes, so the length, the ranges and the bytes passed on are the
    // host's own (fetch would otherwise decode a compressed body behind them).
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };
    for (const name of MODEL_FORWARD) { const value = req.headers[name]; if (typeof value === 'string') headers[name] = value; }
    const abort = new AbortController();
    const slow = setTimeout(() => abort.abort(), MODEL_HEADERS_TIMEOUT_MS);
    res.on('close', () => abort.abort());
    let upstream: Response;
    try {
      upstream = await fetchImpl(`${origin}/${rel}`, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, redirect: 'error', signal: abort.signal });
    } catch {
      return sendError(res, 502, 'MODEL_HOST_UNREACHABLE', 'the model host did not answer');
    } finally {
      clearTimeout(slow);
    }
    if (upstream.status === 404 || upstream.status === 410) return sendError(res, 404, 'NOT_FOUND', 'no such model file');
    if (![200, 206, 304, 416].includes(upstream.status)) return sendError(res, 502, 'MODEL_HOST_ERROR', `the model host answered ${upstream.status}`);
    const reply: Record<string, string> = { ...INERT_BYTE_HEADERS, 'cache-control': cacheControl };
    for (const name of MODEL_REPLY) { const value = upstream.headers.get(name); if (value) reply[name] = value; }
    if (upstream.headers.get('content-encoding')) delete reply['content-length'];
    res.writeHead(upstream.status, reply);
    if (req.method === 'HEAD' || !upstream.body || upstream.status === 304) { res.end(); return; }
    pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), res, () => { /* the client left, or the host stopped mid-file */ });
  };

  // ── tool files (pack mount, the tool index's own per-caller visibility) ────
  // The shell fetches `/tools/<id>/<file>` from its own origin. Served from the
  // pack so the files agree with the tool index (the pack's, filtered per caller)
  // rather than with whatever profile the shell dist was built on, and so a tool
  // the caller's groups cannot see is not fetchable by URL: it answers 404, the
  // same absence the index shows. A guest may fetch the tool its link opens.
  // `tools` is a reserved prefix below, so the dist's copy is never consulted.
  /** The caller a tool feed, tool file or tool sidecar is filtered for: the
   *  overlays and the `tool.use` grants together, so these surfaces hide and
   *  show exactly the tools org-config and Preview do. */
  const catalogCallerOf = async (
    user: { id?: string; groups: string[]; role?: string } | null | undefined,
    guestToolId?: string,
  ): Promise<CatalogCaller> => {
    const instanceTools = guestToolId ? undefined : await instanceToolsFor(user?.groups ?? []);
    const templatesOnly = guestToolId ? undefined : await templatesOnlyOf(user?.groups ?? [], user?.role);
    return {
      overlays: await store.listOverlays(), groups: user?.groups ?? [], grants: await store.listGrants(),
      ...(user?.id ? { userId: user.id } : {}), ...(user?.role ? { role: user.role } : {}), ...(guestToolId ? { guestToolId } : {}),
      ...(instanceTools?.size ? { instanceTools } : {}),
      ...(templatesOnly?.size ? { templatesOnly: new Set(templatesOnly.keys()) } : {}),
    };
  };
  const serveTool: Handler = async (req, res, ctx) => {
    // The bare `/tools` is the app's gallery route, not a tool file.
    if (!ctx.params['*'] && serveShell) return serveShell(req, res, 'tools');
    const user = await memberOf(req) ?? renderReader(req, brand.current()!.revision, linkVerify);
    const p = await principalOf(req);
    if (config.policy.defaultAccessMode === 'gated' && !user && p?.kind !== 'guest') {
      return sendError(res, 401, 'UNAUTHORIZED', 'this deployment is sign-in gated');
    }
    const rel = normalize(ctx.params['*'] ?? '').replace(/^(\.\.[/\\])+/, '');
    if (!rel || rel.includes('..')) return sendError(res, 400, 'INVALID_INPUT', 'bad path');
    const rawId = rel.split(/[/\\]/, 1)[0] ?? '';
    const addressed = /^([a-z0-9-]+)@([0-9a-f]{16})$/i.exec(rawId);
    const toolId = (addressed?.[1] ?? rawId).toLowerCase();
    if (!/^[a-z0-9-]+$/i.test(toolId)) return sendError(res, 400, 'INVALID_INPUT', 'bad tool id');
    if (!user && p?.kind === 'guest' && p.guest.toolId !== toolId) return sendError(res, 404, 'NOT_FOUND', 'no such tool file');
    const guestTool = p?.kind === 'guest' && p.guest.toolId === toolId;
    const toolCaller = await catalogCallerOf(user, guestTool ? toolId : undefined);
    if (!guestTool && !callerCanSeeTool(toolCaller, toolId)) {
      return sendError(res, 404, 'NOT_FOUND', 'no such tool file');
    }
    const instanceTool = guestTool ? undefined : toolCaller.instanceTools?.get(toolId);
    if (instanceTool) {
      // A rules tool's files are this workspace's own build, held in memory.
      if (addressed && toolDirectoryDigests(instanceTool.digests)[toolId]?.slice(0, 16) !== addressed[2]!.toLowerCase()) return sendError(res, 404, 'NOT_FOUND', 'no such tool release');
      const file = instanceTool.files.get(rel.slice(rawId.length + 1).replace(/\\/g, '/'));
      if (!file) return sendError(res, 404, 'NOT_FOUND', 'no such tool file');
      // An author chose some of these bytes, so a tab opened on one gets no origin.
      // The app reads the same files with fetch, as an image or as a font, and a
      // document policy does not touch those.
      sendBytes(req, res, file, { contentType: contentType(rel), ranges: true, headers: { ...INERT_BYTE_HEADERS, 'cache-control': cachePolicy('instance-private').cacheControl } });
      return;
    }
    // The pack's own tools: the operator installed them, so they keep a normal
    // document policy, and the browser holds to the type stated here.
    const packHeaders = { 'x-content-type-options': 'nosniff', 'cache-control': cachePolicy('instance-private').cacheControl };
    if (addressed) {
      const view = await catalogDelivery.current(config.instance.pack, toolCaller);
      if (!view || !JSON.parse(view.tools.bytes.toString()).tools?.some((tool: { id: string }) => tool.id === toolId)) return sendError(res, 404, 'NOT_FOUND', 'no such tool release');
      const retained = await retainedToolBytes(config.instance.pack, rel);
      if (retained) { sendBytes(req, res, retained.bytes, { contentType: contentType(rel), modified: retained.modified, ranges: true, headers: packHeaders }); return; }
      const logicalPath = `${toolId}${rel.slice(rawId.length)}`;
      if (view.toolDirs[toolId]?.slice(0, 16) !== addressed[2] || !view.files[logicalPath]) return sendError(res, 404, 'NOT_FOUND', 'no such tool release');
    }
    const logical = `${toolId}${rel.slice(rawId.length)}`;
    if (!await sendFile(req, res, join(config.instance.pack, 'tools'), logical, { contentType: contentType(logical), ranges: true, headers: packHeaders })) return sendError(res, 404, 'NOT_FOUND', 'no such tool file');
  };
  router.add('GET', '/tools/*', serveTool, { delivery: 'instance-private' });
  router.add('HEAD', '/tools/*', serveTool, { delivery: 'instance-private' });
  return { assetVersionRows, trimVersionHistory, catalogCallerOf, versionsAllowedFor, serveShell, shellDir, serveModel };
}
