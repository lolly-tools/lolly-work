// SPDX-License-Identifier: MPL-2.0
/**
 * Per-caller catalog signing.
 *
 * A Lolly shell built with a pinned catalog key fetches `/catalog/tools/index.json`
 * and `/catalog/tools/index.sig.json` separately, checks that the envelope's
 * `indexHash` is the sha256 of the exact index bytes it received, and then checks
 * every tool file it loads against the envelope's `files` map. It fails closed on
 * any mismatch. This server filters and re-serialises the index per caller
 * (tool visibility follows groups), so a signature made at build time can never
 * match what a given caller receives. This module signs at request time instead.
 *
 * The rule that keeps the two responses consistent: both routes call
 * `servedToolIndexBytes()` for the same caller, and the envelope hashes the bytes
 * that function returned. There is no second serialisation to drift.
 *
 * The `files` digests follow the OSS signer (lolly `scripts/sign-catalog.ts`, its
 * plain `--tools <dir>` layout): every safe file in each logical tool tree,
 * including binary assets and supporting libraries. The existing i18n and
 * template filename rules still apply. Digests cover raw bytes and are computed
 * once per immutable pack root; a new release must mount a new pack root.
 *
 * Each envelope carries only the digests of tools the caller may fetch (the same
 * predicate the `/tools/*` route applies), so a hidden tool's id never reaches a
 * caller through the signature either.
 *
 * The engine is reached through a non-literal dynamic import, as in
 * `render/contract.ts`, so the type checker never walks the vendored engine
 * source. The key material is never logged or echoed in an error message.
 */
import { createHash, createPrivateKey, webcrypto } from 'node:crypto';
import { lstat, readdir, readFile, stat, realpath } from 'node:fs/promises';
import { verifyToolCoding, type ToolIdentity } from './tool-codings.ts';
import { join, resolve } from 'node:path';
import { canonicalJson } from '../lib/crypto.ts';
import { regularSourceFile, safeDirectory, safeFile } from '../api/file-delivery.ts';
import { toolVisibleWithGrants, type ToolOverlay } from '../policy/overlay.ts';
import { grantDecision, type Grant } from '../rbac/evaluate.ts';

/** Where the envelope is served, relative to the catalog root. */
export const CATALOG_SIG_REL = 'tools/index.sig.json';
/** The index the envelope binds, relative to the catalog root. */
export const CATALOG_INDEX_REL = 'tools/index.json';

/** Mirrors of the engine's per-tool sidecar patterns. The vendored engine keeps
 *  them out of its public barrel, so they are restated here; a test compares
 *  these literals with the vendored source so the two cannot drift silently. */
export const SIGNED_I18N_SIDECAR = /^i18n\/[a-z0-9-]+\.json$/;
export const SIGNED_TEMPLATE_FILE = /^templates\/[A-Za-z0-9._-]+\.json$/;

/** Who is asking: the overlays in force, the caller's groups, and the one tool a
 *  guest link opens (a guest may fetch that tool's files whatever its visibility). */
export interface CatalogCaller {
  overlays: Map<string, ToolOverlay>;
  groups: string[];
  /** Tools this caller uses only through published templates (plans/82 M2 W5,
   *  programmes/templates-only.ts): served, but unlisted and marked. */
  templatesOnly?: ReadonlySet<string>;
  guestToolId?: string;
  /** Opt-in bounded asset inventory; never an access grant. */
  pagedAssets?: boolean;
  /** The member asking, for `user:` grants. Absent for an anonymous caller. */
  userId?: string;
  /** The caller's role: an admin or owner is never scoped to a partner programme. */
  role?: string;
  /** The grant table. Its `tool.use` rows hide or show tools exactly as they do
   *  in org-config and Preview (`toolVisibleWithGrants`). */
  grants?: readonly Grant[];
  /** Rules tools this caller's own asset feed carries (plans/82 M2), built by
   *  this workspace from published Share with rules files. Served beside the
   *  pack's tools, through the same index, signature and file routes. */
  instanceTools?: ReadonlyMap<string, InstanceTool>;
}

