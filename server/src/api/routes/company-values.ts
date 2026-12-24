/** Company values: what a programme member may see and set. */
import { type BlobStore, readBlobBody } from '../../blobs/types.ts';
import { INST_PREFIX, instanceAssetVisible, submissionServable } from '../../catalog/instance-assets.ts';
import type { AssetState } from '../../catalog/lifecycle.ts';
import { RULES_TOOL_TYPE } from '../../catalog/rules-tools.ts';
import type { ServedIndexer } from '../../catalog/served-index.ts';
import type { RenderTemplate } from '../../catalog/templates.ts';
import type { InstanceConfig } from '../../config/instance.ts';
import type { OrgConfigPartner } from '../../policy/org-config.ts';
import { type ToolOverlay, resolveInputAccess } from '../../policy/overlay.ts';
import {
  type Bindings, type CompanyContext, type Theme, bindOverlay, defaultsFor, pickCompany, pickProgramme,
  planBindings,
} from '../../programmes/company-values.ts';
import { readCompanyKit } from '../../programmes/kit.ts';
import type { CompanyRecord } from '../../programmes/people.ts';
import { templatesOnlyFor } from '../../programmes/templates-only.ts';
import { type ProgrammeRecord, isCompanyGroup, isProgrammeScoped } from '../../programmes/types.ts';
import { roleFromGroups } from '../../rbac/evaluate.ts';
import type { RenderCompany } from '../../render/pipeline.ts';
import type { RenderPartner } from '../../render/record.ts';
import type { Store } from '../../store/types.ts';

/** What these routes use from the rest of the app (api/app.ts puts it together). */
export interface CompanyValueRoutesWiring {
  readonly store: Store;
  readonly servedIndex: ServedIndexer;
  readonly config: InstanceConfig;
  readonly blobs: BlobStore;
  readonly feedHolds: (groups: string[], rawId: string) => Promise<boolean>;
  readonly catalogBytesGate: (govId: string, useWindow: boolean) => Promise<{ state: AssetState; blocked: boolean; }>;
}

