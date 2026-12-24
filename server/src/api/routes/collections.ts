/** Collections and catalog lifecycle. */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { buildActivity } from '../../activity/feed.ts';
import { agentDashboard } from '../../agents/dashboard.ts';
import type { AuditEvent } from '../../audit/chain.ts';
import type { BlobStore } from '../../blobs/types.ts';
import { type CollectionRecord, normalizeCollection, sortCollections } from '../../catalog/collections.ts';
import { type CredentialRow, detectCredential } from '../../catalog/credentials.ts';
import type { Federation } from '../../catalog/federation.ts';
import { type AssetIndexEntry, type LifecycleRow, assetState } from '../../catalog/lifecycle.ts';
import { pinAsset } from '../../catalog/materialize.ts';
import { EXT_PREFIX } from '../../catalog/providers/types.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import { displayName } from '../../iam/member.ts';
import type { Logger } from '../../observability/log.ts';
import { currentOffloadAlerts } from '../../observability/offload-trigger.ts';
import { activityAvailable } from '../../policy/activity.ts';
import { isProgrammeScoped } from '../../programmes/types.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import type { AppDeps } from '../app.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface CollectionRoutesWiring {
  readonly callerSeesCollection: (user: { groups: string[]; role?: string; }, collection: CollectionRecord) => boolean;
  readonly router: ReturnType<typeof createRouter>;
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly store: Store;
  readonly providersReady: Promise<void>;
  readonly callerSeesAsset: (user: UserRecord, rawId: string) => Promise<boolean>;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly feedHolds: (groups: string[], rawId: string) => Promise<boolean>;
  readonly federation: Federation;
  readonly loadAssetIndexById: (pack: string) => Promise<Map<string, AssetIndexEntry>>;
  readonly config: InstanceConfig;
  readonly blobs: BlobStore;
  readonly log: Logger;
  readonly deps: AppDeps;
  readonly lifecycleView: (r: LifecycleRow, now: number) => Promise<Record<string, unknown>>;
  readonly isPinned: (assetId: string) => Promise<boolean>;
}