/** A tool this workspace built from a published rules tool (catalog/rules-tools.ts). */
export interface InstanceTool {
  id: string;
  /** The published asset it is built from. */
  assetId: string;
  /** Its tool index entry. */
  entry: Record<string, unknown>;
  /** Tool-relative path to bytes. */
  files: ReadonlyMap<string, Buffer>;
  /** `<id>/<path>` to sha256 hex, the same keys the pack's file digests use. */
  digests: Readonly<Record<string, string>>;
}

/** Visibility for members, counting `tool.use` grants, and exact tool scope for
 *  guest links. */
export function callerCanSeeTool(caller: CatalogCaller, toolId: string): boolean {
  const id = toolId.toLowerCase();
  if (caller.guestToolId) return id === caller.guestToolId.toLowerCase();
  // A rules tool is published to the people whose feed carries it, so that is
  // its allow. A `tool.use` deny still hides it, as it hides any tool.
  if (caller.instanceTools?.has(id)) {
    return grantDecision({ userId: caller.userId, groups: caller.groups }, 'tool.use', [`tool:${id}`, '*'], [...(caller.grants ?? [])]) !== 'deny';
  }
  return toolVisibleWithGrants(caller.overlays.get(id), id, { userId: caller.userId, groups: caller.groups, role: caller.role }, caller.grants ?? []);
}

export interface ServedToolIndex {
  /** The exact bytes the caller receives for tools/index.json. */
  bytes: Buffer;
  /** The index was parsed and serialized after visibility filtering. */
  json: boolean;
  /** The `/tools/*` visibility predicate for this caller. */
  visible: (toolId: string) => boolean;
  /** File digests of the rules tools in this index, keyed like the pack's. */
  instanceFiles?: Readonly<Record<string, string>>;
}

/**
 * The ONE producer of a caller's tool index bytes. The index route serves these
 * bytes and the signature route hashes them, so the two always agree for the
 * same caller. Missing or malformed indexes cannot produce a scoped catalog.
 */
/**
 * A templates-only tool's index entry (plans/82 M2 W5): unlisted, so it leaves the
 * gallery and search, and marked, so the app's Start chooser offers only the
 * templates published to this caller. Any other entry is returned as it is.
 */
export function markTemplatesOnly<T extends { id: string }>(tool: T, caller: Pick<CatalogCaller, 'templatesOnly'>): T {
  return caller.templatesOnly?.has(tool.id) ? { ...tool, listed: false, templatesOnly: true } : tool;
}

export async function servedToolIndexBytes(packDir: string, caller: CatalogCaller): Promise<ServedToolIndex | null> {
  let raw: Buffer;
  try {
    raw = await readFile(join(packDir, 'catalog', 'tools', 'index.json'));
  } catch {
    return null;
  }
  const visible = (toolId: string): boolean => callerCanSeeTool(caller, toolId);
  try {
    const index = JSON.parse(raw.toString('utf8')) as { tools?: Array<{ id: string }> };
    if (!index || !Array.isArray(index.tools)) return null;
    index.tools = index.tools.filter(tool => tool && typeof tool.id === 'string' && visible(tool.id)).map(tool => markTemplatesOnly(tool, caller));
    // Rules tools follow the pack's own, in id order; a pack tool keeps its id.
    const packIds = new Set(index.tools.map(tool => tool.id));
    const extra = [...(caller.instanceTools?.values() ?? [])].filter(tool => !packIds.has(tool.id) && visible(tool.id))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (!extra.length) return { bytes: Buffer.from(JSON.stringify(index), 'utf8'), json: true, visible };
    (index.tools as unknown[]).push(...extra.map(tool => tool.entry));
    const instanceFiles: Record<string, string> = {};
    for (const tool of extra) Object.assign(instanceFiles, tool.digests);
    return { bytes: Buffer.from(JSON.stringify(index), 'utf8'), json: true, visible, instanceFiles };
  } catch {
    return null;
  }
}

