// SPDX-License-Identifier: MPL-2.0
/**
 * Placements: one public address or embed that always shows the current
 * approved version of a piece, until it is moved, ends or is withdrawn.
 *
 * GET /p/:id needs no sign-in. It answers the piece, else the replacement, else
 * a plain notice picture, so a page that embeds the address never shows a
 * broken image. Answers may be reused for CACHE_SECONDS, which is how long a
 * change can take to show.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendError, sendJson, setDeliveryClass, type createRouter } from '../api/router.ts';
import { INERT_BYTE_HEADERS, matchesEtag } from '../api/file-delivery.ts';
import { sniffBytes } from '../catalog/sniff.ts';
import { randomId, sha256Hex } from '../lib/crypto.ts';
import type { Store, UserRecord } from '../store/types.ts';
import { placementState, type PlacementRecord, type PlacementUse, type PlacementUseRow } from './types.ts';

export const CACHE_SECONDS = 60;
const USE_FLUSH_MS = 10_000;
const MAX_PENDING_USE = 2_000;
const MAX_BYTES = 32 * 1024 * 1024;
// A checked picture is kept for a few seconds, so a busy page costs one check, not one per visitor.
const KEEP_MS = 5_000;
const KEEP_BYTES = 64 * 1024 * 1024;
const ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;

type Refused = { kind: 'refused'; status: number; code: string; message: string };
interface Picture { kind: 'picture'; bytes: Buffer; contentType: string; etag: string; width?: number; height?: number }
export interface PlacementDeps {
  store: Store;
  baseUrl: string;
  workspace: string;
  /** The signed-in manager, or null once a refusal was sent. */
  manager(req: IncomingMessage, res: ServerResponse): Promise<UserRecord | null>;
  sees(user: UserRecord, assetId: string): Promise<boolean>;
  /** The piece's bytes once every public gate allowed them, or why not. */
  read(assetId: string, format: string | undefined, maxBytes: number): Promise<{ kind: 'bytes'; bytes: Buffer } | Refused>;
  audit(user: UserRecord, action: string, id: string, detail: Record<string, unknown>): Promise<unknown>;
}

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function noticeSvg(width = 640, height = 360): string {
  const size = Math.max(10, Math.round(Math.min(width / 14, height / 5, 28)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="No longer available">`
    + `<rect width="100%" height="100%" fill="#f2f2f2"/><text x="50%" y="50%" text-anchor="middle" dominant-baseline="central" font-family="system-ui, sans-serif" font-size="${size}" fill="#595959">No longer available</text></svg>`;
}

export function embedHtml(url: string, p: PlacementRecord): string {
  const size = p.width && p.height ? ` width="${p.width}" height="${p.height}"` : '';
  return `<img src="${escapeHtml(url)}" alt="${escapeHtml(p.alt)}"${size} style="max-width:100%;height:auto" loading="lazy">`;
}

interface Edit { name?: string; assetId?: string; format?: string | null; alt?: string; endsAt?: string | null; replacementAssetId?: string | null; withdrawn?: boolean; revision?: number }
function parseEdit(body: unknown): Edit | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'send a JSON object';
  const b = body as Record<string, unknown>;
  const known = ['name', 'assetId', 'format', 'alt', 'endsAt', 'replacementAssetId', 'withdrawn', 'revision'];
  const unknown = Object.keys(b).find((key) => !known.includes(key));
  if (unknown) return `unknown field: ${unknown.slice(0, 40)}`;
  const text = (key: string, max: number, empty = false): string | null =>
    b[key] === undefined || (typeof b[key] === 'string' && (b[key] as string).trim().length <= max && (empty || (b[key] as string).trim()))
      ? null : `${key} is text, at most ${max} characters`;
  const asset = (key: string): string | null => typeof b[key] === 'string' && ASSET_ID.test(b[key] as string) && !(b[key] as string).includes('..') ? null : `${key} must be a catalog asset id`;
  const problem = text('name', 120) ?? text('alt', 1000, true)
    ?? (b.assetId !== undefined ? asset('assetId') : null)
    ?? (b.replacementAssetId !== undefined && b.replacementAssetId !== null ? asset('replacementAssetId') : null)
    ?? (b.format !== undefined && b.format !== null && !(typeof b.format === 'string' && /^[A-Za-z0-9@._-]{1,40}$/.test(b.format)) ? 'format must name one of the file formats' : null)
    ?? (b.endsAt !== undefined && b.endsAt !== null && !(typeof b.endsAt === 'string' && /^\d{4}-\d\d-\d\dT/.test(b.endsAt) && Number.isFinite(Date.parse(b.endsAt))) ? 'endsAt must be an ISO date and time, or null' : null)
    ?? (b.withdrawn !== undefined && typeof b.withdrawn !== 'boolean' ? 'withdrawn must be true or false' : null)
    ?? (b.revision !== undefined && !Number.isInteger(b.revision) ? 'revision must be a whole number' : null);
  if (problem) return problem;
  return {
    ...b,
    ...(typeof b.name === 'string' ? { name: b.name.trim() } : {}),
    ...(typeof b.alt === 'string' ? { alt: b.alt.trim() } : {}),
    ...(typeof b.endsAt === 'string' ? { endsAt: new Date(b.endsAt).toISOString() } : {}),
  } as Edit;
}

export function mountPlacementRoutes(router: ReturnType<typeof createRouter>, deps: PlacementDeps): void {
  const { store } = deps;
  const base = new URL(deps.baseUrl);
  const root = deps.baseUrl.replace(/\/+$/, '');
  const urlOf = (id: string): string => `${root}/p/${id}`;
  const oembedOf = (id: string): string => `${root}/api/oembed?url=${encodeURIComponent(urlOf(id))}`;

  // Loads are added up in memory and written every few seconds, so a busy page
  // does not write once per visitor. A restart can lose the last few seconds.
  const pending = new Map<string, PlacementUseRow>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let writing: Promise<void> | null = null;
  const add = (row: PlacementUseRow): void => {
    const key = `${row.id} ${row.host}`, held = pending.get(key);
    if (!held && pending.size >= MAX_PENDING_USE) return;
    pending.set(key, { ...row, loads: row.loads + (held?.loads ?? 0), at: held && held.at > row.at ? held.at : row.at });
    timer ??= setTimeout(() => { timer = null; void flush(); }, USE_FLUSH_MS);
    timer.unref?.();
  };
  const write = async (): Promise<void> => {
    const rows = [...pending.values()];
    pending.clear();
    // One row at a time, so a failure puts back only what was not written.
    for (const [i, row] of rows.entries()) {
      try { await store.addPlacementUse([row]); } catch { rows.slice(i).forEach(add); return; }
    }
  };
  const flush = (): Promise<void> => writing ??= write().finally(() => { writing = null; });
  const count = (req: IncomingMessage, id: string): void => {
    let host = '';
    try { host = new URL(String(req.headers.referer ?? '')).host.toLowerCase().slice(0, 253); } catch { /* no site named */ }
    if (host === base.host.toLowerCase()) return;
    add({ id, host, loads: 1, at: new Date().toISOString() });
  };

  const kept = new Map<string, { until: number; size: number; picture: Promise<Picture | Refused> }>();
  const readPicture = async (assetId: string, format?: string): Promise<Picture | Refused> => {
    const got = await deps.read(assetId, format, MAX_BYTES);
    if (got.kind === 'refused') return got;
    const seen = sniffBytes(got.bytes);
    if (!seen.contentType.startsWith('image/')) return { kind: 'refused', status: 400, code: 'NOT_A_PICTURE', message: 'A placement shows a picture.' };
    return { kind: 'picture', bytes: got.bytes, contentType: seen.contentType, etag: `"${sha256Hex(got.bytes)}"`,
      ...(seen.width ? { width: seen.width } : {}), ...(seen.height ? { height: seen.height } : {}) };
  };
  /** The picture for the public, shared by requests that arrive close together. */
  const publicPicture = (assetId: string, format?: string): Promise<Picture | Refused> => {
    const key = `${assetId} ${format ?? ''}`, now = Date.now();
    const hit = kept.get(key);
    if (hit && hit.until > now) return hit.picture;
    for (const [k, entry] of kept) if (entry.until <= now) kept.delete(k);
    const entry = { until: now + KEEP_MS, size: 0, picture: readPicture(assetId, format) };
    kept.set(key, entry);
    entry.picture.then((picture) => {
      entry.size = picture.kind === 'picture' ? picture.bytes.length : 0;
      let total = [...kept.values()].reduce((sum, e) => sum + e.size, 0);
      for (const [k, e] of kept) { if (total <= KEEP_BYTES) break; kept.delete(k); total -= e.size; }
    }, () => { if (kept.get(key) === entry) kept.delete(key); });
    return entry.picture;
  };

  const wire = (p: PlacementRecord, use?: PlacementUse) => ({
    ...p, state: placementState(p), url: urlOf(p.id), embed: embedHtml(urlOf(p.id), p),
    loads: use?.loads ?? 0, lastLoadedAt: use?.lastAt ?? null, sites: use?.sites ?? [],
  });

  /** The picture's size, or the refusal: a placement holds a picture its manager can see and the public may. */
  const check = async (user: UserRecord, assetId: string, format?: string): Promise<{ width?: number; height?: number } | Refused> => {
    if (!await deps.sees(user, assetId)) return { kind: 'refused', status: 403, code: 'FORBIDDEN', message: 'you cannot see this asset' };
    const got = await readPicture(assetId, format);
    return got.kind === 'refused' ? got : { ...(got.width ? { width: got.width } : {}), ...(got.height ? { height: got.height } : {}) };
  };

  router.add('GET', '/api/v1/placements', async (req, res) => {
    if (!await deps.manager(req, res)) return;
    await flush();
    const [placements, use] = await Promise.all([store.listPlacements(), store.placementUse()]);
    placements.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    sendJson(res, 200, { placements: placements.map((p) => wire(p, use.get(p.id))) });
  }, { delivery: 'person-private' });

  const save = async (req: IncomingMessage, res: ServerResponse, id: string | null): Promise<void> => {
    const user = await deps.manager(req, res);
    if (!user) return;
    const edit = parseEdit(await readJson(req));
    if (typeof edit === 'string') return sendError(res, 400, 'INVALID_INPUT', edit);
    const before = id ? await store.getPlacement(id) : null;
    if (id && !before) return sendError(res, 404, 'NOT_FOUND', 'no such placement');
    if (before && edit.revision !== before.revision) return sendError(res, 409, 'PLACEMENT_CHANGED', 'Someone changed this placement. Reload to see it.');
    if (!before && (!edit.name || !edit.assetId || edit.alt === undefined)) return sendError(res, 400, 'INVALID_INPUT', 'name, assetId and alt are required; alt may be empty for a decorative picture');

    const assetId = edit.assetId ?? before!.assetId;
    // A new piece starts at its own first format unless one was named.
    const format = edit.format !== undefined ? edit.format ?? undefined : assetId === before?.assetId ? before.format : undefined;
    const moved = !before || assetId !== before.assetId || format !== before.format;
    const now = new Date().toISOString();
    const endsAt = edit.endsAt === undefined ? before?.endsAt : edit.endsAt ?? undefined;
    const withdrawnAt = edit.withdrawn === undefined ? before?.withdrawnAt : edit.withdrawn ? before?.withdrawnAt ?? now : undefined;
    // Bringing an address back, from withdrawal or by a later end date, shows its piece in public again, so it is checked as a new choice.
    const restored = !!before && placementState(before) !== 'live' && placementState({ ...before, endsAt, withdrawnAt } as PlacementRecord) === 'live';
    let size: { width?: number; height?: number } = { ...(before?.width ? { width: before.width } : {}), ...(before?.height ? { height: before.height } : {}) };
    if (moved || restored) {
      const checked = await check(user, assetId, format);
      if ('kind' in checked) return sendError(res, checked.status, checked.code, checked.message);
      size = checked;
    }
    const replacementAssetId = edit.replacementAssetId === undefined ? before?.replacementAssetId : edit.replacementAssetId ?? undefined;
    if (replacementAssetId === assetId) return sendError(res, 400, 'INVALID_INPUT', 'the replacement must be a different piece');
    if (replacementAssetId && (replacementAssetId !== before?.replacementAssetId || moved || restored)) {
      const checked = await check(user, replacementAssetId);
      if ('kind' in checked) return sendError(res, checked.status, checked.code, `Replacement: ${checked.message}`);
    }
    const after: PlacementRecord = {
      id: before?.id ?? randomId(10), name: edit.name ?? before!.name, assetId, ...(format ? { format } : {}), alt: edit.alt ?? before!.alt, ...size,
      ...(endsAt ? { endsAt } : {}), ...(withdrawnAt ? { withdrawnAt } : {}), ...(replacementAssetId ? { replacementAssetId } : {}),
      setBy: moved || restored || replacementAssetId !== before?.replacementAssetId ? user.id : before!.setBy,
      createdAt: before?.createdAt ?? now, updatedAt: now, revision: (before?.revision ?? 0) + 1,
    };
    if (!await store.savePlacement(after, before?.revision ?? null)) return sendError(res, 409, 'PLACEMENT_CHANGED', 'Someone changed this placement. Reload to see it.');
    const action = !before ? 'placement.create' : !before.withdrawnAt && withdrawnAt ? 'placement.withdraw' : restored ? 'placement.restore' : moved ? 'placement.move' : 'placement.edit';
    await deps.audit(user, action, after.id, before ? { before, after } : { after });
    sendJson(res, before ? 200 : 201, wire(after, before ? (await store.placementUse()).get(after.id) : undefined));
  };
  router.add('POST', '/api/v1/placements', (req, res) => save(req, res, null));
  router.add('PATCH', '/api/v1/placements/:id', (req, res, ctx) => save(req, res, ctx.params.id as string));

  /** Seconds a live answer may be reused: never past the end. */
  const reuseFor = (p: PlacementRecord): number =>
    p.endsAt ? Math.max(0, Math.min(CACHE_SECONDS, Math.floor((Date.parse(p.endsAt) - Date.now()) / 1000))) : CACHE_SECONDS;

  const show = async (req: IncomingMessage, res: ServerResponse, id: string, preview: boolean): Promise<void> => {
    const p = await store.getPlacement(id);
    if (!p) return sendError(res, 404, 'NOT_FOUND', 'no such placement');
    if (!preview) count(req, p.id);
    let picture: Picture | Refused | null = placementState(p) === 'live' ? await publicPicture(p.assetId, p.format) : null;
    // Read again after the wait, so a slow answer never shows a piece past its end.
    if (placementState(p) !== 'live') picture = null;
    const live = picture?.kind === 'picture';
    if (!live && p.replacementAssetId) picture = await publicPicture(p.replacementAssetId);
    setDeliveryClass(res, 'link', { boundedAgeSec: live ? reuseFor(p) : CACHE_SECONDS });
    // Pages with cross-origin isolation may embed the picture too.
    res.setHeader('cross-origin-resource-policy', 'cross-origin');
    res.setHeader('link', `<${oembedOf(p.id)}>; rel="alternate"; type="application/json+oembed"`);
    // The notice answers 200, because some sites and mail programs drop the picture of an error answer.
    const body = picture?.kind === 'picture' ? picture.bytes : Buffer.from(noticeSvg(p.width, p.height));
    const etag = picture?.kind === 'picture' ? picture.etag : `"${sha256Hex(body)}"`;
    if (matchesEtag(req.headers['if-none-match'], etag)) { res.writeHead(304, { ...INERT_BYTE_HEADERS, etag }); res.end(); return; }
    res.writeHead(200, { ...INERT_BYTE_HEADERS, etag, 'content-type': picture?.kind === 'picture' ? picture.contentType : 'image/svg+xml', 'content-length': String(body.length) });
    res.end(body);
  };
  router.add('GET', '/p/:id', (req, res, ctx) => show(req, res, ctx.params.id as string, ctx.url.searchParams.has('preview')), { delivery: 'link' });

  // oEmbed 1.0, "photo". Reads nothing a holder of the address could not already see.
  router.add('GET', '/api/oembed', async (_req, res, ctx) => {
    res.setHeader('access-control-allow-origin', '*');
    if ((ctx.url.searchParams.get('format') ?? 'json') !== 'json') return sendError(res, 501, 'FORMAT_NOT_SUPPORTED', 'this endpoint answers JSON only');
    let id: string | undefined;
    try {
      const asked = new URL(ctx.url.searchParams.get('url') ?? '');
      if (asked.host === base.host && asked.href.startsWith(`${root}/p/`)) id = /^[A-Za-z0-9_-]+$/.exec(asked.pathname.slice(new URL(`${root}/p/`).pathname.length))?.[0];
    } catch { /* not an address */ }
    const p = id ? await store.getPlacement(id) : null;
    const picture = p && placementState(p) === 'live' ? await publicPicture(p.assetId, p.format) : null;
    if (!p || picture?.kind !== 'picture') return sendError(res, 404, 'NOT_FOUND', 'no such placement');
    setDeliveryClass(res, 'link', { boundedAgeSec: reuseFor(p) });
    const limit = (key: string): number => { const n = Number(ctx.url.searchParams.get(key)); return Number.isFinite(n) && n > 0 ? n : Infinity; };
    const width = picture.width ?? p.width ?? 640, height = picture.height ?? p.height ?? 360;
    const scale = Math.min(1, limit('maxwidth') / width, limit('maxheight') / height);
    sendJson(res, 200, {
      version: '1.0', type: 'photo', url: urlOf(p.id), width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
      title: p.alt || p.name, provider_name: deps.workspace, provider_url: root, cache_age: reuseFor(p),
    });
  }, { delivery: 'link' });
}