export function registerCollectionRoutes(wiring: CollectionRoutesWiring) {
  const { callerSeesCollection, router, requireAction, store, providersReady, callerSeesAsset, audit, feedHolds, federation, loadAssetIndexById, config, blobs, log, deps, lifecycleView, isPinned } = wiring;

  // ── collections (plans/31 §5) ─────────────────────────────────────────────
  // A named, ORDERED set of catalog assets with group visibility. Two surfaces,
  // deliberately different: THIS one is the curator's, gated on
  // `catalog.collection.manage` and showing the set as curated; the per-caller
  // FEED (`/catalog/assets/index.json`) is every member's, showing the
  // collections their groups admit with members narrowed to what they are
  // already being served. Neither is derived from the other.

  // A partner programme member trusted with collections curates only the ones
  // their programme sees, never the workspace's own (plans/82 M1): the grant says
  // what they may do, the programme says to what.
  const curates = (user: UserRecord, rec: CollectionRecord): boolean => !isProgrammeScoped(user.groups, user.role) || callerSeesCollection(user, rec);

  router.add('GET', '/api/v1/catalog/collections', async (req, res) => {
    const user = await requireAction(req, res, 'catalog.collection.manage');
    if (!user) return;
    sendJson(res, 200, { collections: sortCollections((await store.listCollections()).filter((rec) => curates(user, rec))) }, { 'cache-control': 'private, no-store' });
  });

  router.add('GET', '/api/v1/catalog/collections/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.collection.manage');
    if (!user) return;
    const rec = await store.getCollection(ctx.params.id as string);
    if (!rec || !curates(user, rec)) return sendError(res, 404, 'NOT_FOUND', 'no such collection');
    sendJson(res, 200, rec, { 'cache-control': 'private, no-store' });
  });

  /**
   * Create or update a collection.
   *
   * Everything rests on the membership check, which is why this route asks
   * `callerSeesAsset` for EVERY member: a collection LINK is
   * minted on the collection's own visibility alone, and its bearer then
   * receives every member. Without this check a curator whose
   * `catalog.collection.manage` grant is narrowed to one group could name
   * assets they cannot themselves see, mint a link, and read bytes their groups
   * were never exposed to - exposure laundered through a list. Asked at
   * curation time rather than at mint because that is where a person can be
   * told which id was refused.
   */
  router.add('PUT', '/api/v1/catalog/collections/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.collection.manage');
    if (!user) return;
    const id = ctx.params.id as string;
    const prior = await store.getCollection(id);
    if (prior && !curates(user, prior)) return sendError(res, 404, 'NOT_FOUND', 'no such collection');
    const parsed = normalizeCollection(id, await readJson(req), {
      curator: `user:${user.id}`, now: new Date().toISOString(), prior,
    });
    if ('error' in parsed) return sendError(res, 400, 'INVALID_INPUT', parsed.error);
    if (!curates(user, parsed)) return sendError(res, 403, 'FORBIDDEN', 'a collection you curate names your programme in its groups');
    await providersReady;
    const unseen: string[] = [];
    for (const memberId of parsed.members) {
      if (!(await callerSeesAsset(user, memberId))) unseen.push(memberId);
    }
    if (unseen.length) {
      return sendError(res, 403, 'MEMBER_NOT_VISIBLE',
        `you cannot see ${unseen.slice(0, 5).join(', ')} - a collection may only hold assets its curator can see`);
    }
    await store.putCollection(parsed);
    await audit(`user:${user.id}`, 'catalog.collection.edit', `collection:${id}`, { before: prior, after: parsed });
    sendJson(res, prior ? 200 : 201, parsed, { 'cache-control': 'no-store' });
  });

  // Deleting a collection deletes the LIST and nothing else: its members were
  // ordinary catalog assets that it never owned, and any live link to it simply
  // stops resolving (the resolver 404s on a collection that is gone).
  router.add('DELETE', '/api/v1/catalog/collections/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.collection.manage');
    if (!user) return;
    const id = ctx.params.id as string;
    const before = await store.getCollection(id);
    if (!before || !curates(user, before)) return sendError(res, 404, 'NOT_FOUND', 'no such collection');
    await store.deleteCollection(id);
    await audit(`user:${user.id}`, 'catalog.collection.delete', `collection:${id}`, { before });
    sendJson(res, 200, { ok: true, id });
  });

  // On-demand content-credential scan (plans/27 §4): fetch the asset's primary
  // format once and sniff whether its BYTES embed a C2PA manifest the DAM's API
  // never surfaced. It costs an upstream fetch, so it is permissioned
  // (catalog.scan) and audited; it records only {present, container} - detection,
  // never a verdict. The id carries slashes, so it rides the trailing wildcard as
  // `scan/<id>` (the router matches only a trailing '*', not an '<id>/scan' tail).
  router.add('POST', '/api/v1/catalog/scan/*', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.scan');
    if (!user) return;
    const id = (ctx.params['*'] ?? '').trim();
    if (!id || id.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(id)) {
      return sendError(res, 400, 'INVALID_INPUT', 'bad asset id');
    }
    await providersReady;
    // A partner programme member trusted with scans scans only what their feed holds (plans/82 M1).
    if (isProgrammeScoped(user.groups, user.role) && !(await feedHolds(user.groups, id))) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
    let bytes: Uint8Array;
    let sourceUpdatedAt: string | undefined;
    try {
      if (id.startsWith(EXT_PREFIX)) {
        const [, pid, rid] = id.split('/');
        if (!pid || !rid) return sendError(res, 400, 'INVALID_INPUT', 'bad federated asset id');
        const rec = await store.getProvider(pid, { includeFragment: false });
        if (!rec) return sendError(res, 404, 'NOT_FOUND', 'no such provider');
        if (!rec.enabled) return sendError(res, 410, 'PROVIDER_DISABLED', 'this provider is disabled');
        const frags = await federation.fragments();
        const entry = frags.find((f) => f.rec.id === pid)?.fragment.assets.find((a) => a.id === id);
        if (!entry) return sendError(res, 404, 'NOT_FOUND', 'asset is not federated');
        const remoteRef = (entry.formats?.[0]?.url ?? '').split('/').pop();
        if (!remoteRef) return sendError(res, 422, 'NO_FORMAT', 'asset has no fetchable format');
        const blob = await federation.instantiate(rec).resolveBlob(rid, remoteRef);
        if (blob.kind !== 'stream') return sendError(res, 422, 'SCAN_UNSUPPORTED', 'provider serves this format by redirect; cannot scan its bytes');
        bytes = new Uint8Array(await new Response(blob.body).arrayBuffer());
        if (typeof entry.updatedAt === 'string') sourceUpdatedAt = entry.updatedAt;
      } else {
        const entry = (await loadAssetIndexById(config.instance.pack)).get(id);
        if (!entry) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
        const url = entry.formats?.[0]?.url;
        const relPath = url ? url.replace(/^\/+/, '').replace(/^catalog\//, '') : '';
        if (!relPath || relPath.includes('..')) return sendError(res, 422, 'NO_FORMAT', 'asset has no fetchable format');
        bytes = await readFile(join(config.instance.pack, 'catalog', relPath));
        if (typeof entry.updatedAt === 'string') sourceUpdatedAt = entry.updatedAt;
      }
    } catch {
      return sendError(res, 502, 'SCAN_FAILED', 'could not fetch the asset bytes to scan');
    }
    const detection = await detectCredential(bytes);
    const credRow: CredentialRow = {
      assetId: id,
      status: detection.status,
      ...(detection.container ? { container: detection.container } : {}),
      sniffedAt: new Date().toISOString(),
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
    };
    await store.putCredential(credRow);
    await audit(`user:${user.id}`, 'catalog.scan', `asset:${id}`, { status: detection.status, container: detection.container ?? null });
    sendJson(res, 200, credRow);
  });

  // Alerts the server raises for administrators (plan 80 section 10), shown
  // as the console banner. The blob offload trigger is the first; the daily
  // check in main.ts emails the same alerts. A failed usage query is logged
  // and shows no banner rather than breaking every console page.
  router.add('GET', '/api/v1/alerts', async (req, res) => {
    if (!(await requireAction(req, res, 'telemetry.view'))) return;
    const alerts = await currentOffloadAlerts(blobs).catch((err: Error) => { log('warn', 'blob usage unavailable', { error: err.message }); return []; });
    sendJson(res, 200, { alerts });
  }, { delivery: 'person-private' });

  // Store-derived dashboard stats the telemetry fold can't answer: catalog
  // inventory (count + lifecycle state breakdown) and project size (sessions
  // per project). Popularity/usage counts (top assets, export destinations)
  // ride the telemetry summary instead - see summarize().
  router.add('GET', '/api/v1/stats/overview', async (req, res) => {
    if (!(await requireAction(req, res, 'telemetry.view'))) return;
    const now = Date.now();
    const [index, lifecycle, projects, sessions, audits, allLinks] = await Promise.all([
      loadAssetIndexById(config.instance.pack),
      store.listLifecycle(),
      store.listProjects(),
      store.listSessionsFiltered({}),
      store.listAudit(),
      store.listAllLinks(),
    ]);
    const rowById = new Map(lifecycle.map((r) => [r.assetId, r]));
    const byState = { live: 0, scheduled: 0, expired: 0, revoked: 0 };
    for (const id of index.keys()) byState[assetState(rowById.get(id), now)]++;
    // Sessions (tombstones already excluded by the store) counted per project.
    const itemsByProject = new Map<string, number>();
    for (const s of sessions) itemsByProject.set(s.projectId, (itemsByProject.get(s.projectId) ?? 0) + 1);
    const top = projects
      .map((p) => ({ id: p.id, name: p.name, items: itemsByProject.get(p.id) ?? 0, archived: Boolean(p.archivedAt) }))
      .sort((a, b) => b.items - a.items)
      .slice(0, 8);
    // Sync-conflict pressure (plans/23 §3.D): refused CAS writes + bulk skips,
    // folded from the audit log - the demand instrument behind plans/14 §9's
    // collab gate ("fighting over the conflict nudge is the signal").
    const conflictCutoff = now - 30 * 86400_000;
    let conflicts30d = 0;
    for (const e of audits) {
      if (Date.parse(e.at) < conflictCutoff) continue;
      if (e.action === 'session.conflict') conflicts30d += 1;
      else if (e.action === 'sessions.bulk') conflicts30d += Number(e.payload?.skipped ?? 0);
    }
    const nowSec = Math.floor(now / 1000);
    const soonSec = nowSec + 7 * 86400;
    let liveLinks = 0;
    let expiring7d = 0;
    for (const l of allLinks) {
      if (l.kind === 'project-invite' || l.revokedAt || l.exp <= nowSec) continue;
      liveLinks += 1;
      if (l.exp < soonSec) expiring7d += 1;
    }
    sendJson(res, 200, {
      catalog: { total: index.size, byState },
      projects: { total: projects.length, active: projects.filter((p) => !p.archivedAt).length, top },
      sessions: { total: sessions.length, conflicts30d },
      links: { live: liveLinks, expiring7d },
    }, { 'cache-control': 'private, max-age=30' });
  });

  // Day-bucketed audit-action counts feeding the console's per-view activity
  // headers: every topic view charts its own slice of this one payload. Counts
  // only - no actors, subjects, or values - so it sits at the same disclosure
  // tier as /stats/overview (`telemetry.view`), and one fetch serves every
  // view (the console memoizes it). Zero-filled so a quiet day is a real 0 on
  // the chart, not a gap.
  router.add('GET', '/api/v1/stats/series', async (req, res, ctx) => {
    if (!(await requireAction(req, res, 'telemetry.view'))) return;
    const q = Number(ctx.url.searchParams.get('days') ?? '30');
    const span = Number.isFinite(q) ? Math.min(90, Math.max(7, Math.trunc(q))) : 30;
    const dayMs = 86400_000;
    const today = Date.now();
    const byDay = new Map<string, Record<string, number>>();
    const dates: string[] = [];
    for (let i = span - 1; i >= 0; i--) {
      const date = new Date(today - i * dayMs).toISOString().slice(0, 10);
      dates.push(date);
      byDay.set(date, {});
    }
    for (const e of await store.listAudit()) {
      const bucket = byDay.get(e.at.slice(0, 10));
      if (!bucket) continue; // outside the window
      bucket[e.action] = (bucket[e.action] ?? 0) + 1;
    }
    sendJson(res, 200, { days: dates.map((date) => ({ date, counts: byDay.get(date)! })) },
      { 'cache-control': 'private, max-age=30' });
  });

  // Audited agent usage uses the same disclosure permission as the audit timeline.
  router.add('GET', '/api/v1/agents/activity', async (req, res, ctx) => {
    const reader = await requireAction(req, res, 'audit.export'); if (!reader) return;
    if (!activityAvailable(config.policy.activity, reader.role)) return sendError(res, 403, 'ACTIVITY_DISABLED', 'Activity access is disabled by deployment policy');
    const asked = Number(ctx.url.searchParams.get('days') ?? 30);
    if (!Number.isInteger(asked) || asked < 1 || asked > 90) return sendError(res, 400, 'INVALID_INPUT', 'Choose a window from 1 to 90 days.');
    const dashboard = await agentDashboard(store, deps.agentRooms, asked);
    await audit(`user:${reader.id}`, 'activity.read', 'activity:agents', { days: asked });
    sendJson(res, 200, dashboard, { 'cache-control': 'private, no-store' });
  });

  // Humane, merged activity timeline (audit log + attributed usage telemetry).
  // Behind audit.export since it surfaces audit content; the console renders it
  // under the Overview with filters, thumbnails, and deep links.
  router.add('GET', '/api/v1/activity', async (req, res, ctx) => {
    const reader = await requireAction(req, res, 'audit.export'); if (!reader) return;
    if (!activityAvailable(config.policy.activity, reader.role)) return sendError(res, 403, 'ACTIVITY_DISABLED', 'Activity access is disabled by deployment policy');
    const p = ctx.url.searchParams;
    const [auditEvents, telemetry, users] = await Promise.all([
      store.listAudit(),
      store.listEvents(),
      store.listUsers(),
    ]);
    const nameById = new Map(users.map((u) => [u.id, displayName(u)]));
    const groupsByUser = new Map(users.map((u) => [u.id, u.groups]));
    const page = buildActivity(auditEvents, telemetry, nameById, {
      category: p.get('category'),
      actor: p.get('actor'),
      group: p.get('group'),
      day: p.get('day'),
      q: p.get('q'),
      before: p.get('before'),
      limit: Number(p.get('limit') ?? 50),
    }, groupsByUser);
    await audit(`user:${reader.id}`, 'activity.read', 'activity:feed', { filters: ['category', 'actor', 'group', 'day', 'q', 'before'].filter(key => p.has(key)), count: page.items.length });
    sendJson(res, 200, page, { 'cache-control': 'no-store' });
  });

  // ── catalog lifecycle admin (plans/06 §3: "stop sharing" as one action) ───
  router.add('GET', '/api/v1/catalog/lifecycle', async (req, res) => {
    const user = await requireAction(req, res, 'catalog.expire');
    if (!user) return;
    const now = Date.now();
    // A partner programme member trusted with dates sees the rows of what their feed
    // holds, and nothing of the rest of the catalog's lifecycle (plans/82 M1).
    const all = await store.listLifecycle();
    const rows = isProgrammeScoped(user.groups, user.role)
      ? (await Promise.all(all.map(async (row) => (await feedHolds(user.groups, row.assetId)) ? [row] : []))).flat() : all;
    sendJson(res, 200, { rows: await Promise.all(rows.map((r) => lifecycleView(r, now))) });
  });

  // The wildcard is the assetId, which itself contains slashes (e.g.
  // 'lolly/tokens/demo') - same trailing-wildcard support the catalog/admin
  // static routes use. Body merges onto any existing row; `revoke: true`
  // stamps revokedAt=now and is audited under its own action so "stop
  // sharing" reads distinctly from an ordinary expiry-date edit.
  //
  // A `hold` arm (`hold: {note?} | null`) rides the same PUT but is its own
  // operation (plans/27 §3): it needs `catalog.hold` rather than
  // `catalog.expire`, only ever touches the hold field (dates/revoke are left
  // as they are), and audits as catalog.hold / catalog.hold.release. A hold, in
  // turn, is deliberate friction: while it is set, revocation and any edit that
  // would make the asset unavailable now are refused 409 ASSET_HELD - release
  // the hold first.
  router.add('PUT', '/api/v1/catalog/lifecycle/*', async (req, res, ctx) => {
    const assetId = ctx.params['*'] as string;
    const body = (await readJson(req)) as
      | { validFrom?: string; validUntil?: string; onExpiry?: string; revoke?: boolean; hold?: { note?: string } | null }
      | null;
    const isHoldOp = body ? Object.prototype.hasOwnProperty.call(body, 'hold') : false;
    // Gate on the operation: holding/releasing is its own action.
    const user = await requireAction(req, res, isHoldOp ? 'catalog.hold' : 'catalog.expire');
    if (!user) return;
    if (!assetId) return sendError(res, 400, 'INVALID_INPUT', 'assetId required');
    // The same scope for a write: a partner programme member dates, holds or stops
    // sharing only what their feed holds (plans/82 M1).
    if (isProgrammeScoped(user.groups, user.role) && !(await feedHolds(user.groups, assetId))) return sendError(res, 404, 'NOT_FOUND', 'no such asset');
    if (body?.onExpiry && body.onExpiry !== 'hide' && body.onExpiry !== 'warn') {
      return sendError(res, 400, 'INVALID_INPUT', 'onExpiry must be hide or warn');
    }
    if (isHoldOp && body?.hold !== null && (typeof body?.hold !== 'object' || Array.isArray(body?.hold))) {
      return sendError(res, 400, 'INVALID_INPUT', 'hold must be an object or null');
    }
    const existing = await store.getLifecycle(assetId);
    const now = Date.now();

    // Held-asset friction: a non-hold edit that would make the asset go away
    // (revoke, or a date change that resolves to expired/scheduled now) is
    // refused while a hold is set. Non-removing edits (extending a window,
    // clearing an expiry) still go through, and a hold op is never blocked.
    if (!isHoldOp && existing?.hold) {
      const removes =
        body?.revoke === true ||
        (typeof body?.validUntil === 'string' && Date.parse(body.validUntil) <= now) ||
        (typeof body?.validFrom === 'string' && Date.parse(body.validFrom) > now);
      if (removes) {
        return sendError(res, 409, 'ASSET_HELD',
          existing.hold.note ? `this asset is on hold: ${existing.hold.note}` : 'this asset is on hold; release the hold before removing it');
      }
    }

    let row: LifecycleRow;
    let action: string;
    if (isHoldOp) {
      // Only the hold changes; every other field is preserved verbatim.
      row = {
        assetId,
        onExpiry: existing?.onExpiry ?? 'hide',
        ...(existing?.validFrom ? { validFrom: existing.validFrom } : {}),
        ...(existing?.validUntil ? { validUntil: existing.validUntil } : {}),
        ...(existing?.revokedAt ? { revokedAt: existing.revokedAt } : {}),
        ...(body?.hold ? { hold: { by: `user:${user.id}`, at: new Date().toISOString(), ...(body.hold.note ? { note: body.hold.note } : {}) } } : {}),
      };
      action = body?.hold ? 'catalog.hold' : 'catalog.hold.release';
    } else {
      row = {
        assetId,
        onExpiry: (body?.onExpiry as LifecycleRow['onExpiry']) ?? existing?.onExpiry ?? 'hide',
        ...(body?.validFrom !== undefined ? { validFrom: body.validFrom } : existing?.validFrom ? { validFrom: existing.validFrom } : {}),
        ...(body?.validUntil !== undefined ? { validUntil: body.validUntil } : existing?.validUntil ? { validUntil: existing.validUntil } : {}),
        ...(existing?.revokedAt ? { revokedAt: existing.revokedAt } : {}),
        ...(existing?.hold ? { hold: existing.hold } : {}),
      };
      if (body?.revoke === true) row.revokedAt = new Date().toISOString();
      action = body?.revoke === true ? 'catalog.revoke' : 'catalog.expire';
    }
    await store.putLifecycle(row);
    await audit(`user:${user.id}`, action, `asset:${assetId}`, {
      validFrom: row.validFrom ?? null, validUntil: row.validUntil ?? null, onExpiry: row.onExpiry,
      revoked: Boolean(row.revokedAt), held: Boolean(row.hold), ...(row.hold?.note ? { note: row.hold.note } : {}),
    });
    // Hold implies pin (plans/27 §3): setting a hold on a federated asset
    // materializes its bytes so they survive upstream deletion. Best-effort - 
    // the hold itself (feed + action protection) already succeeded; a pin
    // failure (provider down/disabled) is logged, not fatal, and the row honestly
    // reads pinned:false until a later materialize succeeds.
    if (row.hold && assetId.startsWith(EXT_PREFIX)) {
      const parts = assetId.split('/');
      const pid = parts[1];
      if (pid && parts[2] && !(await isPinned(assetId))) {
        try {
          await providersReady;
          const prov = await store.getProvider(pid);
          if (prov?.enabled) await pinAsset({ store, blobs, federation }, prov, parts[2] as string);
        } catch (err) {
          console.error(`hold-implies-pin failed for ${assetId}:`, (err as Error).message);
        }
      }
    }
    sendJson(res, 200, await lifecycleView(row, Date.now()));
  });
}