// -- engine surface (narrow shim; see the header for why it is not imported) ----

interface UnsignedEnvelope {
  alg: string;
  keyId: string;
  signedAt: string;
  indexHash: string;
  files: Record<string, string>;
  seq?: number;
  catalogScope?: string;
  assetIndexHash?: string;
  slimHash?: string;
  toolDirs?: Record<string, string>;
  resources?: Record<string, string>;
}
interface EngineIntegrity {
  CATALOG_SIG_ALG: string;
  CATALOG_SIGNED_TOOL_FILES: readonly string[];
  jwkThumbprint(jwk: webcrypto.JsonWebKey): Promise<string>;
  signCatalogEnvelope(unsigned: UnsignedEnvelope, key: webcrypto.CryptoKey): Promise<UnsignedEnvelope & { signature: string }>;
}
const ENGINE_SPECIFIER: string = '@lolly/engine';
let enginePromise: Promise<EngineIntegrity> | null = null;
function engine(): Promise<EngineIntegrity> {
  enginePromise ??= (import(ENGINE_SPECIFIER) as Promise<EngineIntegrity>).catch((err: unknown) => {
    enginePromise = null;
    throw err;
  });
  return enginePromise;
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** '<toolId>/<file>' → sha256 hex for every signed file in a plain tools/ tree. */
export async function computeToolFileDigests(toolsDir: string, signedFiles: readonly string[]): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  let names: string[];
  try {
    names = await readdir(toolsDir);
  } catch {
    return files;
  }
  const ids: string[] = [];
  for (const name of names) {
    if ((await isDir(join(toolsDir, name))) && (await isFile(join(toolsDir, name, 'tool.json')))) ids.push(name);
  }
  ids.sort();
  for (const id of ids) {
    for (const filename of signedFiles) {
      const path = join(toolsDir, id, filename);
      if (await isFile(path)) files[`${id}/${filename}`] = sha256(await readFile(path));
    }
    for (const [sub, pattern] of [['i18n', SIGNED_I18N_SIDECAR], ['templates', SIGNED_TEMPLATE_FILE]] as const) {
      const dir = join(toolsDir, id, sub);
      if (!(await isDir(dir))) continue;
      for (const name of (await readdir(dir)).sort()) {
        if (!pattern.test(`${sub}/${name}`)) continue;
        const path = join(dir, name);
        if (await isFile(path)) files[`${id}/${sub}/${name}`] = sha256(await readFile(path));
      }
    }
  }
  return files;
}

const digestMemo = new Map<string, Promise<Record<string, string>>>();
/** Memoised per pack root: the pack's tool file digests, computed once. */
export function packToolFileDigests(packDir: string): Promise<Record<string, string>> {
  let hit = digestMemo.get(packDir);
  if (!hit) {
    hit = engine()
      .then((e) => computeToolFileDigests(join(packDir, 'tools'), e.CATALOG_SIGNED_TOOL_FILES))
      .catch((err: unknown) => {
        digestMemo.delete(packDir);
        throw err;
      });
    digestMemo.set(packDir, hit);
  }
  return hit;
}

