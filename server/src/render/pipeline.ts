import { parseProductionRequest, inspectWorkProduction, verifyProductionReport, ProductionError, productionApi, type ProductionRequest } from './production.ts';
/**
 * The render pipeline - the fourth HostV1 shell's core (plans/07).
 *
 * renderTool(): tool id + format + URL-mode query → bytes. It loads the tool via
 * the real engine, enforces policy (overlays) BEFORE rendering, renders the
 * hook-less fast path in jsdom, optionally composites a preview watermark, and
 * rasterises to PNG via resvg. An in-process LRU caches finished bytes, keyed by
 * the render cache-key contract (render/cache-key.ts) so a policy edit or pack
 * publish invalidates exactly the affected renders.
 *
 * The engine, jsdom, and resvg are HEAVY and imported LAZILY (dynamic import)
 * inside the functions that need them, so importing this module - which app.ts
 * does at boot - pulls in only zero-dep code (cache-key, overlay, org-config,
 * watermark, host). A boot that never renders stays instant.
 */
import { readFile, stat } from 'node:fs/promises';
import { workerQuery } from './worker-inputs.ts';
import type { RenderFileScope } from './read-ticket.ts';
import { governedInputs, requireGovernedInputs, requireRuleValues, projectRuleOverlay, finishRuleReport, markBrandDraft, type ManagedRuleContext } from '../brand/rules.ts';
import { join } from 'node:path';

import type { InstanceConfig } from '../config/instance.ts';
import type { EngineApi, IntentRecord, LoadedTool, Profile } from './contract.ts';
import { loadEngine } from './contract.ts';
import type { ToolOverlay, ParamViolation } from '../policy/overlay.ts';
import { checkParams, lockedValues } from '../policy/overlay.ts';
import { policyVersionOf } from '../policy/org-config.ts';
import { renderViaWorker, rasteriseViaWorker, renderMotion, WorkerError, type WorkerConfig } from './worker-client.ts';
import type { LoadedSigner } from './c2pa-signer.ts';
import { renderCacheKey } from './cache-key.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { createAssetObserver, effectivePolicySha256, evidenceHash, finishRenderEvidence, type RenderEvidence } from './evidence.ts';
import { inspectOutput, outputVerificationProblems, OutputVerificationError, parseOutputVerification, verificationTarget, type OutputVerification } from './output-inspection.ts';
import { applyPreviewWatermark, shouldWatermark, untilApprovedNote } from './watermark.ts';
import { renderInputsDigest } from './inputs-digest.ts';
import { templateFixedValues, templateOpenInputs, templateVariantDigest, type ExportReviewKey } from '../approvals/export-review-match.ts';
import { AssetHeldError, assetHeldReport, withRenderHost, type RenderAssetGate } from './host.ts';
import { ASSET_SCAN_MAX_DEPTH, ASSET_SCAN_MAX_NODES, AssetScanBoundExceeded, referencedAssetIds } from '../catalog/rights.ts';
import { createVmHookExecutor } from './vm-hooks.ts';
import { parseHostedProviderRef, type HostedAssetResult, type HostedProviderRef } from '../catalog/providers/asset-resolver.ts';
import {
  addPngProvenance, collectCatalogRefs, embedSvgProvenance, embedVideoProvenance, provenanceDoc, videoProvenanceTagsFor,
  type ProvenanceDoc, type ProvenanceIngredient,
} from './provenance.ts';

// The format ceiling lives in capabilities.ts (shared with org-config's
// advertisement - plans/23 §3.A); re-exported so render callers keep one import.
export {
  RENDER_TIER, WORKER_RASTER_FORMATS, WORKER_MOTION_FORMATS, renderCapabilities,
  type TierFormat, type RasterFormat, type MotionFormat, type RenderFormat, type RenderCapabilities,
} from './capabilities.ts';
import { isSvgTemplate, renderCapabilities } from './capabilities.ts';
import { loadToolOrRefuse, ToolLoadRefusal } from './tool-load.ts';
import { isPublishedTemplateRef, templateOverlay, templateSeed, type RenderTemplate } from '../catalog/templates.ts';
import { bindOverlay, defaultsFor, LOGO_FIELDS, themeOf, type BindingPlan, type Theme } from '../programmes/company-values.ts';
import { recordEnvironment, recordedThemes, variantApprovalRecord, type ApprovedVariantReview, type RenderPartner } from './record.ts';

/** Longest raster edge the resvg path will produce (an unbounded content-sized
 *  SVG must never dictate the allocation - mirrors the MCP service's cap). */
export const MAX_RASTER_EDGE_PX = 10_000;

/** Upper bound on the resvg scale factor itself - guards against a degenerate
 *  targetWidthPx producing an absurd scale before the aspect-ratio check below. */
const MAX_SCALE = 1e9;

/** Escape hatch during the Tier-B consolidation (plans/22): force the in-process
 *  resvg raster path even when a Chromium worker is configured. Lets a deploy fall
 *  back for one release if the worker raster path misbehaves. Removed with resvg. */
const LEGACY_RESVG = process.env.LW_RENDER_LEGACY_RESVG === '1';

/** A render that would draw files the caller may not (plans/82 M4): the caller's own named, the rest counted. */
function assetHeld(ids: string[], supplied: ReadonlySet<string>): RenderError {
  const report = assetHeldReport(ids, supplied);
  return new RenderError('ASSET_HELD', 422, report.message, undefined, { assets: report.assets, ...(report.more ? { more: report.more } : {}) });
}

/** A caller-facing render problem carrying an HTTP status + envelope code. */
export class RenderError extends Error {
  readonly code: string;
  readonly status: number;
  readonly violations?: ParamViolation[];
  /** Seconds the caller should back off - set when a saturated worker answered
   *  503 RENDER_BUSY (plans/23 §3.C); app.ts surfaces it as `Retry-After`. */
  retryAfter?: number;
  /** Extra fields for the error body, such as a retired template's `replacedBy`. */
  details?: Record<string, unknown>;
  constructor(code: string, status: number, message: string, violations?: ParamViolation[], details?: Record<string, unknown>) {
    super(message);
    this.name = 'RenderError';
    this.code = code;
    this.status = status;
    if (violations) this.violations = violations;
    if (details) this.details = details;
  }
}

/** A saturated worker (503 RENDER_BUSY + Retry-After) is a retryable capacity
 *  answer, not a worker fault - keep its code and back-off so app.ts can pass
 *  both to the client (plans/23 §3.C). Anything else stays the generic wrap. */
function renderErrorFromWorker(e: WorkerError): RenderError {
  const err = new RenderError(e.code ?? 'RENDER_WORKER_FAILED', e.status, e.message);
  if (e.retryAfter !== undefined) err.retryAfter = e.retryAfter;
  return err;
}

