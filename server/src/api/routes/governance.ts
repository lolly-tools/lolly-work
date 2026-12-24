/** Grants, tool rules, feature flags, first use and policy as code. */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AuditEvent } from '../../audit/chain.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import type { EdgePurgeRequest } from '../../edge/outbox.ts';
import { serviceAccountFor } from '../../iam/service-tokens.ts';
import { KIND_HANDLERS } from '../../injectables/kinds.ts';
import { factsFor, validatePublish } from '../../injectables/registry.ts';
import { INJECTABLE_KINDS, type InjectableRecord } from '../../injectables/types.ts';
import {
  buildConfigDocument, canonicalHash, commitConfigApply, diffConfigDocument, diffSummary, requiredActions,
  validateConfigDocument,
} from '../../policy/config-doc.ts';
import { flagGovernanceCatalog, hasFlagOpinion, normalizeFlagGovernance } from '../../policy/feature-flags.ts';
import {
  BUILTIN_UTILITY_VIEWS, DEFAULT_FIRST_EXPERIENCE, hasFirstExperienceOpinion, normalizeFirstExperience,
} from '../../policy/first-experience.ts';
import type { OfrepResolver } from '../../policy/ofrep.ts';
import { normalizeOverlay } from '../../policy/overlay.ts';
import { PARTNER_GROUP, isPartnerGroup, isProgrammeScoped } from '../../programmes/types.ts';
import { type Grant, PARTNER_ACTIONS, type Role, evaluate, ownerOnlyAction } from '../../rbac/evaluate.ts';
import { acceptedResources, grantNeverMatches } from '../../rbac/grant-shape.ts';
import { invalidateRenderByTool } from '../../render/pipeline.ts';
import { assessGrantLockout, withPolicyLock } from '../../setup/operator-confidence.ts';
import type { Store, UserRecord } from '../../store/types.ts';
import { INERT_BYTE_HEADERS } from '../file-delivery.ts';
import { createRouter, readJson, sendError, sendJson } from '../router.ts';
import { safeTags } from '../app-support.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface GovernanceRoutesWiring {
  readonly requireAction: (req: IncomingMessage, res: ServerResponse, action: string, resources?: string[]) => Promise<UserRecord | null>;
  readonly store: Store;
  readonly audit: (actor: string, action: string, subject: string, payload?: Record<string, unknown>) => Promise<AuditEvent>;
  readonly router: ReturnType<typeof createRouter>;
  readonly config: InstanceConfig;
  readonly queueEdgePurge: (request: EdgePurgeRequest) => void;
  readonly flagService: OfrepResolver | null;
  readonly providersReady: Promise<void>;
  readonly memberOf: (req: IncomingMessage) => Promise<UserRecord | null>;
  readonly serviceAccountOf: (req: IncomingMessage) => Promise<UserRecord | null>;
}

