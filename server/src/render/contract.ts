/**
 * Narrow local type shims + lazy loaders for the render plane's sibling deps.
 *
 * Why shims rather than importing the real types from `@lolly/engine` /
 * `@lolly-tools/core`: those packages resolve to `.ts` SOURCE (a `file:` link to
 * the sibling OSS monorepo), and that source references DOM + WebCrypto globals
 * this project's tsconfig deliberately does NOT include (`lib: ["ES2023"]`,
 * `types: ["node"]`). Pulling it into the program would spray ~60 phantom errors
 * from code we don't own and can't edit. Per the build's house rule we prefer
 * narrow local shims over loosening tsconfig.
 *
 * Runtime correctness of these shapes is verified by tests/render.test.ts, which
 * renders through the REAL engine - so a shim that drifts from the contract is
 * caught as a test failure, not a silent type lie.
 *
 * The specifiers are `string`-typed on purpose: a non-literal specifier stops tsc
 * from resolving (and type-checking) the sibling `.ts` source, while the runtime
 * import resolves normally. jsdom + the engine are heavy, so both load lazily.
 *
 * The engine + core are VENDORED under `vendor/` (a pinned, checksum-verified
 * snapshot from the OSS repo's `scripts/pack-engine.ts`) and consumed via
 * `file:vendor/…` dir deps - npm symlinks them, so the realpath sits outside
 * node_modules and Node's TS type-stripping runs. This makes the control plane
 * self-contained (no sibling repo → CI/Vercel/air-gap all work) and enforces
 * the MPL "consumed unmodified" line: `scripts/verify-engine-pin.ts` (pretest +
 * CI) fails on any drift. See engine-pin.json.
 */

import type { IntentErrorV1, IntentResolutionV1, IntentToolFactsV1, ToolIntentV1 } from '@lolly-tools/core/intent-v1';

// ── HostV1 subset the render plane implements (see @lolly-tools/core host-v1) ──

export interface Profile {
  firstname?: string;
  lastname?: string;
  email?: string;
  title?: string;
  useDetails?: boolean;
  [k: string]: unknown;
}

export interface AssetRef {
  source: 'library' | 'user' | 'remote';
  id: string;
  type: 'vector' | 'raster' | 'video' | 'audio' | 'lottie' | 'palette' | 'tokens' | 'font';
  format: string;
  url: string;
  width?: number;
  height?: number;
  version?: string;
  checksum?: string;
  meta?: Record<string, unknown>;
}

export interface AssetQuery {
  type?: AssetRef['type'];
  namespace?: string;
  tags?: string[];
  includeDeprecated?: boolean;
}

export interface AssetsAPI {
  bytes?(target: AssetRef | string): Promise<Uint8Array>;
  resolveProvider?(ref: { raw: string; provider: string; scope: string; path: string; query: Readonly<Record<string, string>> }): Promise<AssetRef | null>;
  get(id: string, opts?: { format?: string; version?: string }): Promise<AssetRef>;
  query(filter?: AssetQuery): Promise<AssetRef[]>;
  pick(opts?: unknown): Promise<AssetRef | null>;
  isAvailable(id: string): Promise<boolean>;
}

export interface StateEntry {
  slot: string;
  toolId?: string;
  toolVersion?: string;
  updatedAt?: string;
  label?: string;
}

export interface ExportOpts {
  width?: number | string;
  height?: number | string;
  watermark?: boolean;
  embedMeta?: boolean;
  [k: string]: unknown;
}

/** The host object this shell builds - the members of HostV1 it actually fulfils. */
export interface WorkHost {
  version: '1';
  shell: string;
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, ctx?: object): void;
  profile: { get(): Promise<Profile>; subscribe(fn: (p: Profile) => void): () => void };
  assets: AssetsAPI;
  /** Design tokens (HostV1 `tokens`, v1.91): the pack's DTCG document through the
   *  engine's own resolver, so a token-aware tool renders its brand colours here
   *  exactly as the shell does. Absent when the pack ships no tokens asset. */
  tokens?: {
    get(opts?: { theme?: string }): Promise<TokenSetLike>;
    colors(opts?: { theme?: string }): Promise<unknown[]>;
    resolve(ref: string, opts?: { theme?: string }): Promise<unknown>;
    themes(): Promise<{ name: string; group: string | null }[]>;
  };
  /** Perceptual colour maths (HostV1 `color`, v1.40): the engine's pure implementation, attached verbatim. */
  color?: Record<string, unknown>;
  state: {
    save(slot: string, data: object): Promise<void>;
    load(slot: string): Promise<object | null>;
    list(): Promise<StateEntry[]>;
    delete(slot: string): Promise<void>;
  };
  clipboard: {
    writeText(text: string): Promise<void>;
    writeImage(blob: Blob): Promise<{ method: 'clipboard' | 'download' }>;
  };
  export: {
    /** HostV1 `export.imprint` (v1.104): a shell without a rasteriser returns the bytes unchanged. */
    imprint(bytes: Uint8Array, format: string, opts?: { durable?: boolean }): Promise<Uint8Array>;
    render(node: unknown, format: string, opts?: ExportOpts): Promise<Blob>;
    download(blob: Blob, filename: string): Promise<void>;
    file(blob: Blob, opts?: { filename?: string }): Promise<void>;
  };
}