export interface RenderDeps {
  /** The approved export review matching a render, for `enforce.watermark:
   *  until-approved`. Absent (unit tests, older callers) nothing matches, so the mark stays. */
  approvedExportReview?: (key: ExportReviewKey & { toolVersion: string }) => Promise<ApprovedVariantReview | null>;
  workerReadToken?: string;
  workerFiles?: RenderFileScope;
  managedRules?: ManagedRuleContext;
  brandRevision?: string;
  config: InstanceConfig;
  /** Durable attempts collect fresh observations; cached bytes cannot attest a new attempt. */
  captureEvidence?: boolean;
  /** The Chromium render worker, when configured (config.render.worker.url set +
   *  LW_RENDER_WORKER_SECRET present). Absent ⇒ hooked and HTML-layout tools 501. */
  worker?: WorkerConfig;
  /** The instance C2PA signing identity, when configured. Present ⇒ every export
   *  carries a signed Content Credential; absent ⇒ unsigned provenance. */
  signer?: LoadedSigner | null;
  /** Resolve catalog refs the render consumed into provenance ingredients
   *  (plans/17: "«filename» from «provider»" travels with every export).
   *  Provided by app.ts, which can see the store + federation; absent (older
   *  callers, unit tests) → exports carry no provenance block. */
  resolveProvenance?: (refs: string[]) => Promise<ProvenanceIngredient[]>;
  /**
   * The instance-owned half of `catalogVersion` (plans/31 §6). The pack's own
   * catalog index is a file, so its mtime sees pack changes; instance assets
   * live in the store and their bytes can move under a stable id when a new
   * version lands or a rollback points the head at an older one. Without this
   * component a render that consumed `inst/<id>` would keep serving the old
   * bytes from cache under a key that never changed. Supplied by app.ts (which
   * can see the store) and memoized there; absent - older callers, unit tests -
   * leaves the key exactly as it was.
   */
  instanceCatalogVersion?: () => Promise<string> | string;
  /** Hosted rungs of the engine asset-provider grammar. Resolved before the
   * cache key and before worker dispatch so both render tiers see identical,
   * content-addressed values. */
  hostedResolver?: (ref: HostedProviderRef) => Promise<HostedAssetResult | null>;
  /** A published template the caller may use (plans/82 M2), looked up in the
   *  caller's own served feed: null when they cannot see it. Absent means this
   *  render path takes no published templates, and a render that names one is
   *  refused rather than run without its rules. */
  templateFor?: (id: string) => Promise<RenderTemplate | null>;
  /** A rules tool's files (plans/82 M2): this workspace's own build of a
   *  published Share with rules file, for this caller. Null for a pack tool. */
  toolFiles?: (toolId: string) => Promise<ReadonlyMap<string, Buffer> | null>;
  /** The templates this caller may start the tool from, when a programme they are in
   *  set it to templates only (plans/82 M2 W5); null when the tool is open to them. */
  templatesRequired?: (toolId: string) => Promise<Array<{ id: string; name: string }> | null>;
  /** The partner company values this caller's render takes (plans/82 M3,
   *  programmes/company-values.ts): null when nothing binds the tool or the
   *  caller is in no company. Absent means this render path binds nothing. */
  companyFor?: (args: { toolId: string; template: RenderTemplate | null; theme: Theme; toolOverlay: ToolOverlay | undefined; groups: string[] }) => Promise<RenderCompany | null>;
  /** The partner company and programme a render is for (plans/82 M3, section 6):
   *  recorded in its Content Credential. Null for anyone outside a programme. */
  partnerFor?: (args: { toolId: string; template: RenderTemplate | null; groups: string[]; role?: string }) => Promise<RenderPartner | null>;
  /** The design system that drew the render and its tokens, for the record. */
  designSystem?: () => Promise<{ id: string; label: string; tokens: unknown } | null>;
  /** What a programme-scoped caller may draw (plans/82 M4 and M6): the
   *  catalog files their own feed holds (scoped, and gated by licence with the
   *  gate on), every catalog id, so a value is read as a file only when it
   *  names one, and the feed's revision, so a cached render never outlives a
   *  change to what they may draw. Null for everyone else, which leaves the
   *  render as it was. */
  assetGate?: (groups: string[], role?: string) => Promise<{ allows(id: string): boolean; catalogIds: ReadonlySet<string>; revision: string } | null>;
}

/** What a render takes from the caller's partner company (plans/82 M3). */
export interface RenderCompany {
  plan: BindingPlan;
  company?: { id: string; name: string; revision: number };
  programme?: { id: string; name: string };
  /** The resolved asset a logo id renders as, or null when it cannot be read. */
  logo(id: string): Promise<unknown | null>;
}

export interface RenderRequest {
  production?: ProductionRequest;
  verification?: 'output-v1' | OutputVerification;
  signal?: AbortSignal;
  /** When the caller's render deadline falls (epoch ms). Worker calls stop
   *  retrying a refused connection before it, answering RENDER_BUSY. */
  deadlineAt?: number;
  toolId: string;
  format: string;
  /** URL-mode query string (no leading '?'), the shared param contract. */
  query: string;
  /** The caller's group set for policy resolution (never trusted for identity). */
  /** Who the render is for. `role` lets an admin or owner stay unscoped by a partner
   *  programme here, as in the gallery (programmes/types.ts isProgrammeScoped). */
  principal: { groups: string[]; role?: string } | null;
  /** Server-built profile for `bindToProfile` resolution - from the auth'd user, never params. */
  profile: Profile;
  /** All tool overlays (the policy version hashes the full set; the tool's own is derived). */
  overlays: Map<string, ToolOverlay>;
  /** Ask for the preview watermark (link/preview contexts). A tool overlay with
   *  `enforce.watermark: 'never'` still turns it off, and under `until-approved` an
   *  approved match does too. */
  watermarkPreview?: boolean;
  /** Skip embedding descriptive container tags on video exports when requested. */
  stripMetadata?: boolean;
  /** What the piece was asked to do, for its credential (automation/intents.ts intentRecordForRender). */
  intent?: IntentRecord;
  /** Whose reach the files are drawn under, when not the principal's: a
   *  signed tool link a partner made renders with no principal and draws only
   *  what its maker may draw now (plans/82 M4). */
  assetScope?: { groups: string[]; role?: string };
}

export interface RenderOutput {
  bytes: Uint8Array;
  mime: string;
  cacheKey: string;
  /** Present when the render consumed catalog assets and a resolver was wired. */
  provenance?: ProvenanceDoc;
  evidence?: RenderEvidence;
  /** Present under `until-approved`: plain words for how this render came out. */
  watermarkNote?: string;
  /** The partner the render was made for, as its credential records it (plans/82 M3). */
  partner?: RenderPartner;
  /** The file's credential carries the intent the request gave. */
  intentRecorded?: boolean;
}

/** Every string inside some values, read to the same bound a gate check reads to. */
function stringsIn(values: unknown): string[] {
  const out: string[] = [];
  let budget = ASSET_SCAN_MAX_NODES;
  const walk = (v: unknown, depth: number): void => {
    if (v === null || v === undefined) return;
    if (--budget < 0 || depth > ASSET_SCAN_MAX_DEPTH) throw new AssetScanBoundExceeded();
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) walk(x, depth + 1);
  };
  walk(values, 0);
  return out;
}

async function resolveHostedValues(value: unknown, resolve?: RenderDeps['hostedResolver'], named?: (raw: string) => boolean): Promise<unknown> {
  if (!resolve) return value;
  // URL mode wraps asset inputs as {source,id,_unresolved}; resolve the whole
  // reference. Recursing into its id would replace that string with an object
  // and leave the engine with an asset it can no longer identify.
  const asset = value && typeof value === 'object' && !Array.isArray(value) ? value as { source?: unknown; id?: unknown } : null;
  const ref = parseHostedProviderRef(value) ?? (asset && ['library', 'remote', 'user'].includes(String(asset.source)) ? parseHostedProviderRef(asset.id) : null);
  if (ref && (ref.provider === 'cms' || ref.provider === 'net')) {
    // A gated caller hears about a ref only when they gave it themselves; a
    // template's or a policy's ref is not theirs to learn of (plans/82 M4).
    const unnamed = named && !named(ref.raw);
    let result: Awaited<ReturnType<NonNullable<RenderDeps['hostedResolver']>>>;
    try { result = await resolve(ref); } catch (e) {
      if (unnamed) throw new RenderError('ASSET_PROVIDER_UNAVAILABLE', 422, 'A file this render uses could not be resolved.');
      throw e;
    }
    if (!result) throw new RenderError('ASSET_PROVIDER_UNAVAILABLE', 422, unnamed ? 'A file this render uses could not be resolved.' : `No hosted resolver could resolve ${ref.raw}`);
    return result.asset;
  }
  if (Array.isArray(value)) return Promise.all(value.map((item) => resolveHostedValues(item, resolve, named)));
  if (value && typeof value === 'object') {
    const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await resolveHostedValues(item, resolve, named)] as const));
    return Object.fromEntries(entries);
  }
  return value;
}

/**
 * The published template a render names (`template=inst/<id>`, plans/82 M2),
 * checked before anything is rendered: the caller must see it in their own
 * feed, it must start this tool, and a retired one answers 410 with what
 * replaced it. A bare `template=<id>` is a tool's own shipped template and is
 * left as it always was.
 */
async function renderTemplateFor(deps: RenderDeps, query: string, toolId: string): Promise<RenderTemplate | null> {
  const ref = new URLSearchParams(query).get('template');
  if (!ref || !ref.startsWith('inst/')) return null;
  if (!isPublishedTemplateRef(ref)) throw new RenderError('TEMPLATE_NOT_FOUND', 404, 'No such template.');
  if (!deps.templateFor) throw new RenderError('TEMPLATE_UNAVAILABLE', 422, 'This render cannot start from a published template.');
  const template = await deps.templateFor(ref);
  if (!template) throw new RenderError('TEMPLATE_NOT_FOUND', 404, 'No such template.');
  if (template.retired) {
    throw new RenderError('TEMPLATE_RETIRED', 410, template.retired.replacedBy
      ? `This template was retired. Use ${template.retired.replacedBy} instead.` : 'This template was retired.',
    undefined, template.retired.replacedBy ? { replacedBy: template.retired.replacedBy } : undefined);
  }
  if (template.toolId !== toolId) throw new RenderError('TEMPLATE_TOOL_MISMATCH', 422, `This template starts ${template.toolId}, not ${toolId}.`);
  // A template that keeps its colourway and mode refuses a request to change
  // them, the same way it refuses a fixed input.
  const params = new URLSearchParams(query);
  const theme = template.fixedTheme ? ['ds', '_themes'].filter((key) => params.has(key)) : [];
  if (theme.length) {
    throw new RenderError('INPUT_LOCKED', 422, `The template fixes the colourway and mode: ${theme.join(', ')}`,
      theme.map((param) => ({ param, code: 'INPUT_LOCKED' as const })));
  }
  return template;
}