export function registerGovernanceRoutes(wiring: GovernanceRoutesWiring) {
  const { requireAction, store, audit, router, config, queueEdgePurge, flagService, providersReady, memberOf, serviceAccountOf } = wiring;

  // ── grants control plane (plans/03) ───────────────────────────────────────
  // The fine-grained RBAC layer under everything else. `grant.edit` is admin,
  // with one escalation guard: grants touching an owner-only action can be
  // created or deleted ONLY by an owner - otherwise an admin could mint
  // themselves instance.config or the provider credential powers.
  const readGrantBody = (raw: unknown): Grant | { error: string } => {
    const b = raw as Partial<Grant> | null;
    if (!b || typeof b !== 'object') return { error: 'body required' };
    if (typeof b.principal !== 'string' || !/^(\*|group:.+|user:.+)$/.test(b.principal)) {
      return { error: "principal must be '*', 'group:<name>', or 'user:<id>'" };
    }
    if (typeof b.action !== 'string' || !b.action.trim()) return { error: 'action required' };
    if (typeof b.resource !== 'string' || !b.resource.trim()) return { error: "resource required ('*' for all)" };
    if (b.effect !== 'allow' && b.effect !== 'deny') return { error: 'effect must be allow or deny' };
    return { principal: b.principal, action: b.action.trim(), resource: b.resource.trim(), effect: b.effect };
  };

  const grantMutation = async (req: IncomingMessage, res: ServerResponse, op: 'create' | 'delete'): Promise<void> => {
    const user = await requireAction(req, res, 'grant.edit');
    if (!user) return;
    const grant = readGrantBody(await readJson(req));
    if ('error' in grant) return sendError(res, 400, 'INVALID_INPUT', grant.error);
    // A rule that can never match is refused rather than stored: it would read
    // as governance in the table and decide nothing. Removing one stays allowed.
    const never = op === 'create' ? grantNeverMatches(grant) : null;
    if (never) return sendError(res, 400, 'GRANT_NEVER_MATCHES', never, { accepted: acceptedResources(grant.action) });
    if (ownerOnlyAction(grant.action) && user.role !== 'owner') {
      return sendError(res, 403, 'OWNER_ONLY_ACTION',
        `grants for "${grant.action}" can only be edited by an owner`);
    }
    const lockoutError = await withPolicyLock(store, async () => {
      const [beforeGrants, users] = await Promise.all([store.listGrants(), store.listUsers()]);
      const same = (a: Grant, b: Grant) => a.principal === b.principal && a.action === b.action && a.resource === b.resource && a.effect === b.effect;
      const afterGrants = op === 'create'
        ? (beforeGrants.some((g) => same(g, grant)) ? beforeGrants : [...beforeGrants, grant])
        : beforeGrants.filter((g) => !same(g, grant));
      const lockout = assessGrantLockout(user, users, beforeGrants, afterGrants);
      if (lockout.selfLockoutRisk) {
        return { code: 'SELF_LOCKOUT_REFUSED', message: lockout.riskReasons[0] ?? 'Refused: this grant change would remove your own administrative access.' };
      }
      if (lockout.lastAdminRisk) {
        return { code: 'LAST_ADMIN_REFUSED', message: lockout.riskReasons[0] ?? 'Refused: this grant change would leave zero active administrators.' };
      }
      if (op === 'create') await store.putGrant(grant);
      else await store.deleteGrant(grant);
      return null;
    });
    if (lockoutError) {
      return sendError(res, 409, lockoutError.code, lockoutError.message);
    }
    await audit(`user:${user.id}`, `grant.${op}`, `grant:${grant.principal}`, { ...grant });
    const partnerScope = op === 'create' ? partnerScopeNote(grant, await scopedUserIds()) : null;
    sendJson(res, op === 'create' ? 201 : 200, { ok: true, grant, ...(partnerScope ? { partnerScope } : {}) });
  };
  /** Who a grant could reach as a partner programme member: scoped people and
   *  programme tokens by principal id, and the groups any of them hold. */
  const scopedUserIds = async (): Promise<{ ids: Set<string>; groups: Set<string> }> => {
    const ids = new Set<string>(), groups = new Set<string>();
    const add = (id: string, held: string[]) => { ids.add(id); for (const g of held) groups.add(g); };
    for (const u of await store.listUsers()) if (isProgrammeScoped(u.groups, u.role)) add(u.id, u.groups);
    for (const t of await store.listApiTokens()) {
      const account = serviceAccountFor(t);
      if (isProgrammeScoped(account.groups, account.role)) add(account.id, account.groups);
    }
    return { ids, groups };
  };
  /**
   * Why a grant does not apply to partner programme members, or null. Shown beside
   * the grant (an admin sees the limit where they set it): a grant naming the partner
   * marker, a programme or company group, or a person in one, for an action outside
   * PARTNER_ACTIONS (rbac/evaluate.ts) stays stored and does nothing for them.
   */
  const partnerScopeNote = (grant: Pick<Grant, 'principal' | 'action'>, scoped: { ids: ReadonlySet<string>; groups: ReadonlySet<string> }): string | null => {
    if (PARTNER_ACTIONS.has(grant.action)) return null;
    const p = grant.principal;
    // Everyone, a partner group, a group a partner (or a programme token) holds, or one of them by id.
    const partner = p === '*'
      || (p.startsWith('group:') && (p.slice(6) === PARTNER_GROUP || isPartnerGroup(p.slice(6)) || scoped.groups.has(p.slice(6))))
      || (p.startsWith('user:') && scoped.ids.has(p.slice(5)));
    return partner ? `Does not apply to partner programme members: ${grant.action} is not available to partners.` : null;
  };

  router.add('GET', '/api/v1/grants', async (req, res) => {
    if (!(await requireAction(req, res, 'grant.edit'))) return;
    // A stored rule that can never match says why, so the console can mark it, and
    // so does one that partner programme members are never allowed.
    const scopedUsers = await scopedUserIds();
    sendJson(res, 200, { grants: (await store.listGrants()).map((g) => {
      const never = grantNeverMatches(g);
      const partnerScope = partnerScopeNote(g, scopedUsers);
      return { ...g, ...(never ? { neverMatches: never } : {}), ...(partnerScope ? { partnerScope } : {}) };
    }) });
  });
  router.add('POST', '/api/v1/grants', (req, res) => grantMutation(req, res, 'create'));
  router.add('DELETE', '/api/v1/grants', (req, res) => grantMutation(req, res, 'delete'));

  // ── tool policy overlays control plane (plans/03 §4) ─────────────────────
  // The governance surface admins AND brand teams use: `policy.edit` is admin
  // by default and grantable to a group (e.g. group:brand → policy.edit → *),
  // so a brand team can govern tool inputs without holding the admin role.

  /** Declared inputs with enough manifest shape to drive the editor (id +
   *  type/label/options verbatim). Direct read - this is the ADMIN surface,
   *  never filtered by the caller's own overlay access. */
  const readToolManifestInputs = async (toolId: string): Promise<Array<Record<string, unknown>> | null> => {
    if (!/^[a-z0-9-]+$/i.test(toolId)) return null;
    try {
      const manifest = JSON.parse(
        await readFile(join(config.instance.pack, 'tools', toolId, 'tool.json'), 'utf8'),
      ) as { inputs?: Array<Record<string, unknown>> };
      return Array.isArray(manifest.inputs)
        ? manifest.inputs.filter((i) => typeof i?.id === 'string')
            .map(({ id, type, label, options, default: def, min, max }) => ({
              id, ...(type !== undefined ? { type } : {}), ...(label !== undefined ? { label } : {}),
              ...(options !== undefined ? { options } : {}), ...(def !== undefined ? { default: def } : {}),
              ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}),
            }))
        : [];
    } catch {
      return null;
    }
  };

  // Every tool in the pack (unfiltered - governing a tool you've hidden from
  // yourself must stay possible), joined with its overlay + declared inputs.
  router.add('GET', '/api/v1/policy/tools', async (req, res) => {
    if (!(await requireAction(req, res, 'policy.edit'))) return;
    let ids: string[] = [];
    let names = new Map<string, string>();
    const icons = new Map<string, string>(); // tool id → inline SVG tile icon
    try {
      const idx = JSON.parse(await readFile(join(config.instance.pack, 'catalog', 'tools', 'index.json'), 'utf8')) as {
        tools?: Array<{ id?: string; name?: string; icon?: string }>;
      };
      ids = (idx.tools ?? []).map((t) => t.id).filter((id): id is string => typeof id === 'string');
      names = new Map((idx.tools ?? [])
        .filter((t): t is { id: string; name: string } => typeof t.id === 'string' && typeof t.name === 'string')
        .map((t) => [t.id, t.name]));
      for (const t of idx.tools ?? []) {
        if (typeof t.id === 'string' && typeof t.icon === 'string') icons.set(t.id, t.icon);
      }
    } catch {
      /* no tools index — an overlay-only listing still serves below */
    }
    const overlays = await store.listOverlays();
    for (const toolId of overlays.keys()) if (!ids.includes(toolId)) ids.push(toolId);
    const tools = await Promise.all(ids.map(async (id) => ({
      id,
      name: names.get(id) ?? id,
      icon: icons.get(id) ?? null,
      inputs: await readToolManifestInputs(id),
      overlay: overlays.get(id) ?? null,
    })));
    sendJson(res, 200, { tools });
  });

  router.add('PUT', '/api/v1/policy/overlays/:toolId', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'policy.edit');
    if (!user) return;
    const toolId = ctx.params.toolId as string;
    const body = await readJson(req);
    const outcome = await withPolicyLock(store, async () => {
      const existing = (await store.listOverlays()).get(toolId);
      const overlay = normalizeOverlay(toolId, body, existing?.version ?? 0);
      if (!overlay) {
        return { error: { status: 400, code: 'INVALID_INPUT', message: 'overlay must be {name?, inputAccess?: {input: [{groups[], level, value?, allow?, reason?}]}, visibility?: {groups[]}, enforce?, defaults?: {…} | [{groups[], values}], bindings?: {input: companyField}}' } };
      }
      // A binding names one of the tool's declared inputs (plans/82 M3).
      if (overlay.bindings) {
        const declared = (await readToolManifestInputs(toolId))?.map((i) => String(i.id));
        const unknown = declared ? Object.keys(overlay.bindings).filter((id) => !declared.includes(id)) : [];
        if (unknown.length) return { error: { status: 400, code: 'INVALID_INPUT', message: `the tool has no input "${unknown[0]}"` } };
      }
      if (overlay.enforce?.escalation && !await store.getChain(overlay.enforce.escalation)) {
        return { error: { status: 400, code: 'CHAIN_NOT_FOUND', message: `No approval chain named ${overlay.enforce.escalation}.` } };
      }
      await store.putOverlay(overlay);
      return { existing, overlay };
    });
    if ('error' in outcome && outcome.error) {
      return sendError(res, outcome.error.status, outcome.error.code, outcome.error.message);
    }
    const { existing, overlay } = outcome;
    // Policy moved: cached renders of this tool are stale (the cache key folds
    // policyVersion, but a value set BACK to a previously-rendered one would
    // hit old bytes - same reasoning as the bulk-edit bust).
    invalidateRenderByTool(toolId);
    // Its public share card may now be hidden from some groups.
    queueEdgePurge({ tags: safeTags([['t', toolId]]), paths: [`/catalog/og/${toolId}.png`], reason: 'policy.overlay.edit' });
    await audit(`user:${user.id}`, 'policy.overlay.edit', `tool:${toolId}`, {
      version: overlay.version,
      before: existing ?? null,
      after: overlay,
    });
    sendJson(res, 200, overlay);
  });

  // ── feature-flag governance (plans/04) ────────────────────────────────────
  // The control plane's default state + toggle visibility for the shell's
  // per-user feature flags. Same policy.edit gate as tool overlays: admin by
  // default, delegable to a brand group. Read the whole governable catalogue…
  // The flag service block says which flags an organisation's own service
  // decides and how it last answered, so the console can show who decides.
  const flagServiceWire = () => flagService ? { origin: flagService.origin, flags: flagService.flags, ...flagService.stats() } : null;
  const flagCatalogWire = async () => ({
    flags: flagGovernanceCatalog(await store.listFlagGovernance(), { flagService: flagService?.flags ?? [] }),
    flagService: flagServiceWire(),
  });
  router.add('GET', '/api/v1/policy/flags', async (req, res) => {
    if (!(await requireAction(req, res, 'policy.edit'))) return;
    sendJson(res, 200, await flagCatalogWire());
  });

  // …and set one flag's governance. Body: {default?: 'on'|'off'|null,
  // visibility?: 'show'|'hide', groups?: [{group, default?, visibility?}]}.
  // A body without `groups` keeps the stored group rules, so a client that
  // only knows the two instance settings cannot drop them; `groups: []`
  // clears them. A no-opinion record clears the row (inherit + shown).
  // Governance folds into org-config's policyVersion, so a save busts
  // connected shells' ETag on their next poll - the surprise lights up on flip.
  router.add('PUT', '/api/v1/policy/flags/:flagId', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'policy.edit');
    if (!user) return;
    const flagId = ctx.params.flagId as string;
    const body = await readJson(req);
    const outcome = await withPolicyLock(store, async () => {
      const before = (await store.listFlagGovernance()).get(flagId) ?? null;
      const merged = body && typeof body === 'object' && !Array.isArray(body) && !Object.hasOwn(body, 'groups') && before?.groups
        ? { ...body, groups: before.groups } : body;
      const rec = normalizeFlagGovernance(flagId, merged, new Date().toISOString());
      if (!rec) return { error: true as const };
      await store.putFlagGovernance(rec);
      return { before, rec };
    });
    if ('error' in outcome) {
      return sendError(res, 400, 'INVALID_INPUT',
        'unknown flag, or body not {default?: "on"|"off"|null, visibility?: "show"|"hide", groups?: [{group, default?, visibility?}]}; group names appear once each, and managed AI takes no group rules');
    }
    await audit(`user:${user.id}`, 'policy.flag.edit', `flag:${flagId}`, {
      before: outcome.before,
      after: hasFlagOpinion(outcome.rec) ? outcome.rec : null,
    });
    sendJson(res, 200, await flagCatalogWire());
  });

  // ── first-use experience governance ──────────────────────────────────────
  // Admin customisation for what new visitors see before setting their own
  // favourites or preferences: featured tools, featured utilities, theme
  // default/lock, starting view default/lock, and welcome notice.
  const firstExperienceWire = async () => {
    const stored = await store.getFirstExperience();
    const policy = stored ?? structuredClone(DEFAULT_FIRST_EXPERIENCE);
    const catalogTools: Array<{ id: string; name: string; category: string; description: string; packFeaturedOrder?: number }> = [];
    const utilityTools: Array<{ id: string; name: string; kind: 'tool'; description: string }> = [];
    try {
      const rawIndex = JSON.parse(await readFile(join(config.instance.pack, 'catalog', 'tools', 'index.json'), 'utf8')) as {
        tools?: Array<{ id?: unknown; name?: unknown; category?: unknown; description?: unknown; featured?: { order?: unknown } }>;
      };
      for (const entry of rawIndex.tools ?? []) {
        if (typeof entry?.id !== 'string' || !entry.id) continue;
        const id = entry.id.toLowerCase();
        const name = typeof entry.name === 'string' && entry.name ? entry.name : id;
        const category = typeof entry.category === 'string' ? entry.category : '';
        const description = typeof entry.description === 'string' ? entry.description : '';
        const order = typeof entry.featured?.order === 'number' && Number.isFinite(entry.featured.order) ? entry.featured.order : undefined;
        if (category === 'utility') {
          utilityTools.push({ id, name, kind: 'tool', description });
        } else {
          catalogTools.push({ id, name, category, description, ...(order !== undefined ? { packFeaturedOrder: order } : {}) });
        }
      }
    } catch { /* pack index unreadable in unit fixtures: callers still type slugs directly */ }
    catalogTools.sort((a, b) => a.name.localeCompare(b.name));
    utilityTools.sort((a, b) => a.name.localeCompare(b.name));
    const utilityItems = [
      ...BUILTIN_UTILITY_VIEWS.map((v) => ({ id: v.id, name: v.name, kind: 'view' as const, description: v.description })),
      ...utilityTools,
    ];
    return {
      policy,
      catalogTools,
      utilityItems,
      instanceHomeView: config.instance.homeView ?? null,
    };
  };

  router.add('GET', '/api/v1/policy/first-experience', async (req, res) => {
    if (!(await requireAction(req, res, 'policy.edit'))) return;
    sendJson(res, 200, await firstExperienceWire(), { 'cache-control': 'no-store' });
  }, { delivery: 'person-private' });

  router.add('PUT', '/api/v1/policy/first-experience', async (req, res) => {
    const user = await requireAction(req, res, 'policy.edit');
    if (!user) return;
    const body = await readJson(req);
    const now = new Date().toISOString();
    const parsed = normalizeFirstExperience(body, { updatedAt: now, updatedBy: `user:${user.id}` });
    if (!parsed.ok) {
      return sendError(res, 400, 'INVALID_INPUT', parsed.reason, { field: parsed.field });
    }
    const before = await withPolicyLock(store, async () => {
      const prev = await store.getFirstExperience();
      if (hasFirstExperienceOpinion(parsed.policy)) {
        await store.putFirstExperience(parsed.policy);
      } else {
        await store.deleteFirstExperience();
      }
      return prev;
    });
    await audit(`user:${user.id}`, 'policy.first-experience.edit', 'policy:first-experience', {
      before: before ?? null,
      after: hasFirstExperienceOpinion(parsed.policy) ? parsed.policy : null,
    });
    sendJson(res, 200, await firstExperienceWire(), { 'cache-control': 'no-store' });
  });

  // ── injectables (plans/19) - the governed rail that injects tools / flags /
  // typed resources / declarative chrome into the shell. Publish states facts and
  // distributes DATA; the shell interprets. All three routes gate on one capability
  // (catalog.injectable.manage, admin-or-owner); publish vs. replace vs. revoke are
  // distinguished only in the audit line. Kind is the taxonomy; the kind envelope
  // is the door check (a malformed payload is refused HERE, not from a member's shell).
  router.add('GET', '/api/v1/injectables', async (req, res) => {
    if (!(await requireAction(req, res, 'catalog.injectable.manage'))) return;
    const recs = await store.listInjectables();
    // Attach the kind's display facts + registry (kinds) so the console renders
    // the listing and the publish form without re-deriving the taxonomy.
    sendJson(res, 200, {
      injectables: recs.map((r) => ({ ...r, facts: factsFor(r) })),
      kinds: INJECTABLE_KINDS.map((k) => ({ kind: k, label: KIND_HANDLERS[k].label, summary: KIND_HANDLERS[k].summary, shellSupport: KIND_HANDLERS[k].shellSupport })),
    });
  });
  router.add('POST', '/api/v1/injectables', async (req, res) => {
    const user = await requireAction(req, res, 'catalog.injectable.manage');
    if (!user) return;
    const v = validatePublish(await readJson(req));
    if (!v.ok) return sendError(res, 400, 'INVALID_INPUT', v.reason);
    const now = new Date().toISOString();
    const existing = await store.getInjectable(v.fields.id);
    // A replace overwrites the live descriptor and bumps the version; a first
    // publish starts at version 1. Both keep the original createdAt/createdBy.
    const rec: InjectableRecord = existing
      ? { ...existing, ...v.fields, state: 'live', version: existing.version + 1, updatedAt: now, revokedAt: undefined }
      : { ...v.fields, state: 'live', version: 1, createdBy: user.id, createdAt: now, updatedAt: now };
    await store.putInjectable(rec);
    await audit(`user:${user.id}`, existing ? 'catalog.injectable.replace' : 'catalog.injectable.publish', `injectable:${rec.id}`, {
      version: rec.version, kind: rec.kind, groups: rec.groups,
      ...(existing ? { before: { version: existing.version, state: existing.state } } : {}),
    });
    sendJson(res, existing ? 200 : 201, { injectable: { ...rec, facts: factsFor(rec) } });
  });
  router.add('DELETE', '/api/v1/injectables/:id', async (req, res, ctx) => {
    const user = await requireAction(req, res, 'catalog.injectable.manage');
    if (!user) return;
    const id = ctx.params.id as string;
    const existing = await store.getInjectable(id);
    if (!existing) return sendError(res, 404, 'NOT_FOUND', 'no such injectable');
    // Soft-revoke: stop projecting to shells but keep the record (and its history)
    // listed as revoked, mirroring catalog lifecycle revoke.
    const now = new Date().toISOString();
    const rec: InjectableRecord = { ...existing, state: 'revoked', revokedAt: now, updatedAt: now, version: existing.version + 1 };
    await store.putInjectable(rec);
    await audit(`user:${user.id}`, 'catalog.injectable.revoke', `injectable:${id}`, { before: { version: existing.version, state: existing.state }, revoked: true });
    sendJson(res, 200, { injectable: { ...rec, facts: factsFor(rec) } });
  });

  // ── policy-as-code: export / apply (plan Rec 2) ───────────────────────────
  // The whole governance state as one canonical document, so an instance is
  // reproducible from git and promotable staging→prod through review. Never
  // carries credentials, provider runtime state, or the enable kill-switch.
  router.add('GET', '/api/v1/config/export', async (req, res) => {
    if (!(await requireAction(req, res, 'policy.edit'))) return;
    await providersReady;
    const doc = await buildConfigDocument(store);
    const etag = `"cfg-${canonicalHash(doc).slice(0, 16)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...INERT_BYTE_HEADERS, etag });
      res.end();
      return;
    }
    sendJson(res, 200, doc, { etag, 'cache-control': 'private, max-age=0, must-revalidate' });
  });

  // Apply a document: validate → plan diff → reject config-managed collisions →
  // authorize EACH change from the diff (owner-only grants need the owner role,
  // so import can't escalate) → dryRun returns the diff, else commit + one audit.
  router.add('POST', '/api/v1/config/apply', async (req, res, ctx) => {
    // Accepts a service token (plans/35 wave 2): apply is THE CI verb, it is
    // not a personal workflow, and it action-checks every mutation below via
    // the same evaluator a session goes through.
    const user = (await memberOf(req)) ?? (await serviceAccountOf(req));
    if (!user) return sendError(res, 401, 'UNAUTHORIZED', 'sign in first');
    const dryRun = ctx.url.searchParams.get('dryRun') === '1';
    const prune = ctx.url.searchParams.get('prune') === '1';
    const parsed = validateConfigDocument(await readJson(req));
    if ('errors' in parsed) return sendError(res, 400, 'INVALID_DOCUMENT', parsed.errors.join('; '));
    await providersReady;
    const outcome = await withPolicyLock(store, async () => {
      const current = await buildConfigDocument(store);
      const configIds = new Set((await store.listProviders()).filter((p) => p.managedBy === 'config').map((p) => p.id));
      const diff = diffConfigDocument(current, parsed.doc, { prune }, configIds);
      if (diff.conflicts.length) return { error: { status: 409, code: 'CONFIG_MANAGED', message: `config-managed, edit instance.json: ${diff.conflicts.join(', ')}` } };
      // A NEW grant that can never match is refused, as on POST /api/v1/grants. One
      // already stored re-applies unchanged, so an exported document still applies.
      const inert = diff.grants.create.flatMap((g) => { const why = grantNeverMatches(g); return why ? [`${g.principal} ${g.action} ${g.resource}: ${why}`] : []; });
      if (inert.length) return { error: { status: 400, code: 'GRANT_NEVER_MATCHES', message: inert.join('; ') } };
      const need = requiredActions(diff);
      const grants = await store.listGrants();
      const pctx = { userId: user.id, groups: user.groups, role: user.role as Role };
      const missing = need.actions.filter((a) => !evaluate(pctx, a, ['*'], grants));
      if (missing.length) return { error: { status: 403, code: 'FORBIDDEN', message: `apply needs: ${missing.join(', ')}` } };
      if (need.ownerOnly && user.role !== 'owner') {
        return { error: { status: 403, code: 'OWNER_ONLY_ACTION', message: 'this document creates or removes an owner-only grant (instance.config / catalog.provider.credential) — only an owner may apply it' } };
      }
      if (diff.grants.create.length || diff.grants.delete.length) {
        const same = (a: Grant, b: Grant) => a.principal === b.principal && a.action === b.action && a.resource === b.resource && a.effect === b.effect;
        const nextGrants = grants
          .filter((g) => !diff.grants.delete.some((d) => same(g, d)))
          .concat(diff.grants.create.filter((c) => !grants.some((g) => same(g, c))));
        const lockout = assessGrantLockout(user, await store.listUsers(), grants, nextGrants);
        if (lockout.selfLockoutRisk) {
          return { error: { status: 409, code: 'SELF_LOCKOUT_REFUSED', message: lockout.riskReasons[0] ?? 'Refused: this configuration import would remove your own administrative access.' } };
        }
        if (lockout.lastAdminRisk) {
          return { error: { status: 409, code: 'LAST_ADMIN_REFUSED', message: lockout.riskReasons[0] ?? 'Refused: this configuration import would leave zero active administrators.' } };
        }
      }
      const hash = canonicalHash(parsed.doc);
      const summary = diffSummary(diff);
      if (dryRun) return { dryRun: true as const, hash, summary };
      await commitConfigApply(store, diff, user.id);
      return { dryRun: false as const, diff, hash, summary };
    });
    if ('error' in outcome && outcome.error) {
      return sendError(res, outcome.error.status, outcome.error.code, outcome.error.message);
    }
    if (outcome.dryRun) {
      return sendJson(res, 200, { dryRun: true, prune, hash: outcome.hash, diff: outcome.summary }, { 'cache-control': 'no-store' });
    }
    const changedTools = [...outcome.diff.overlays.create, ...outcome.diff.overlays.update, ...outcome.diff.overlays.delete].map((o) => o.toolId);
    if (changedTools.length) queueEdgePurge({ tags: safeTags(changedTools.map((id): ['t', string] => ['t', id])), reason: 'config.apply' });
    await audit(`user:${user.id}`, 'config.apply', `config:${outcome.hash.slice(0, 16)}`, { prune, hash: outcome.hash, ...outcome.summary });
    sendJson(res, 200, { dryRun: false, prune, hash: outcome.hash, applied: outcome.summary });
  });
  return { readToolManifestInputs };
}