/** Complete safe tool trees, including binary assets and supporting libraries. */
export async function completeToolFileDigests(packDir: string): Promise<Record<string, string>> {
  const root = join(packDir, 'tools'), files: Record<string, string> = {};
  const identities = new Map<string, ToolIdentity>(), codings: string[] = [];
  let count = 0;
  const visit = async (rel: string, depth = 0): Promise<void> => {
    if (depth > 32) throw new Error('tool directory is too deep');
    if (!await safeDirectory(root, rel)) return;
    for (const entry of (await readdir(join(root, rel), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (/[\\%?#\p{White_Space}\p{Cc}]/u.test(entry.name)) throw new Error('tool directory contains an unsafe file name');
      if (++count > 100000) throw new Error('tool directory is too large');
      const path = `${rel}/${entry.name}`;
      const relative = path.slice(path.indexOf('/') + 1);
      if (/\.(gz|br)$/.test(path) && !await regularSourceFile(root, path)) throw new Error('Tool transport sibling is not a regular source file');
      const metadata = entry.isSymbolicLink() ? await stat(join(root, path)).catch(() => null) : entry;
      if (metadata?.isDirectory()) await visit(path, depth + 1);
      else if (metadata?.isFile() && await safeFile(root, path)) {
        if (/\.(gz|br)$/.test(path)) { codings.push(path); continue; }
        const bytes = await readFile(join(root, path)), digest = sha256(bytes);
        identities.set(path, { sha256: digest, size: bytes.length });
        if (relative.startsWith('i18n/') && !SIGNED_I18N_SIDECAR.test(relative)) continue;
        if (relative.startsWith('templates/') && !SIGNED_TEMPLATE_FILE.test(relative)) continue;
        files[path] = digest;
      }
    }
  };
  for (const id of (await readdir(root).catch(() => [])).sort()) {
    if (/^[a-z0-9-]+$/i.test(id) && await safeFile(root, `${id}/tool.json`)) await visit(id);
  }
  for (const path of codings) {
    const plain = path.slice(0, -3), identity = identities.get(plain);
    if (!identity) {
      // A tool may author a compressed file with no plain form (Street Map's road
      // clips). With nothing at all at the plain path, the file is signed under its
      // own name, so the catalog signature still has to name it. A coding of a
      // coding, or a plain path that exists and was not accepted, is refused.
      if (/\.(gz|br)$/.test(plain) || await lstat(join(root, plain)).then(() => true, () => false)) {
        throw new Error('Tool transport sibling has no identity');
      }
      files[path] = sha256(await readFile(join(root, path)));
      continue;
    }
    await verifyToolCoding(root, path, identity);
  }
  return files;
}

export type ToolDigestCache = ((pack: string) => Promise<Record<string, string>>) & { clear?: () => void };

/** Service-owned proofs cover identity bytes and every transport sibling together. */
export function createToolDigestCache(maxRoots = 32): ToolDigestCache {
  const memo = new Map<string, { promise: Promise<Record<string, string>>; settled: boolean }>();
  const lookup: ToolDigestCache = async pack => {
    // Keyed by the tools tree: a view of edited tokens links back to the mounted tools,
    // so a colour edit never hashes every tool file again.
    const key = await realpath(join(pack, 'tools')).catch(() => realpath(pack)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      // An absent evaluation pack preserves its existing empty-catalog behavior.
      return resolve(pack);
    });
    let entry = memo.get(key);
    if (entry) { memo.delete(key); memo.set(key, entry); return entry.promise; }
    if (memo.size >= maxRoots) {
      const oldest = [...memo].find(([, value]) => value.settled);
      if (!oldest) throw new Error('Too many tool publications are being verified');
      memo.delete(oldest[0]);
    }
    entry = { promise: Promise.resolve({}), settled: false };
    const current = entry;
    entry.promise = completeToolFileDigests(pack).then(files => {
      current.settled = true;
      return Object.freeze(files);
    }, error => {
      if (memo.get(key) === current) memo.delete(key);
      throw error;
    });
    memo.set(key, entry);
    return entry.promise;
  };
  lookup.clear = () => { memo.clear(); };
  return lookup;
}

/** Same canonical relative-filename map as the OSS directory hash helper. */
export function toolDirectoryDigests(files: Record<string, string>): Record<string, string> {
  const byTool = new Map<string, Record<string, string>>();
  for (const [path, digest] of Object.entries(files)) {
    const slash = path.indexOf('/'), id = path.slice(0, slash);
    if (slash < 1) continue;
    const entries = byTool.get(id) ?? Object.create(null) as Record<string, string>; entries[path.slice(slash + 1)] = digest; byTool.set(id, entries);
  }
  return Object.fromEntries([...byTool].map(([id, entries]) => [id, sha256(Buffer.from(canonicalJson(entries)))]));
}

export interface CatalogBinding {
  seq: number;
  catalogScope: string;
  assetIndexHash?: string;
  slimHash?: string;
  resources?: Record<string, string>;
}

const EC_P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const KEY_SHAPE = 'LW_CATALOG_SIGNING_KEY must be an ECDSA P-256 private key, as a PKCS#8 PEM (BEGIN PRIVATE KEY) or a private JWK JSON object';

/** Parse the signing key the way lolly's sign-catalog.ts accepts it: a private
 *  JWK JSON object or a PKCS#8 PEM. Errors never quote the material. */
export async function importCatalogSigningKey(material: string): Promise<{ privateKey: webcrypto.CryptoKey; publicJwk: webcrypto.JsonWebKey }> {
  const trimmed = material.trim();
  let jwk: webcrypto.JsonWebKey;
  try {
    if (trimmed.startsWith('{')) {
      jwk = JSON.parse(trimmed) as webcrypto.JsonWebKey;
    } else if (/^-----BEGIN PRIVATE KEY-----/.test(trimmed)) {
      jwk = createPrivateKey({ key: trimmed, format: 'pem' }).export({ format: 'jwk' }) as webcrypto.JsonWebKey;
    } else {
      throw new Error('unrecognised');
    }
  } catch {
    throw new Error(KEY_SHAPE);
  }
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d || !jwk.x || !jwk.y) throw new Error(KEY_SHAPE);
  let privateKey: webcrypto.CryptoKey;
  try {
    privateKey = await webcrypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }, EC_P256, false, ['sign']);
  } catch {
    throw new Error(KEY_SHAPE);
  }
  return { privateKey, publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } };
}