/** A rules tool's own rules, checked before a durable render is accepted, so a
 *  refused input answers at once rather than as a failed render (plans/82 M7). */
export async function checkDesignRules(engine: EngineApi, tool: LoadedTool, query: string, format: string): Promise<void> {
  const expanded = vectorFieldParams(await engine.expandQuery(query), tool.manifest);
  const st = engine.parseUrlState(expanded, tool.manifest);
  requireDesignRules(engine, tool.manifest, expanded, st.values as Record<string, unknown>, format);
}

type VectorInput = { id: string; type: string; urlKey?: string; fields?: { id: string }[] };

/**
 * URL mode reads a vector input only as one flat param per field (`frame.x=30`).
 * The API and MCP take inputs as JSON, so a vector arrives as one object, which
 * queryFromInputs writes as `frame={"x":30,...}`. That form becomes the
 * per-field params here, before the query is read, so a framing value given as
 * an object renders and digests the same as the same value given per field.
 */
export function vectorFieldParams(query: string, manifest: LoadedTool['manifest']): string {
  const vectors = ((manifest.inputs ?? []) as VectorInput[]).filter((input) => input.type === 'vector');
  if (!vectors.length) return query;
  const params = new URLSearchParams(query);
  let changed = false;
  for (const input of vectors) {
    for (const key of [input.id, input.urlKey].filter((k): k is string => !!k)) {
      const raw = params.get(key);
      if (raw === null || !raw.trimStart().startsWith('{')) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      params.delete(key);
      changed = true;
      for (const field of input.fields ?? []) {
        const value = (parsed as Record<string, unknown>)[field.id];
        if ((typeof value === 'number' || typeof value === 'string') && !params.has(`${key}.${field.id}`)) params.set(`${key}.${field.id}`, String(value));
      }
    }
  }
  return changed ? params.toString() : query;
}

/** One refusal under a rules tool's own rules, as validate lists them and the
 *  render answers the first kind of. */
export interface DesignRuleIssue { code: 'INPUT_LOCKED' | 'FORMAT_NOT_ALLOWED' | 'INPUT_NOT_ALLOWED'; message: string; param?: string }

/** Every param a rules tool reads: each declared input by id and urlKey, and a
 *  vector input's per-field params. */
function designParamKeys(manifest: LoadedTool['manifest']): Set<string> {
  const keys = new Set<string>();
  for (const input of (manifest.inputs ?? []) as VectorInput[]) {
    for (const key of [input.id, input.urlKey].filter((k): k is string => !!k)) {
      keys.add(key);
      if (input.type === 'vector') for (const field of input.fields ?? []) keys.add(`${key}.${field.id}`);
    }
  }
  return keys;
}

/**
 * The issues a request raises under a rules tool's own rules (plans/82 M2):
 * a param the tool does not read (INPUT_LOCKED), a format the designer did not
 * enable (FORMAT_NOT_ALLOWED, checked only when a format is given) and a value
 * outside the designer's choices (INPUT_NOT_ALLOWED). Empty for any other tool.
 */
export function designRuleIssues(engine: EngineApi, manifest: LoadedTool['manifest'], query: string, values: Record<string, unknown>, format?: string): DesignRuleIssue[] {
  const policy = (manifest as { designTool?: { formats?: string[] } }).designTool;
  if (!policy) return [];
  const issues: DesignRuleIssue[] = [];
  const known = designParamKeys(manifest);
  const fixed = [...new Set([...new URLSearchParams(query).keys()])].filter((key) => !engine.RESERVED.has(key) && !known.has(key));
  for (const param of fixed) issues.push({ code: 'INPUT_LOCKED', message: `The designer fixed ${param}`, param });
  if (format !== undefined && Array.isArray(policy.formats) && !policy.formats.includes(format)) {
    issues.push({ code: 'FORMAT_NOT_ALLOWED', message: `The designer allows only ${policy.formats.join(', ')} for this tool` });
  }
  try { engine.assertDesignValues(policy, values); }
  catch (error) {
    const inputs = (manifest.inputs ?? []) as { id: string; label?: string }[];
    for (const message of String((error as Error).message ?? error).split('\n').filter(Boolean)) {
      const input = inputs.find((i) => message.startsWith(`${i.label || i.id}:`))
        ?? inputs.find((i) => Object.hasOwn(values, i.id) && message.includes(i.id)) ?? inputs.find((i) => Object.hasOwn(values, i.id));
      issues.push({ code: 'INPUT_NOT_ALLOWED', message, ...(input ? { param: input.id } : {}) });
    }
  }
  return issues;
}

/**
 * A rules tool's own rules (plans/82 M2): a tool whose manifest carries a
 * `designTool` policy was made with Share with rules, and the designer fixed
 * everything it does not declare. A param that names anything else answers
 * 422 INPUT_LOCKED instead of being dropped, so an agent knows it was refused;
 * a value outside the designer's choices (an option, a range, an approved
 * image) answers 422 INPUT_NOT_ALLOWED; and only the designer's formats render.
 */
function requireDesignRules(engine: EngineApi, manifest: LoadedTool['manifest'], query: string, values: Record<string, unknown>, format: string): void {
  const issues = designRuleIssues(engine, manifest, query, values, format);
  const locked = issues.filter((issue) => issue.code === 'INPUT_LOCKED').map((issue) => issue.param!);
  if (locked.length) {
    throw new RenderError('INPUT_LOCKED', 422, `The designer fixed these: ${locked.join(', ')}`,
      locked.map((param) => ({ param, code: 'INPUT_LOCKED' as const })));
  }
  const format_ = issues.find((issue) => issue.code === 'FORMAT_NOT_ALLOWED');
  if (format_) throw new RenderError('FORMAT_NOT_ALLOWED', 403, format_.message);
  const values_ = issues.filter((issue) => issue.code === 'INPUT_NOT_ALLOWED');
  if (values_.length) {
    const param = values_.find((issue) => issue.param)?.param ?? '';
    throw new RenderError('INPUT_NOT_ALLOWED', 422, values_.map((issue) => issue.message).join('\n'), param ? [{ param, code: 'INPUT_NOT_ALLOWED' }] : undefined);
  }
}

/** A failed tool load, as the render error the routes already answer. */
async function loadForRender<T>(toolId: string, load: (toolId: string) => Promise<T>): Promise<T> {
  try { return await loadToolOrRefuse(toolId, load); }
  catch (e) {
    if (e instanceof ToolLoadRefusal) throw new RenderError(e.code, e.status, e.message);
    throw e;
  }
}

export async function renderTool(deps: RenderDeps, req: RenderRequest): Promise<RenderOutput> {
  const production = parseProductionRequest(req.production);
  if (!production?.repair) {
    const out = await renderCandidate(deps, req);
    if (production) await verifyProductionReport(out.evidence?.production, out.bytes, production);
    return out;
  }
  const engine = await loadEngine(), plan = production.repair;
  const tool = await loadForRender(req.toolId, id => engine.loadTool(id, path => readFile(join(deps.config.instance.pack, 'tools', path), 'utf8')));
  const expanded = vectorFieldParams(await engine.expandQuery(req.query), tool.manifest), state = engine.parseUrlState(expanded, tool.manifest);
  const declared = new Set((tool.manifest.inputs as { id: string }[]).map(input => input.id));
  if (Object.keys(plan.permitted).some(key => !declared.has(key))) throw new ProductionError(['repair-input-not-declared']);
  const inputs = Object.fromEntries(engine.buildInputModel(tool.manifest, { profile: { ...req.profile }, initial: state.values }).filter(i => declared.has(i.id)).map(i => [i.id, i.value]));
  const run = await productionApi.runProductionRepairs(inputs, plan, {
    render: async values => {
      const query = new URLSearchParams(expanded);
      for (const key of Object.keys(plan.permitted)) query.set(key, typeof values[key] === 'string' ? values[key] as string : JSON.stringify(values[key]));
      const out = await renderCandidate(deps, { ...req, query: query.toString() });
      if (!out.evidence?.production) throw new ProductionError(['production-report-missing']);
      return { ...out, report: out.evidence.production, contract: production.contract };
    },
    propose: (values, report) => productionApi.proposeProductionPatch(values, report, plan),
  }, req.signal);
  const last = run.attempts.at(-1)!;
  try { await verifyProductionReport(last.report, last.bytes, production); }
  catch (error) { if (error instanceof ProductionError) error.attempts = run.attempts.map(a => a.report); throw error; }
  const { id: _id, apiVersion: _api, coverage: _coverage, outputSha256: _sha, ...body } = last.evidence!;
  const evidence = finishRenderEvidence({ ...body, productionAttempts: run.attempts.map(a => a.report) }, last.bytes);
  return { bytes: last.bytes, mime: last.mime, cacheKey: last.cacheKey, ...(last.provenance ? { provenance: last.provenance } : {}), evidence,
    ...(last.watermarkNote ? { watermarkNote: last.watermarkNote } : {}) };
}