export function registerCompanyValueRoutes(wiring: CompanyValueRoutesWiring) {
  const { store, servedIndex, config, blobs } = wiring;
  // ── company values (plans/82 M3, programmes/company-values.ts) ──────────
  /** The company a caller speaks for, with its programme and current profile. */
  const companyContextFor = async (groups: string[], publishedTo?: string[]): Promise<{ ctx: CompanyContext | null; ambiguous: boolean }> => {
    if (!groups.some(isCompanyGroup)) return { ctx: null, ambiguous: false };
    const companies = await store.listCompanies();
    const picked = pickCompany(groups, companies, publishedTo);
    if (!picked.company) return { ctx: null, ambiguous: picked.ambiguous };
    const [profile, programme] = await Promise.all([store.getCompanyProfile(picked.company.id), store.getProgramme(picked.company.programmeId)]);
    return { ctx: { company: picked.company, ...(programme ? { programme: { id: programme.id, name: programme.name } } : {}),
      revision: profile?.revision ?? 0, profile: profile?.profile ?? {} }, ambiguous: false };
  };
  /** A rules tool's bindings and audience, from the caller's own feed. */
  const rulesToolBindingsFor = async (groups: string[], toolId: string): Promise<{ bindings?: Bindings; groups: string[] } | null> => {
    const entry = (await servedIndex.forCaller({ groups })).index.assets?.find((a) => a.type === RULES_TOOL_TYPE && (a.meta as { toolId?: unknown } | undefined)?.toolId === toolId);
    if (!entry) return null;
    const rec = await store.getInstanceAsset(entry.id);
    return { ...(rec?.publication?.bindings ? { bindings: rec.publication.bindings } : {}), groups: Array.isArray(rec?.groups) ? rec.groups : [] };
  };
  /** A company logo as the render bakes it: its head bytes as a data URL, read
   *  only while the caller may see the asset and it is live. Marked `baked`, so
   *  the engine takes the bytes as they are and never asks the render host's
   *  catalog, which holds only the pack's own assets. */
  const companyLogoRef = async (groups: string[], id: string): Promise<unknown | null> => {
    const rec = id.startsWith(INST_PREFIX) ? await store.getInstanceAsset(id) : null;
    if (!rec || !submissionServable(rec)) return null;
    if (isProgrammeScoped(groups, roleFromGroups(groups, config.idp.roleGroups))) {
      if (!(await wiring.feedHolds(groups, id)) || (await wiring.catalogBytesGate(id, false)).blocked) return null;
    } else if (!instanceAssetVisible(rec, groups) || (await store.getLifecycle(id))?.revokedAt) return null;
    const [format, blobId] = Object.entries(rec.blobs)[0] ?? [];
    const blob = blobId ? await blobs.get(blobId) : null;
    if (!format || !blob) return null;
    const bytes = await readBlobBody(blob.body, 4 * 1024 * 1024);
    const mime = format === 'svg' ? 'image/svg+xml' : 'image/png';
    const head = rec.entry.formats?.[0] as { checksum?: string } | undefined;
    return { source: 'library', id, type: rec.entry.type, format, url: `data:${mime};base64,${bytes.toString('base64')}`,
      version: String(rec.headVersion ?? 1), ...(head?.checksum ? { checksum: head.checksum } : {}),
      meta: { name: rec.entry.name, tags: rec.entry.tags, baked: true } };
  };
  /** The company values one caller's render of one tool takes. */
  const companyForRender = async (args: { toolId: string; template: RenderTemplate | null; theme: Theme; toolOverlay: ToolOverlay | undefined; groups: string[] }): Promise<RenderCompany | null> => {
    const rules = args.template ? null : await rulesToolBindingsFor(args.groups, args.toolId);
    const templateBindings = args.template?.bindings ?? rules?.bindings;
    const overlayBindings = (await store.listOverlays()).get(args.toolId)?.bindings;
    if (!templateBindings && !overlayBindings) return null;
    const publishedTo = args.template?.groups ?? rules?.groups;
    const { ctx, ambiguous } = await companyContextFor(args.groups, publishedTo);
    const plan = planBindings({
      ...(overlayBindings ? { overlayBindings } : {}), ...(templateBindings ? { templateBindings } : {}),
      ...(args.template?.editable ? { templateEditable: args.template.editable } : {}), rulesTool: !!rules,
      overlayLocks: (id) => resolveInputAccess(args.toolOverlay, id, args.groups).level === 'locked',
      ctx, ambiguous, theme: args.theme,
    });
    return { plan, ...(ctx ? { company: { id: ctx.company.id, name: ctx.company.name, revision: ctx.revision } } : {}),
      ...(ctx?.programme ? { programme: ctx.programme } : {}), logo: (id) => companyLogoRef(args.groups, id) };
  };
  const kitVisible = async (groups: string[], assetId: string): Promise<boolean> =>
    !!(await servedIndex.forCaller({ groups })).index.assets?.some((a) => a.id === assetId && a.type === 'partner-kit');
  /** org-config's `partner` block: the caller's company, with the details its
   *  pieces carry, and its programme (the company's own, else the caller's only one). */
  const partnerBlock = async (ctx: CompanyContext | null, groups: string[], companies: CompanyRecord[], programmes: ProgrammeRecord[]): Promise<OrgConfigPartner | undefined> => {
    const programmeId = ctx?.company.programmeId ?? pickProgramme(groups, companies);
    const programme = programmes.find((p) => p.id === programmeId);
    const p = ctx?.profile;
    const pointer = ctx ? (await store.getCompanyProfile(ctx.company.id))?.kit : undefined;
    const kit = pointer ? (await servedIndex.forCaller({ groups })).index.assets?.find((a) => a.id === pointer.assetId && a.type === 'partner-kit') : undefined;
    const kitRecord = kit ? await store.getInstanceAsset(kit.id) : null;
    const out: OrgConfigPartner = {
      ...(ctx ? { company: {
        id: ctx.company.id, name: ctx.company.name, revision: ctx.revision,
        logos: { ...(p?.logoLight ? { light: p.logoLight } : {}), ...(p?.logoDark ? { dark: p.logoDark } : {}), ...(p?.mark ? { mark: p.mark } : {}) },
        ...(kitRecord ? { kit: { id: kitRecord.id, revision: kitRecord.headVersion ?? 1, label: ctx.company.name } } : {}),
        ...(p?.website ? { website: p.website } : {}), ...(p?.contact ? { contact: { ...p.contact } } : {}),
        ...(p?.address ? { address: p.address } : {}), ...(p?.currency ? { currency: p.currency } : {}), ...(p?.taxNote ? { taxNote: p.taxNote } : {}),
      } } : {}),
      ...(programme ? { programme: { id: programme.id, name: programme.name } } : {}),
    };
    return out.company || out.programme ? out : undefined;
  };
  /** The partner a render is for, as its credential records it (plans/82 M3,
   *  section 6): the company among the caller's that the template reached, else
   *  their only one, and the programme that published it, else their only one.
   *  Never a list and never a guess; nothing for someone outside every programme. */
  const partnerForRender = async (args: { toolId: string; template: RenderTemplate | null; groups: string[]; role?: string }): Promise<RenderPartner | null> => {
    if (!isProgrammeScoped(args.groups, args.role)) return null;
    const companies = await store.listCompanies();
    const publishedTo = args.template?.groups ?? (await rulesToolBindingsFor(args.groups, args.toolId))?.groups;
    const picked = pickCompany(args.groups, companies, publishedTo);
    const programmeId = picked.company?.programmeId ?? pickProgramme(args.groups, companies, publishedTo);
    const programme = programmeId ? await store.getProgramme(programmeId) : null;
    const profile = picked.company ? await store.getCompanyProfile(picked.company.id) : null;
    const kit = picked.company ? await readCompanyKit(store, blobs, picked.company.id) : null;
    const out: RenderPartner = {
      ...(picked.company ? { company: { id: picked.company.id, name: picked.company.name, revision: profile?.revision ?? 0 } } : {}),
      ...(programme ? { programme: { id: programme.id, name: programme.name } } : {}),
      ...(kit && await kitVisible(args.groups, kit.assetId) ? { kit: { id: kit.assetId, revision: kit.revision } } : {}),
    };
    return out.company || out.programme ? out : null;
  };
  /** An overlay with the caller's company values bound, and the values a tool
   *  starts from: for org-config, Preview and the agents' schema, which have no
   *  template in hand. A `logo` binding takes the light-surface logo here; the
   *  app switches it with the mode. */
  const companyOverlayFor = async (overlay: ToolOverlay | undefined, toolId: string, groups: string[], company?: { ctx: CompanyContext | null; ambiguous: boolean }) => {
    const defaults = defaultsFor(overlay, groups);
    // A rules tool binds through its own publication, and locks what it binds.
    const rules = groups.some(isCompanyGroup) ? await rulesToolBindingsFor(groups, toolId) : null;
    if (!overlay?.bindings && !rules?.bindings) return { overlay, defaults };
    const { ctx, ambiguous } = company ?? await companyContextFor(groups, rules?.groups);
    const plan = planBindings({
      ...(overlay?.bindings ? { overlayBindings: overlay.bindings } : {}), ...(rules?.bindings ? { templateBindings: rules.bindings, rulesTool: true } : {}),
      overlayLocks: (id) => resolveInputAccess(overlay, id, groups).level === 'locked', ctx, ambiguous, theme: 'light',
    });
    return { overlay: bindOverlay(overlay, overlay, plan, groups, toolId, ctx?.company.name), defaults: { ...defaults, ...plan.values }, bindings: plan.bound as Record<string, string> };
  };
  // Templates only (plans/82 M2 W5): the tools someone uses only through the
  // templates published to them, and for a render, the templates they may name.
  // Who a render is for: groups, and the role, so an admin or owner is never scoped to a
  // programme in a render either, as in the gallery and the served index.
  const renderPrincipal = (user: { groups: string[]; role?: string } | null | undefined, groups?: string[]) =>
    ({ groups: groups ?? user?.groups ?? [], ...(user?.role ? { role: user.role } : {}) });
  const templatesOnlyOf = async (groups: string[], role?: string) => templatesOnlyFor(await store.listProgrammes(), await store.listCompanies(), groups, role);
  const templatesRequiredFor = async (groups: string[], role: string | undefined, toolId: string): Promise<Array<{ id: string; name: string }> | null> => {
    if (!(await templatesOnlyOf(groups, role)).has(toolId)) return null;
    const feed = (await servedIndex.forCaller({ groups })).index.assets ?? [];
    return feed.filter((a) => a.type === 'template' && (a.meta as { toolId?: unknown; retired?: unknown } | undefined)?.toolId === toolId && !(a.meta as { retired?: unknown }).retired)
      .map((a) => ({ id: a.id, name: typeof a.name === 'string' ? a.name : a.id }));
  };
  return { companyForRender, partnerForRender, templatesRequiredFor, companyContextFor, companyOverlayFor, partnerBlock, templatesOnlyOf, kitVisible, renderPrincipal };
}