/** Where this instance serves the public half of its catalogue signing key. */
export const CATALOG_PUBLIC_KEY_ROUTE = '/api/v1/catalog/public-key';

/**
 * The document at {@link CATALOG_PUBLIC_KEY_ROUTE}. The Lolly web app this instance
 * serves at `/` reads it from its own origin and accepts the key only for envelopes
 * whose `keyId` matches (lolly `shells/web/src/catalog/instance-key.ts`). Static hosts
 * and the desktop and mobile apps never read it and keep their build-time key.
 */
export interface CatalogPublicKeyDocument {
  version: 1;
  /** The envelope algorithm the key verifies, `ECDSA-P256-SHA256`. */
  alg: string;
  /** RFC 7638 thumbprint of `publicKey`: the `keyId` every envelope from this instance carries. */
  keyId: string;
  publicKey: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
}

/**
 * Build the served document from the four public members a verifier needs. Each
 * field is copied by name, so `d`, or any other member the configured JWK carried,
 * cannot reach the response whatever shape the key material had.
 */
export function catalogPublicKeyDocument(jwk: webcrypto.JsonWebKey, keyId: string, alg: string): CatalogPublicKeyDocument {
  // A P-256 coordinate and a SHA-256 thumbprint are both 32 bytes, 43 base64url characters.
  const coordinate = /^[A-Za-z0-9_-]{43}$/;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !coordinate.test(jwk.x ?? '') || !coordinate.test(jwk.y ?? '') || !coordinate.test(keyId)) {
    throw new Error('the catalog public key is not a P-256 key');
  }
  return { version: 1, alg, keyId, publicKey: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! } };
}