async function renderCandidate(deps: RenderDeps, req: RenderRequest): Promise<RenderOutput> {
  req.signal?.throwIfAborted();
  // 'jpeg' is the same format as 'jpg' everywhere downstream (the worker
  // normalises too) - fold it before the gate so both spellings behave alike.
  const format = req.format.toLowerCase() === 'jpeg' ? 'jpg' : req.format.toLowerCase();
  const isMotion = format === 'mp4' || format === 'webm';
  if (isMotion && (!deps.worker || LEGACY_RESVG)) {
    throw new RenderError('WORKER_NOT_CONFIGURED', 501,
      `Format "${req.format}" needs the Chromium render worker, and this deployment does not run one.`);
  }
  // Capability gate: the SAME function that fills org_config's render block
  // (plans/23 §3.A), so what shells are offered and what this gate accepts can
  // never drift. A worker widens the set (plans/22 §6.3); the legacy-resvg
  // escape hatch narrows it back to the workerless tier, honestly.
  const caps = renderCapabilities(!!deps.worker && !LEGACY_RESVG);
  if (!caps.formats.includes(format)) {
    throw new RenderError('UNSUPPORTED_FORMAT', 400,
      `Format "${req.format}" is not rendered here — supported: ${caps.formats.join(', ')}`);
  }

  const engine = await loadEngine();
  req.signal?.throwIfAborted();
  const pack = deps.config.instance.pack;
  let verification: OutputVerification | undefined;
  try { verification = parseOutputVerification(req.verification); }
  catch { throw new RenderError('INVALID_VERIFICATION', 400, 'Unsupported output verification profile or dimensions.'); }
  const production = parseProductionRequest(req.production);
  if (production && production.contract.format !== format) throw new RenderError('INVALID_PRODUCTION', 400, 'Production format differs from the render request.');
  const observer = deps.captureEvidence || verification || production || deps.managedRules ? createAssetObserver() : undefined;
  const inputIds = [...new Set([...(production?.contract.requirements.filter(r => r.kind === 'input').map(r => r.location) ?? []), ...Object.values(deps.managedRules?.mapping?.fields ?? {})])];
  const resolvedProviders = new Map<string, Promise<HostedAssetResult | null>>();
  const hostedResolver: RenderDeps['hostedResolver'] = deps.hostedResolver ? async (ref) => {
    let pending = resolvedProviders.get(ref.raw);
    if (!pending) {
      pending = deps.hostedResolver!(ref);
      // Preflight and the engine's re-resolution must see the same returned
      // asset. This cache lasts for one attempt and holds at most 256 refs.
      if (resolvedProviders.size < 256) resolvedProviders.set(ref.raw, pending);
    }
    const result = await pending;
    if (result) observer?.observe('provider', result.asset);
    return result;
  } : undefined;

  // Load the tool through the real engine (validates the manifest + enforces its
  // engineVersion range). fetchFile resolves against <pack>/tools/.
  const files: RenderEvidence['tool']['files'] = [];
  const built = await deps.toolFiles?.(req.toolId) ?? null;
  const fetchFile = async (p: string): Promise<string> => {
    const own = built?.get(p.slice(p.indexOf('/') + 1));
    if (built && !own) throw Object.assign(new Error(`no such file: ${p}`), { code: 'ENOENT' });
    const text = own ? own.toString('utf8') : await readFile(join(pack, 'tools', p), 'utf8');
    files.push({ path: p, sha256: sha256Hex(text), size: Buffer.byteLength(text) });
    return text;
  };
  const tool: LoadedTool = await loadForRender(req.toolId, id => engine.loadTool(id, fetchFile));

  // A hooked tool can't run in the in-process jsdom fast path (its hooks.js may
  // use real browser APIs). It renders in-process only when the pack is curated
  // to allow it; otherwise it goes to the isolated Chromium worker, and 501s only
  // when no worker is configured. A hook-less template with no <svg> lays out
  // HTML, which needs a browser's layout too, so it also goes to the worker when
  // there is one, and otherwise 501s like toolServerFormats says. A hooked tool's
  // hooks may write the SVG themselves (qr-code's {{{svgContent}}}), so its
  // template text says nothing. Decision applied AFTER policy/baking below.
  const hooked = !!tool.hooksSource && !deps.config.render.allowHooksInFastPath;
  const htmlLayout = !tool.hooksSource && !isSvgTemplate(tool.template);
  const inWorker = isMotion || hooked || (htmlLayout && !!deps.worker);

  // Parse the shared URL-mode query (unpacking a packed z= first).
  const expanded = vectorFieldParams(await engine.expandQuery(req.query), tool.manifest);
  const motionQueryParams: Record<string, string> = {};
  if (isMotion) {
    const rawParams = new URLSearchParams(expanded);
    for (const key of ['fps', 'seconds', 'wait', 'codec', 'vq', 'hdr', 'depth', 'cuts', 'motionblur', 'seqrange', 'ds', '_themes', 's'] as const) {
      const val = rawParams.get(key);
      if (val !== null) motionQueryParams[key] = val;
    }
    if (motionQueryParams.seconds !== undefined) {
      const sec = Number(motionQueryParams.seconds);
      if (!Number.isFinite(sec) || sec <= 0 || sec > 120) {
        throw new RenderError('INVALID_INPUT', 422, 'Motion duration must be greater than 0 and at most 120 seconds.');
      }
    }
  }
  const st = engine.parseUrlState(expanded, tool.manifest);
  const template = await renderTemplateFor(deps, expanded, req.toolId);
  // Templates only (programmes/templates-only.ts): the render must start from one of
  // the caller's published templates, and the refusal lists them.
  const required = template ? null : await deps.templatesRequired?.(req.toolId) ?? null;
  if (required) {
    throw new RenderError('TEMPLATE_REQUIRED', 422,
      `${req.toolId} is used here only through its published templates. Name one with template=inst/<id>.`,
      undefined, { templates: required });
  }
  const declaredIds = (tool.manifest.inputs as { id: string }[]).map((input) => input.id);
  requireDesignRules(engine, tool.manifest, expanded, st.values as Record<string, unknown>, format);

  // Policy BEFORE render. A caller that supplies a locked/hidden/not-allowed
  // param is refused (422); then the overlay's locked values are baked over the
  // caller's - so a locked input renders its policy value regardless of input.
  const groups = req.principal?.groups ?? [];
  const toolOverlay = deps.managedRules ? projectRuleOverlay(req.overlays.get(req.toolId), deps.managedRules, groups) : req.overlays.get(req.toolId);
  // The partner company's values (plans/82 M3, programmes/company-values.ts).
  // A logo field renders as the company's own asset, read here so both render
  // tiers see the same bytes; a logo that cannot be read is left unbound.
  const company = await deps.companyFor?.({ toolId: req.toolId, template, theme: themeOf(st.tokenSelection), toolOverlay, groups }) ?? null;
  const inputTypes = new Map((tool.manifest.inputs as Array<{ id: string; type?: string }>).map((i) => [i.id, i.type]));
  const companyValues: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(company?.plan.values ?? {})) {
    if (!declaredIds.includes(id)) continue;
    if (LOGO_FIELDS.has(company!.plan.bound[id]!) && inputTypes.get(id) === 'asset') {
      const ref = await company!.logo(raw);
      if (ref) companyValues[id] = ref;
    } else companyValues[id] = raw;
  }
  const plan = company ? { ...company.plan, locked: company.plan.locked.filter((id) => Object.hasOwn(companyValues, id)) } : null;
  // Who the piece is for, as its credential records it (plans/82 M3, section 6).
  const partner = await deps.partnerFor?.({ toolId: req.toolId, template, groups, ...(req.principal?.role ? { role: req.principal.role } : {}) }) ?? null;
  // A template's rules join the tool's own, stricter wins (catalog/templates.ts),
  // and a bound input they fix is fixed to the company's value.
  const templated = template ? templateOverlay(toolOverlay, template, groups, declaredIds) : toolOverlay;
  const overlay = plan ? bindOverlay(templated, toolOverlay, plan, groups, req.toolId, company!.company?.name, (id) => companyValues[id]) : templated;
  // Where the render starts, least specific first: the overlay's defaults for
  // these groups, the template's values, then the company's. The caller's own
  // values land on top, and the fixed ones are baked over everything below.
  // Someone in two companies gets the tool's own default for a bound input.
  const templateStart = template ? templateSeed(template.values, declaredIds) : {};
  if (plan?.ambiguous) for (const id of Object.keys(plan.bound)) delete templateStart[id];
  const overlayDefaults = templateSeed(defaultsFor(req.overlays.get(req.toolId), groups), declaredIds);
  const seed = { ...overlayDefaults, ...templateStart, ...companyValues };
  // Per-tool format policy (overlay enforce.formats - plans/23 §3.A): a format
  // the deployment CAN produce may still be disallowed for this tool. A policy
  // 403, deliberately distinct from the capability 400 at the top: absent (400)
  // vs forbidden-for-this-tool (403), so shells and operators can tell which.
  if (overlay?.enforce?.formats
      && !overlay.enforce.formats.some((f) => (f === 'jpeg' ? 'jpg' : f) === format)) {
    throw new RenderError('FORMAT_NOT_ALLOWED', 403,
      `Policy allows only ${overlay.enforce.formats.join(', ')} for "${req.toolId}"`);
  }
  // Whether this tool's files carry the organisation's credential (overlay
  // enforce.c2pa). Required and impossible is refused before any drawing starts.
  const credentialRule = overlay?.enforce?.c2pa;
  const signer = credentialRule === 'off' ? null : deps.signer ?? null;
  if (credentialRule === 'org-identity' && !signer) {
    throw new RenderError('CREDENTIAL_REQUIRED', 503, `Policy requires your organisation's Content Credential on "${req.toolId}", and this server has no signing identity`);
  }
  const violations = checkParams(st.values as Record<string, unknown>, overlay, groups);
  if (violations.length) {
    const params = violations.map((v) => v.param).join(', ');
    throw new RenderError(violations[0]!.code, 422,
      `Policy forbids these params for your access: ${params}`, violations);
  }
  // What the caller may draw (plans/82 M4 and M6): a file their own feed
  // leaves out is never drawn. Every file the values or the tool's defaults
  // name is checked here, before either render tier runs and before a seeded
  // provider ref is resolved; the in-process host answers every lookup, read
  // and listing from the same feed, and the worker reads the catalog as this
  // caller. A refusal names only files the caller named themselves, and a
  // provider that cannot resolve a ref the caller did not give says so
  // without naming it.
  const scope = req.assetScope ?? { groups, ...(req.principal?.role ? { role: req.principal.role } : {}) };
  const gate = await deps.assetGate?.(scope.groups, scope.role) ?? null;
  const hostGate: RenderAssetGate | undefined = gate ? { allows: (id) => gate.allows(id), held: new Set(), catalogIds: gate.catalogIds } : undefined;
  const supplied: ReadonlySet<string> = gate ? new Set(referencedAssetIds(st.values, gate.catalogIds)) : new Set();
  const defaults = Object.fromEntries((tool.manifest.inputs as Array<{ id: string; default?: unknown }>).map((i) => [i.id, i.default]));
  const strictly = <T>(check: () => T): T => {
    try { return check(); } catch (e) {
      if (e instanceof AssetScanBoundExceeded) throw new RenderError('VALUES_TOO_LARGE', 422, e.message);
      throw e;
    }
  };
  const unresolved = { ...seed, ...st.values, ...lockedValues(overlay, groups) };
  if (gate) {
    // A rules tool from the feed reaches a catalog file only through an asset
    // input (rules-tools.ts refuses a linked picture), so its defaults and the
    // values cover it as they do a pack tool.
    const named = strictly(() => referencedAssetIds({ ...defaults, ...unresolved }, gate.catalogIds, { strict: true })).filter((id) => !gate.allows(id));
    if (named.length) throw assetHeld(named, supplied);
  }
  const callerRefs = gate ? new Set(strictly(() => stringsIn(st.values))) : null;
  const bakedValues = await resolveHostedValues(unresolved, hostedResolver, callerRefs ? (raw) => callerRefs.has(raw) : undefined) as Record<string, unknown>;
  if (gate) {
    // A resolved provider file names its catalog id: the same check again.
    const named = strictly(() => referencedAssetIds({ ...defaults, ...bakedValues }, gate.catalogIds, { strict: true })).filter((id) => !gate.allows(id));
    if (named.length) throw assetHeld(named, supplied);
  }
  const initialValues = deps.managedRules ? Object.fromEntries(engine.buildInputModel(tool.manifest, { profile: { ...req.profile }, initial: bakedValues }).map(i => [i.id, i.value])) : {};
  requireRuleValues(deps.managedRules, { ...initialValues, ...bakedValues });
  const governed = deps.managedRules ? governedInputs(req.overlays.get(req.toolId), groups, Object.keys(initialValues)) : [];
  requireGovernedInputs(governed, Object.fromEntries(governed.flatMap(({ id }) => initialValues[id] === undefined ? [] : [[id, evidenceHash(initialValues[id])]])));
  inputIds.push(...governed.map(c => c.id).filter(id => !inputIds.includes(id)));
  if (inputIds.length > 128) throw new RenderError('INPUT_OBSERVATION_LIMIT', 422, 'Too many input checks for one render.');

  // Cache key: tool + version + engine + catalog + policy + format + baked params.
  // The catalog half is the pack's index version AND the instance-owned assets'
  // fingerprint, so a head move on an inst/* asset invalidates every render
  // that could have consumed it (plans/31 §6).
  const catalogVersion = await catalogVersionOf(deps, pack);
  const policyVersion = policyVersionOf(req.overlays, {});
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const sourceHash = evidenceHash(files);
  // `until-approved` reads the approval record on every render, so a decision takes
  // effect on the next one. A lookup that fails leaves the mark on.
  const watermarkRule = overlay?.enforce?.watermark;
  // One approval can cover a template's variants (plans/82 M7): then the key is the
  // template's fixed inputs only, at the values this render fixes them to, so a
  // partner's price or logo changes nothing. A template with no editable list
  // fixes nothing, and each of its files needs its own approval.
  const variantOpen = template && overlay?.enforce?.approvalCovers === 'template-variants'
    ? templateOpenInputs(template, req.overlays.get(req.toolId)?.bindings) : null;
  const coversVariants = !!variantOpen;
  const inputsDigest = watermarkRule !== 'until-approved' ? null
    : variantOpen ? templateVariantDigest(template!, variantOpen, templateFixedValues(declaredIds, variantOpen, { ...overlayDefaults, ...templateStart }, lockedValues(overlay, groups)))
    : renderInputsDigest(engine, tool.manifest, { ...seed, ...st.values } as Record<string, unknown>, overlay, groups, req.profile);
  const approval = inputsDigest
    ? await deps.approvedExportReview?.({ toolId: req.toolId, toolVersion: String(tool.manifest.version), format, inputsDigest }).catch(() => null) ?? null
    : null;
  const watermark = shouldWatermark(watermarkRule, req.watermarkPreview === true, !!approval);
  const untilApproved = inputsDigest
    ? { marked: watermark, note: untilApprovedNote(watermark), approvalId: approval?.id ?? null, inputsDigest,
      ...(coversVariants ? { covers: 'template-variants' as const, template: { id: template!.id, version: template!.version } } : {}) } : undefined;
  const pxW = toPx(engine, st.width, st.unit, st.dpi);
  const pxH = toPx(engine, st.height, st.unit, st.dpi);
  const context: RenderEvidence['context'] = {
    paramsHash: evidenceHash(bakedValues), profileHash: evidenceHash(req.profile), groupsHash: evidenceHash([...new Set(groups)].sort()),
    policyVersion, catalogVersion, format, widthPx: pxW, heightPx: pxH, watermark,
    renderer: inWorker ? 'chromium-worker' : 'work-jsdom',
    rasterizer: format === 'svg' ? 'none' : deps.worker && !LEGACY_RESVG ? 'chromium-worker' : 'resvg',
    signerCertificateHash: signer ? sha256Hex(signer.certDer) : null,
  };
  const resolved: RenderEvidence['resolved'] = { designRevision: deps.brandRevision ?? null,
    effectivePolicySha256: effectivePolicySha256(overlay, groups, [...(tool.manifest.inputs as { id: string }[]).map(i => i.id), ...Object.keys(st.values)], deps.managedRules) };
  const cacheKey = renderCacheKey({
    toolId: req.toolId,
    toolVersion: tool.manifest.version,
    engineVersion: engine.ENGINE_VERSION,
    catalogVersion,
    policyVersion,
    format,
    params: bakedValues,
    context: { ...context, sourceHash, ...(untilApproved ? { untilApproved: untilApproved.approvalId } : {}),
      ...(template ? { template: { id: template.id, version: template.version, editable: template.editable ?? null } } : {}), brand: deps.managedRules ?? null, pack: evidenceHash(pack), instance: evidenceHash(deps.config.instance.baseUrl),
      // A signed file records the partner, so a profile revision moves the bytes.
      ...(partner && signer ? { partner } : {}),
      ...(req.intent && signer ? { intent: req.intent } : {}),
      // What the caller may draw: a withdrawn choice or mark moves the key.
      ...(gate ? { assets: gate.revision } : {}),
      ...(isMotion && Object.keys(motionQueryParams).length ? { motionQuery: motionQueryParams } : {}),
      ...(req.stripMetadata ? { stripMetadata: true } : {}),
      worker: deps.worker ? evidenceHash(deps.worker.url) : null,
      signer: signer ? evidenceHash({ chain: signer.chain.map((cert) => sha256Hex(cert)), claimGenerator: signer.claimGenerator }) : null },
  });

  // Hooks can read mutable state outside this host. Durable receipts always
  // observe a fresh attempt, even when a previous output has the same request key.
  const cacheable = !observer && !tool.manifest.hooks;
  const cached = cacheable ? cacheGet(cacheKey) : undefined;
  if (cached) return { bytes: cached.bytes, mime: cached.mime, cacheKey, ...(cached.provenance ? { provenance: cached.provenance } : {}),
    ...(untilApproved ? { watermarkNote: untilApproved.note } : {}), ...(partner ? { partner } : {}) };

  // Render path: hooked or HTML-layout tool → Chromium worker (or 501 when none);
  // otherwise the in-process jsdom fast path. Both converge on an SVG string post-processed
  // identically below (watermark → provenance → raster).
  let workerEvidence: import('./worker-client.ts').WorkerEvidence | undefined;
  let runtimeEvidence: RenderEvidence['runtime'];
  let productionInputs: Record<string, string> | undefined;
  let provenance: ProvenanceDoc | undefined;
  let brandReport: Awaited<ReturnType<typeof finishRuleReport>>;
  let sourceObserved = true;
  let out: CacheEntry;

  if (isMotion) {
    let motionOut: { bytes: Uint8Array; mime: string };
    try {
      const model = engine.buildInputModel(tool.manifest, { profile: { ...req.profile }, initial: bakedValues });
      const boundValues = Object.fromEntries(model
        .filter(input => input.bindToProfile).map(input => [input.id, input.value]));
      const readable = workerQuery(engine, model, { ...boundValues, ...bakedValues, ...motionQueryParams,
        ...(pxW ? { width: st.width } : {}), ...(pxH ? { height: st.height } : {}),
        ...(st.unit ? { unit: st.unit } : {}), ...(st.dpi ? { dpi: st.dpi } : {}),
      }, deps.config.instance.baseUrl, deps.workerFiles);
      const packed = readable.length > 4096 ? await engine.packQuery(readable) : null;
      const query = packed && packed.length + 2 < readable.length ? `z=${packed}` : readable;
      if (Buffer.byteLength(query) > 8 * 1024) {
        throw new RenderError('RENDER_INPUT_TOO_LARGE', 413, 'document exceeds the browser navigation budget after packing');
      }
      const maxDurationSec = production?.contract.profile === 'lolly/production-motion-v1'
        ? Math.min(120, Math.max(1, Math.ceil(production.contract.motion.seconds + production.contract.motion.secondsTolerance)))
        : 120;
      req.signal?.throwIfAborted();
      motionOut = await renderMotion(deps.worker!, {
        ...(deps.workerReadToken ? { readToken: deps.workerReadToken } : {}),
        ...(deps.brandRevision ? { brandRevision: deps.brandRevision } : {}),
        ...(production || deps.managedRules ? { evidence: true, inputIds } : {}),
        toolId: req.toolId,
        query,
        overrides: {},
        format: format as 'mp4' | 'webm',
        watermark,
        maxDurationSec,
        profile: req.profile,
      }, {
        signal: req.signal,
        ...(req.deadlineAt ? { deadlineAt: req.deadlineAt } : {}),
        onEvidence: value => { workerEvidence = value; productionInputs = value.inputs; },
      });
    } catch (e) {
      if (e instanceof WorkerError) throw renderErrorFromWorker(e);
      throw e;
    }
    sourceObserved = files.every(file => workerEvidence?.resources.some(r => {
      try { return new URL(r.url).pathname.endsWith(`/tools/${file.path}`) && r.sha256 === file.sha256; } catch { return false; }
    }));
    requireGovernedInputs(governed, sourceObserved ? productionInputs ?? {} : {});
    brandReport = await finishRuleReport(deps.managedRules, initialValues, sourceObserved ? productionInputs ?? {} : {});
    if (brandReport?.disposition === 'draft') markBrandDraft('');
    if (deps.resolveProvenance) {
      const resourceUrls = (workerEvidence?.resources ?? []).map(r => r.url).join('\n');
      const refs = collectCatalogRefs(resourceUrls, bakedValues);
      if (refs.length) {
        try {
          const ingredients = await deps.resolveProvenance(refs);
          if (ingredients.length) provenance = provenanceDoc(ingredients);
        } catch { /* attribution is best-effort; the render itself is not */ }
      }
    }
    let bytes = motionOut.bytes;
    if (!req.stripMetadata) {
      bytes = embedVideoProvenance(
        engine,
        bytes,
        format as 'mp4' | 'webm',
        videoProvenanceTagsFor(req.toolId, deps.config.instance.baseUrl, provenance),
      );
    }
    out = { bytes, mime: motionOut.mime, ...(provenance ? { provenance } : {}) };
  } else {
    let svgStr: string;
    if (inWorker) {
      if (!deps.worker) {
        throw new RenderError('HOOKED_TOOL_NEEDS_CHROMIUM', 501,
          `Tool "${req.toolId}" ships hooks; the in-process render path runs hook-less tools only ` +
          `(set render.allowHooksInFastPath for a curated pack, or configure render.worker.url + ` +
          `LW_RENDER_WORKER_SECRET for the Chromium worker - see docs/configuration.md)`);
      }
      try {
        const model = engine.buildInputModel(tool.manifest, { profile: { ...req.profile }, initial: bakedValues });
        const boundValues = Object.fromEntries(model
          .filter(input => input.bindToProfile).map(input => [input.id, input.value]));
        const readable = workerQuery(engine, model, { ...boundValues, ...bakedValues,
          ...(pxW ? { width: st.width } : {}), ...(pxH ? { height: st.height } : {}),
          ...(st.unit ? { unit: st.unit } : {}), ...(st.dpi ? { dpi: st.dpi } : {}),
        }, deps.config.instance.baseUrl, deps.workerFiles);
        const packed = readable.length > 4096 ? await engine.packQuery(readable) : null;
        const query = packed && packed.length + 2 < readable.length ? `z=${packed}` : readable;
        // The worker navigates through ordinary HTTP servers/proxies. Bound the
        // navigation before handing it off, including an incompressible document.
        if (Buffer.byteLength(query) > 8 * 1024) {
          throw new RenderError('RENDER_INPUT_TOO_LARGE', 413, 'document exceeds the browser navigation budget after packing');
        }
        req.signal?.throwIfAborted();
        svgStr = await renderViaWorker(deps.worker, {
          ...(deps.workerReadToken ? { readToken: deps.workerReadToken } : {}),
          ...(deps.brandRevision ? { brandRevision: deps.brandRevision } : {}),
          ...(production || deps.managedRules ? { evidence: true, inputIds } : {}),
          toolId: req.toolId,
          query,
          overrides: {},
          format: 'svg',
          profile: req.profile,
        }, { signal: req.signal, ...(req.deadlineAt ? { deadlineAt: req.deadlineAt } : {}), onEvidence: value => { workerEvidence = value; productionInputs = value.inputs; } });
      } catch (e) {
        if (e instanceof WorkerError) throw renderErrorFromWorker(e);
        throw e;
      }
    } else {
      try {
        svgStr = await withRenderHost({ pack, profile: req.profile, hostedResolver,
          ...(observer ? { observeCatalogAsset: (asset, bytes) => observer.observe('catalog', asset, bytes) } : {}),
          ...(hostGate ? { assetGate: hostGate } : {}),
        }, async (dom, host) => {
          req.signal?.throwIfAborted();
          // Manifest `requires` (engine 1.183): the optional host.* APIs the hooks
          // call unguarded. The engine refuses the mount when one is absent; say so
          // as a 501 with the API named, like the hooked-tool refusal, instead of a
          // bare 500. The work host carries tokens (when the pack has them) and
          // color; text, compose, audio and the device APIs live in the Chromium
          // worker's shell, so the fix is the worker, not a config flag.
          // (Mirrors core's `missingRequires`; the root `@lolly-tools/core` entry
          // pulls DOM-typed modules this Node-only program cannot check, and the
          // engine applies the real predicate at createRuntime regardless.)
          const unmet = (tool.manifest.requires ?? []).filter((name) => (host as unknown as Record<string, unknown>)[name] == null);
          if (unmet.length) {
            throw new RenderError('TOOL_REQUIRES_UNMET', 501,
              `Tool "${req.toolId}" requires host.${unmet.join(', host.')} and the in-process render host does not provide ` +
              `${unmet.length === 1 ? 'it' : 'them'} (configure render.worker.url + LW_RENDER_WORKER_SECRET for the Chromium worker - see docs/configuration.md)`);
          }
          if (htmlLayout) {
            throw new RenderError('SVG_TEMPLATE_REQUIRED', 501,
              `Tool "${req.toolId}" lays out HTML; the in-process render path exports SVG templates only ` +
              `(configure render.worker.url + LW_RENDER_WORKER_SECRET for the Chromium worker - see docs/configuration.md)`);
          }
          // A curated pack's hooks run in a node:vm context (vm-hooks.ts), not the
          // server's realm - no process.env, no ambient fetch, no require.
          const runtime = await engine.createRuntime(tool, host, bakedValues,
            tool.hooksSource ? { hookExecutor: createVmHookExecutor(dom) } : undefined);
          if (inputIds.length) {
            const render = host.export.render.bind(host.export);
            host.export.render = async (...args) => {
              const inputs = productionApi.productionInputFacts(runtime.getModel(), { requirements: inputIds.map(id => ({ id, kind: 'input', location: id, expected: '' })) });
              const result = await render(...args); productionInputs = await inputs; return result;
            };
          }
          try {
            const canvas = dom.window.document.getElementById('canvas');
            if (!canvas) throw new RenderError('RENDER_FAILED', 500, 'render canvas missing');
            canvas.innerHTML = runtime.getHydrated();
            if (observer) runtimeEvidence = {
              initialValuesHash: evidenceHash(Object.fromEntries(runtime.getModel().map((input) => [input.id, input.value]))),
              hydratedHash: sha256Hex(runtime.getHydrated()), hookErrors: runtime.hookErrors.length, droppedAssets: runtime.droppedAssets.length,
            };
            const opts: Record<string, unknown> = { embedMeta: false, watermark };
            if (pxW) opts.width = pxW;
            if (pxH) opts.height = pxH;
            const blob = await runtime.export(canvas, 'svg', opts);
            const text = new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
            if (runtimeEvidence) { runtimeEvidence.hookErrors = runtime.hookErrors.length; runtimeEvidence.droppedAssets = runtime.droppedAssets.length; runtimeEvidence.hydratedHash = sha256Hex(runtime.getHydrated()); }
            // Honest failure: a lifecycle hook threw AND the output is blank ⇒ the bytes
            // aren't a real render. (A hookless tool has no hookErrors; a trivial {} hook
            // doesn't error.)
            if (runtime.hookErrors.length && (!text.trim() || !/<svg[\s>]/i.test(text))) {
              const detail = runtime.hookErrors.map((h) => `${h.hook}: ${h.message}`).join('; ');
              throw new RenderError('RENDER_FAILED', 400, `Render produced no output — ${detail}`);
            }
            return text;
          } finally { runtime.destroy(); }
        });
      } catch (e) {
        // A held file the engine reached for, past the check above (plans/82 M4).
        if (e instanceof AssetHeldError) throw assetHeld([...e.assets, ...(hostGate?.held ?? [])], supplied);
        throw e;
      }
      if (hostGate?.held.size) throw assetHeld([...hostGate.held], supplied);
    }

    sourceObserved = !inWorker || files.every(file => workerEvidence?.resources.some(r => {
      try { return new URL(r.url).pathname.endsWith(`/tools/${file.path}`) && r.sha256 === file.sha256; } catch { return false; }
    }));
    requireGovernedInputs(governed, sourceObserved ? productionInputs ?? {} : {});
    brandReport = await finishRuleReport(deps.managedRules, initialValues, sourceObserved ? productionInputs ?? {} : {});
    if (watermark) svgStr = applyPreviewWatermark(svgStr);
    if (brandReport?.disposition === 'draft') svgStr = markBrandDraft(svgStr);

    // Provenance: whatever catalog assets this render referenced (baked params or
    // the SVG itself) become ingredients, embedded in the bytes so attribution
    // survives the file leaving lolly. Resolver failures never fail a render.
    if (deps.resolveProvenance) {
      const refs = collectCatalogRefs(svgStr, bakedValues);
      if (refs.length) {
        try {
          const ingredients = await deps.resolveProvenance(refs);
          if (ingredients.length) provenance = provenanceDoc(ingredients);
        } catch { /* attribution is best-effort; the render itself is not */ }
      }
    }
    if (provenance) svgStr = embedSvgProvenance(svgStr, provenance);

    if (format === 'svg') {
      out = { bytes: new TextEncoder().encode(svgStr), mime: 'image/svg+xml' };
    } else {
      // Rasterise the finished (watermarked + provenance-islanded) SVG. The Chromium
      // worker is the single rasteriser when configured - one engine so what the shell
      // shows is what exports; in-process resvg is the fallback for a worker-less deploy
      // (the hosted demo today). Provenance + C2PA stay plane-side either way. Once a
      // worker is always present, resvg (and its native binary) is removed - see
      // plans/22.
      let raster: { bytes: Uint8Array; mime: string };
      if (deps.worker && !LEGACY_RESVG) {
        try {
          raster = await rasteriseViaWorker(deps.worker, { svg: svgStr, format, ...(pxW ? { width: pxW } : {}) }, { signal: req.signal, ...(req.deadlineAt ? { deadlineAt: req.deadlineAt } : {}) });
        } catch (e) {
          if (e instanceof WorkerError) throw renderErrorFromWorker(e);
          throw e;
        }
      } else {
        raster = { bytes: await svgToPng(svgStr, pxW), mime: 'image/png' };
      }
      let bytes = raster.bytes;
      // PNG carries provenance in an iTXt chunk; other raster/vector-print formats get
      // it from the plane-side C2PA sign below (the worker never signs).
      if (provenance && raster.mime === 'image/png') bytes = addPngProvenance(bytes, provenance);
      out = { bytes, mime: raster.mime };
    }
    if (provenance) out.provenance = provenance;
  }

  // Real C2PA signing (plans/17 §16): with an instance signer configured, sign
  // the finished bytes - including the provenance island above - so the export
  // carries a verifiable, tamper-evident Content Credential. Best-effort: a
  // signing failure must never fail an otherwise-good render (the unsigned bytes
  // still ship), matching how provenance degrades. Cache the signed bytes.
  if (signer) {
    try {
      // The Lolly record (plans/82 M3, section 6): the design system and its theme
      // choices, as the app writes them, and the partner. Nothing else.
      const system = await deps.designSystem?.().catch(() => null) ?? null;
      const tokenEngine = engine as unknown as Parameters<typeof recordedThemes>[0] & { designRecordEnvironment(meta: unknown): Record<string, string> };
      const environment = recordEnvironment({
        designSystem: system ? { id: system.id, label: system.label } : null,
        themes: system ? recordedThemes(tokenEngine, system.tokens, st.tokenSelection as Record<string, string> | null) : [],
        partner, designRecordEnvironment: (meta) => tokenEngine.designRecordEnvironment(meta),
      });
      // A variant render that came out clean under one approval of its template
      // carries that approval's record (plans/82 M7, decision 5).
      const approvalRecord = coversVariants && !watermark ? variantApprovalRecord(approval, template!) : null;
      const sign = (record: typeof approvalRecord) => engine.embedC2pa(out.bytes, format, {
        signer: { privateKey: signer.privateKey, certDer: signer.certDer, chain: signer.chain },
        title: req.toolId,
        ...(signer.claimGenerator ? { claimGenerator: signer.claimGenerator } : {}),
        ...(Object.keys(environment).length ? { environment } : {}),
        ...(record ? { approval: record } : {}),
        ...(req.intent ? { intent: req.intent } : {}),
      });
      try { out.bytes = await sign(approvalRecord); out.intentRecorded = !!req.intent; }
      catch (e) {
        if (!approvalRecord) throw e;
        // A record the engine refuses never costs the file its credential.
        process.stderr.write(`[render:c2pa] the approval record for ${req.toolId}.${format} was refused: ${(e as Error).message}\n`);
        out.bytes = await sign(null);
        out.intentRecorded = !!req.intent;
      }
    } catch (e) {
      // Log to stderr (container stream); ship the unsigned bytes rather than 500,
      // unless policy says this tool's files must be signed.
      process.stderr.write(`[render:c2pa] signing ${req.toolId}.${format} failed: ${(e as Error).message}\n`);
      if (credentialRule === 'org-identity') {
        throw new RenderError('CREDENTIAL_REQUIRED', 422, `Policy requires your organisation's Content Credential on "${req.toolId}", and this ${format} file could not carry one. Try another format`);
      }
    }
  }

  req.signal?.throwIfAborted();
  const target = verificationTarget({ format, widthPx: pxW, heightPx: pxH }, verification);
  const inspection = observer ? await inspectOutput(out.bytes, out.mime, target) : undefined;
  req.signal?.throwIfAborted();
  if (req.verification) {
    const problems = outputVerificationProblems(inspection, out.bytes, out.mime, target);
    if (problems.length) throw new OutputVerificationError(problems, inspection);
  }
  if (cacheable) cachePut(cacheKey, out, req.toolId);
  const observation = observer?.finish();
  const resourceDigests = new Map<string, Set<string>>();
  for (const item of [...(observation?.assets ?? []).map(a => ({ key: a.id, sha256: a.sha256 })), ...(workerEvidence?.resources ?? []).map(r => ({ key: r.url, sha256: r.sha256 }))]) {
    const hashes = resourceDigests.get(item.key) ?? new Set<string>(); hashes.add(item.sha256); resourceDigests.set(item.key, hashes);
  }
  if (production && inspection?.checks.find(c => c.id === 'mime')?.state !== 'pass') throw new ProductionError(['output-mime-mismatch']);
  const productionReport = production ? await inspectWorkProduction(out.bytes, production, {
    ...(sourceObserved ? { sourceSha256: sourceHash } : {}),
    ...(inWorker ? {} : { contextSha256: evidenceHash(context) }),
    ...(productionInputs ? { inputs: productionInputs } : {}),
    resources: Object.fromEntries([...resourceDigests].filter(([, hashes]) => hashes.size === 1).map(([key, hashes]) => [key, [...hashes][0]!])),
  }, req.signal) : undefined;
  const evidence = observation ? finishRenderEvidence({
    engine: { version: engine.ENGINE_VERSION, documentApiVersion: engine.DOCUMENT_API_VERSION, scope: 'control-plane' },
    tool: { id: req.toolId, version: tool.manifest.version, sourceHash, files, scope: inWorker ? 'control-plane-validation' : 'local-runtime' },
    context, resolved, ...(runtimeEvidence ? { runtime: runtimeEvidence } : {}), assets: observation.assets,
    ...(inspection ? { inspection } : {}),
    ...(productionReport ? { production: productionReport } : {}),
    ...(brandReport ? { brandRules: brandReport } : {}),
    ...(untilApproved ? { untilApproved } : {}),
    ...(req.intent ? { intent: { recorded: !!out.intentRecorded } } : {}),
    ...(workerEvidence ? { worker: workerEvidence } : {}),
    limitations: ['engine-dependency-graph-unavailable', 'dependencies-not-locked', 'unobserved-template-and-global-resources',
      ...(inWorker ? workerEvidence ? ['worker-runtime-profile-api-unattested', ...workerEvidence.limitations] : ['worker-tool-and-assets-unattested', 'worker-profile-and-inputs-unattested'] : []),
      ...(tool.manifest.hooks ? ['hooks-not-isolated'] : []),
      ...(format !== 'svg' ? ['rasterizer-fonts-unattested'] : []),
      ...observation.limitations].sort(),
  }, out.bytes) : undefined;
  return { ...out, cacheKey, ...(evidence ? { evidence } : {}), ...(untilApproved ? { watermarkNote: untilApproved.note } : {}), ...(partner ? { partner } : {}) };
}