// ── jsdom shim (no @types/jsdom; we need only these members) ──────────────────

export interface RenderElement {
  innerHTML: string;
  tagName: string;
  querySelector(sel: string): RenderElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  [k: string]: unknown;
}

export interface RenderDocument {
  getElementById(id: string): RenderElement | null;
  [k: string]: unknown;
}

export interface RenderWindow {
  document: RenderDocument;
  XMLSerializer: new () => { serializeToString(node: unknown): string };
  Element: unknown;
  close?(): void;
  [k: string]: unknown;
}

export interface RenderDom {
  window: RenderWindow;
}

// ── engine shim (the surface the pipeline calls) ──────────────────────────────

export interface LoadedTool {
  manifest: {
    id: string;
    version: string;
    render: { formats: string[]; width?: number; height?: number; video?: { wait?: number; duration?: number; [k: string]: unknown } };
    export?: { formats?: string[]; [k: string]: unknown };
    /** Optional host.* APIs the hooks call unguarded (engine 1.183+); the fast path preflights them. */
    requires?: string[];
    [k: string]: unknown;
  };
  hooksSource: string | null;
  [k: string]: unknown;
}

export interface Runtime {
  getModel(): { id: string; value: unknown }[];
  destroy(): void;
  droppedAssets: unknown[];
  getHydrated(): string;
  export(node: unknown, format: string, opts?: Record<string, unknown>): Promise<Blob>;
  hookErrors: Array<{ hook: string; message: string }>;
  [k: string]: unknown;
}

export interface UrlState {
  values: Record<string, unknown>;
  format: string | null;
  width: number | null;
  height: number | null;
  unit: string | null;
  dpi: number | null;
  [k: string]: unknown;
}

/** The engine's TokenSet, as much of it as the render host reads. */
export interface TokenSetLike {
  readonly size: number;
  resolve(ref: string): unknown;
  colors(): unknown[];
  themes(): { name: string; group: string | null }[];
}