export interface CatalogSigning {
  /** Resolves with the RFC 7638 key id once the key is imported; rejects with a
   *  message that names the variable, never its value. */
  ready: Promise<{ keyId: string }>;
  publicKey(): Promise<webcrypto.JsonWebKey>;
  /** The serialised {@link CatalogPublicKeyDocument}; rejects as `ready` does. */
  publicKeyDocument(): Promise<Buffer>;
  /** Internal immutable proof shared with startup and filtered catalog delivery. */
  fileDigests: ToolDigestCache;
  /** Drop cached envelopes and tool digests after an operator re-accepts a pack. */
  clearCache?(): void;
  /** The serialised envelope binding exactly `served.bytes` for this caller. */
  envelopeFor(packDir: string, served: ServedToolIndex, binding?: CatalogBinding): Promise<Buffer>;
  /** ECDSA P-256/SHA-256 over exact bytes, as an instance pack's `pack.sig` carries it. */
  signBytes(bytes: Uint8Array): Promise<Buffer>;
  /** Whether this instance's key made `signature` over `bytes`. */
  verifyBytes(bytes: Uint8Array, signature: Uint8Array): Promise<boolean>;
}

const ENVELOPE_CACHE_MAX = 64;

/** Build the signer from the configured key material. The key is imported once;
 *  envelopes are cached by (index hash, visible file set), because ECDSA
 *  signatures are randomised and need not be recomputed per request. */
export function createCatalogSigning(material: string, now: () => Date = () => new Date()): CatalogSigning {
  const keyed = (async () => {
    const [e, key] = await Promise.all([engine(), importCatalogSigningKey(material)]);
    return { e, privateKey: key.privateKey, publicJwk: key.publicJwk, keyId: await e.jwkThumbprint(key.publicJwk) };
  })();
  const ready = keyed.then(({ keyId }) => ({ keyId }));
  // A bad key is reported by the route that needs it; never as an unhandled rejection.
  ready.catch(() => {});
  const cache = new Map<string, Buffer>();
  const fileDigests = createToolDigestCache();
  const document = keyed.then(({ e, publicJwk, keyId }) => Buffer.from(JSON.stringify(catalogPublicKeyDocument(publicJwk, keyId, e.CATALOG_SIG_ALG)), 'utf8'));
  document.catch(() => {});
  return {
    ready,
    async publicKey() { return { ...(await keyed).publicJwk }; },
    publicKeyDocument: () => document,
    fileDigests,
    clearCache: () => { cache.clear(); fileDigests.clear?.(); },
    async signBytes(bytes) {
      const { privateKey } = await keyed;
      return Buffer.from(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, Uint8Array.from(bytes)));
    },
    async verifyBytes(bytes, signature) {
      const { publicJwk } = await keyed;
      const key = await webcrypto.subtle.importKey('jwk', publicJwk, EC_P256, false, ['verify']);
      return webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Uint8Array.from(signature), Uint8Array.from(bytes));
    },
    async envelopeFor(packDir, served, binding) {
      const { e, privateKey, keyId } = await keyed;
      const all = await fileDigests(packDir);
      const files: Record<string, string> = {};
      for (const [path, digest] of Object.entries(all)) {
        if (served.visible(path.slice(0, path.indexOf('/')))) files[path] = digest;
      }
      // Rules tools are built per caller, so their digests ride the served index.
      Object.assign(files, served.instanceFiles ?? {});
      const indexHash = sha256(served.bytes);
      const cacheKey = `${packDir}\u0000${indexHash}\u0000${canonicalJson(binding ?? {})}\u0000${Object.keys(files).join('\u0000')}\u0000${sha256(Buffer.from(canonicalJson(served.instanceFiles ?? {})))}`;
      const hit = cache.get(cacheKey);
      if (hit) return hit;
      const envelope = await e.signCatalogEnvelope(
        { alg: e.CATALOG_SIG_ALG, keyId, signedAt: now().toISOString(), indexHash, files, toolDirs: toolDirectoryDigests(files), ...(binding ?? {}) }, privateKey,
      );
      const bytes = Buffer.from(JSON.stringify(envelope), 'utf8');
      if (cache.size >= ENVELOPE_CACHE_MAX) cache.delete(cache.keys().next().value as string);
      cache.set(cacheKey, bytes);
      return bytes;
    },
  };
}