/** Rasterise an SVG string to PNG via resvg, longest edge bounded by the cap. */
async function svgToPng(svg: string, targetWidthPx: number | null): Promise<Uint8Array> {
  const { Resvg } = await import('@resvg/resvg-js');
  const probe = new Resvg(svg, { font: { loadSystemFonts: false } });
  const iw = probe.width, ih = probe.height;
  if (!(iw > 0) || !(ih > 0)) throw new RenderError('RENDER_FAILED', 400, 'SVG has no rasterisable size');
  const capScale = Math.min(MAX_RASTER_EDGE_PX / iw, MAX_RASTER_EDGE_PX / ih);
  const wantScale = targetWidthPx && targetWidthPx > 0 ? targetWidthPx / iw : 1;
  const scale = Math.min(wantScale, capScale, MAX_SCALE);
  if (iw * scale < 1 || ih * scale < 1) {
    throw new RenderError('RENDER_FAILED', 400, 'SVG aspect ratio is too extreme to rasterise within the size cap — request svg instead');
  }
  const fitTo = targetWidthPx && targetWidthPx > 0 && scale === wantScale
    ? { mode: 'width' as const, value: Math.round(targetWidthPx) }
    : { mode: 'zoom' as const, value: scale };
  const r = new Resvg(svg, { fitTo, font: { loadSystemFonts: true } });
  return r.render().asPng();
}