export interface EngineApi {
  buildInputModel(manifest: unknown, options: { profile: Record<string, unknown>; initial: Record<string, unknown> }): { id: string; type: string; value: unknown; bindToProfile?: string }[];
  serializeUrlState(model: { id: string; type: string; value: unknown }[], opts: { keepUserIds: boolean; inlineBakedAssets: boolean }): string;
  createTokenSet(doc: unknown, opts?: { theme?: string }): TokenSetLike;
  makeColorApi(): Record<string, unknown>;
  ENGINE_VERSION: string;
  /** URL-mode params that are never tool inputs. */
  RESERVED: ReadonlySet<string>;
  /** Throws when values break a rules tool's own policy (manifest `designTool`). */
  assertDesignValues(policy: unknown, values: Record<string, unknown>, required?: boolean): void;
  parseVisualIntent(value: unknown): { ok: true } | { ok: false; errors: readonly IntentErrorV1[] };
  resolveIntent(request: unknown, tools: readonly IntentToolFactsV1[]): Promise<IntentResolutionV1>;
  intentRecordFor(resolution: IntentResolutionV1, request: { surface?: string; toolId?: string; recordPrompt?: boolean }): Promise<{ ok: true; record: IntentRecord } | { ok: false; code: string; message: string }>;
  parseToolIntents(text: string): { ok: true; intents: ToolIntentV1[] } | { ok: false; errors: readonly { path: string; message: string }[] };
  /** The problems with a tool's purposes against its inputs: `intents.json`'s check. */
  checkToolIntents(tool: IntentToolFactsV1): { path: string; message: string }[];
  IntentInvalidError: new (errors: readonly IntentErrorV1[]) => Error & { errors: readonly IntentErrorV1[] };
  loadTool(toolId: string, fetchFile: (p: string) => Promise<string>, opts?: { lang?: string }): Promise<LoadedTool>;
  createRuntime(tool: LoadedTool, host: unknown, initialState?: Record<string, unknown>, opts?: { hookExecutor?: (tool: LoadedTool, host: unknown) => Promise<unknown> }): Promise<Runtime>;
  parseUrlState(query: string, manifest: unknown): UrlState;
  packQuery(query: string): Promise<string | null>;
  expandQuery(query: string): Promise<string>;
  parseDimension(input: string | number | null | undefined, defaultUnit?: string): unknown;
  toPixels(dim: unknown, dpi: number): number;
  DOCUMENT_API_VERSION: string;
  compileDocument(tool: LoadedTool, inputs: Record<string, unknown>, opts: { host: unknown; designVersion?: string }): Promise<{ document: unknown; warnings: string[] }>;
  validateDocument(target: unknown): { ok: boolean; errors: unknown[]; warnings: unknown[] };
  documentSchema(tool: LoadedTool): Record<string, unknown>;
  inspectDocument(document: unknown): unknown;
  diffDocuments(a: unknown, b: unknown): unknown;
  measureDocument(document: unknown, opts?: Record<string, unknown>): unknown;
  optimizeDocument(value: unknown, opts?: Record<string, unknown>): Promise<{ value: unknown; savedBytes: number; stages: string[] }>;
  packageDocument(value: unknown, opts?: Record<string, unknown>): Promise<{ bytes: Uint8Array; manifest: Record<string, unknown> }>;
  /** Embed a signed C2PA Content Credential into `bytes` (svg/png/…). The signer
   *  ({privateKey, certDer, chain}) is the instance identity; without one the
   *  engine would self-sign ephemerally, but the control plane always passes its
   *  configured signer. plans/17 §16. */
  embedC2pa(bytes: Uint8Array, format: string, opts: C2paEmbedOptions): Promise<Uint8Array>;
  verifyC2pa(bytes: Uint8Array, formatOrOpts?: string | Record<string, unknown>): Promise<{
    found: boolean;
    state: 'valid' | 'invalid' | 'none';
    madeWithLolly: boolean;
    format: string | null;
    [k: string]: unknown;
  }>;
  videoProvenanceTags(meta?: Record<string, unknown> | null, date?: Date): VideoProvenanceTags;
  embedMp4Meta(bytes: Uint8Array, tags: VideoProvenanceTags): Uint8Array;
  embedWebmMeta(bytes: Uint8Array, tags: VideoProvenanceTags): Uint8Array;
}

export interface VideoProvenanceTags {
  title: string;
  artist: string;
  date: string;
  comment: string;
  encoder: string;
  encodedBy: string;
  publisher: string;
  description?: string;
  copyright?: string;
}

/** The subset of the engine's EmbedOptions the render plane sets. */
export interface C2paEmbedOptions {
  signer: { privateKey: unknown; certDer: Uint8Array; chain: Uint8Array[] };
  title?: string;
  claimGenerator?: string;
  author?: unknown;
  ingredients?: unknown;
  actions?: unknown;
  /** The Lolly record's flat scalar keys (the `tools.lolly.export` assertion):
   *  the design system, its theme choices and the partner (plans/82 M3). */
  environment?: Record<string, string>;
  /** The approval of a template's variants that a clean variant render carries
   *  (the `tools.lolly.approval` assertion, plans/82 M7, decision 5). */
  approval?: import('./record.ts').TemplateApprovalRecord;
  /** What the piece was asked to do (the engine's intent assertion): closed words, and
   *  fingerprints of the free text. */
  intent?: IntentRecord;
}

/** The engine's `C2paIntentRecord`, as it answers it. Work never builds or edits one. */
export type IntentRecord = Record<string, string | number>;

// string-typed (non-literal) so tsc doesn't resolve the sibling .ts source.
const ENGINE_SPECIFIER: string = '@lolly/engine';
const JSDOM_SPECIFIER: string = 'jsdom';

export async function loadEngine(): Promise<EngineApi> {
  return (await import(ENGINE_SPECIFIER)) as unknown as EngineApi;
}

export async function loadJsdom(): Promise<{ JSDOM: new (html: string) => RenderDom }> {
  return (await import(JSDOM_SPECIFIER)) as unknown as { JSDOM: new (html: string) => RenderDom };
}