/** Convert a parsed dimension to CSS pixels (px/absent pass through; physical → px at dpi). */
function toPx(
  engine: Pick<EngineApi, 'parseDimension' | 'toPixels'>,
  value: number | null,
  unit: string | null,
  dpi: number | null,
): number | null {
  if (!value || value <= 0) return null;
  if (!unit || unit === 'px') return Math.round(value);
  const dim = engine.parseDimension(`${value}${unit}`);
  return dim ? Math.round(engine.toPixels(dim, dpi ?? 300)) : Math.round(value);
}

// ── catalog version (read once per pack, mtime-checked) ───────────────────────

/** The pack's own catalog version, plus the instance-owned assets' fingerprint
 *  when a caller wired one. Joined rather than hashed together so an operator
 *  reading a cache key's inputs can still see which half moved. */
async function catalogVersionOf(deps: RenderDeps, pack: string): Promise<string> {
  const packVersion = await readCatalogVersion(pack);
  if (!deps.instanceCatalogVersion) return packVersion;
  return `${packVersion}/${await deps.instanceCatalogVersion()}`;
}

const catalogVersionCache = new Map<string, { mtimeMs: number; version: string }>();

async function readCatalogVersion(pack: string): Promise<string> {
  const file = join(pack, 'catalog', 'tools', 'index.json');
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(file)).mtimeMs;
  } catch {
    return '0'; // no catalog index in this pack
  }
  const hit = catalogVersionCache.get(pack);
  if (hit && hit.mtimeMs === mtimeMs) return hit.version;
  let version = '0';
  try {
    const doc = JSON.parse(await readFile(file, 'utf8')) as { version?: unknown };
    if (doc.version != null) version = String(doc.version);
  } catch {
    /* unreadable/malformed index — treat as version 0 */
  }
  catalogVersionCache.set(pack, { mtimeMs, version });
  return version;
}

// ── in-process LRU (insertion-order eviction; capped by count AND bytes) ──────
const MAX_ENTRIES = 200;
const MAX_BYTES = 100 * 1024 * 1024;
interface CacheEntry { bytes: Uint8Array; mime: string; provenance?: ProvenanceDoc; intentRecorded?: boolean }
const cache = new Map<string, CacheEntry>();
const keyTool = new Map<string, string>(); // cacheKey -> toolId, for by-tool busting
let cacheBytes = 0;

function cacheGet(key: string): CacheEntry | undefined {
  return cache.get(key);
}

function cachePut(key: string, entry: CacheEntry, toolId: string): void {
  const existing = cache.get(key);
  if (existing) cacheBytes -= existing.bytes.byteLength;
  cache.set(key, entry);
  keyTool.set(key, toolId);
  cacheBytes += entry.bytes.byteLength;
  while ((cache.size > MAX_ENTRIES || cacheBytes > MAX_BYTES) && cache.size > 0) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const evicted = cache.get(oldest);
    cache.delete(oldest);
    keyTool.delete(oldest);
    if (evicted) cacheBytes -= evicted.bytes.byteLength;
  }
}

/**
 * Evict every cached render of `toolId`, returning the count dropped. The
 * reachable invalidation entry point plans/08 §6b asks a bulk session edit to
 * call: because the render cache key already folds in the tool's inputs, a
 * changed input structurally misses its old entry - but a bulk edit that sets a
 * value BACK to a previously-rendered one would otherwise hit stale bytes, so
 * this by-tool bust closes the gap. It over-busts (drops the tool's other cached
 * renders too), which is safe - renders are deterministic and simply recompute - 
 * and cheap for a rare admin op.
 */
export function invalidateRenderByTool(toolId: string): number {
  let dropped = 0;
  for (const [key, t] of [...keyTool]) {
    if (t !== toolId) continue;
    const entry = cache.get(key);
    cache.delete(key);
    keyTool.delete(key);
    if (entry) { cacheBytes -= entry.bytes.byteLength; dropped++; }
  }
  return dropped;
}
