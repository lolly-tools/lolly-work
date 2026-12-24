/**
 * scripts/demo.ts - a one-command, richly-seeded local demo of the lolly-work
 * control plane.
 *
 *     pnpm run demo            # → open the printed URL
 *     PORT=8788 pnpm run demo  # a different port
 *
 * It builds an InstanceConfig in memory (nothing written to disk), seeds a
 * memory store across EVERY governance feature (overlays, grants, approval
 * chains, projects + sessions, catalog lifecycle, messages), boots the real
 * app handler on node:http, then fires a burst of HTTP self-calls (telemetry,
 * fleet, approvals) signed in as the right persona - so the console dashboards,
 * the governed catalog, the render plane, and the employee governance UX all
 * have something real to show.
 *
 * The one moving part is the WEB SHELL. The server serves it same-origin at
 * `/` when instance.shellDir points at a built shell. A shell built BEFORE the
 * org/ governance module lacks the session gate + locked-input UX; this script
 * DETECTS that (grepping the built bundle for an org-config marker) and, if the
 * dist is stale, boots in `open` access mode so the shipped shell still loads
 * the catalog + renders. A fresh dist boots `gated`, demoing the sign-in gate.
 * Rebuilding the shell (`pnpm run build:web` in the OSS repo) is the owner's to
 * run - this script never builds anything.
 */
import { createServer } from 'node:http';
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { parseConfig, loadSecrets, type InstanceConfig } from '../server/src/config/instance.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import type { RenderRunner } from '../server/src/renders/runner.ts';
import { buildApp, roleFromGroups } from '../server/src/api/app.ts';
import { randomId, hashPassword } from '../server/src/lib/crypto.ts';
import type { Store, UserRecord } from '../server/src/store/types.ts';
import type { ToolOverlay } from '../server/src/policy/overlay.ts';
import { createApproval, applyAction, type Approval, type Chain } from '../server/src/approvals/engine.ts';
import { parseClientHeader, type ClientInfo } from '../server/src/fleet/client-header.ts';
import type { StoredEvent } from '../server/src/telemetry/ingest.ts';
import type { LinkRecord } from '../server/src/links/sign.ts';
import type { RoomSnapshot, RoomMemberSnapshot, MemberRole } from '../server/src/collab/rooms.ts';
import type { LifecycleRow } from '../server/src/catalog/lifecycle.ts';
import type { Message } from '../server/src/inbox/target.ts';
import type { Grant } from '../server/src/rbac/evaluate.ts';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)); // .../lolly-work/scripts

// ── demo constants (real ids from the mounted pack) ──────────────────────────
// The demo mounts the sibling OSS repo as its shell, and a view of its content
// as the pack (see resolvePack below). Resolve its location portably so the
// demo runs on any machine (the easy-deploy goal), in priority order:
// LOLLY_OSS_DIR env → a sibling `lolly` checkout next to this repo. First one
// that exists on disk wins; no machine-specific path is baked in, so what a
// newcomer sees here is what everyone sees.
function resolveOssDir(): string {
  const candidates = [
    process.env.LOLLY_OSS_DIR,
    resolve(HERE, '..', '..', 'lolly'), // sibling checkout: ../../lolly
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const c of candidates) {
    if (existsSync(join(c, 'shells', 'web'))) return resolve(c);
  }
  // Nothing found - return the first declared candidate so the boot error names
  // a concrete path the operator can fix (or set LOLLY_OSS_DIR).
  return resolve(candidates[0] ?? '/Users/andy/Build/lolly');
}

export const OSS_DIR = resolveOssDir();
export const SHELL_DIR = join(OSS_DIR, 'shells', 'web', 'dist');

// ── the pack: a tools/ + catalog/ view of the OSS checkout ───────────────────
// The server reads its pack as `<pack>/tools/<id>/` and `<pack>/catalog/`: the
// layout an extracted .lolly carries and packs/demo ships. The OSS checkout used
// to carry that same view at its root (a gitignored symlink farm), so mounting
// the checkout was mounting a pack. Since its 2026-09-11 fold it carries
// profiles.json instead and its resolver answers where each tool lives, so the
// checkout root reads as an EMPTY pack: every manifest read misses, the policy
// code takes a miss as "not in this instance's pack", and the governed shell
// shows a locked input as editable. The demo therefore rebuilds that view under
// packs/oss-view (gitignored) from the resolver on every boot, as real
// directories of hard-linked files, so it is never stale and costs no disk.
// Symlinks out of the pack root would fail the server's publication check and
// leave the tool feed empty.

/** Where the view is written. Under packs/ because packs are data, never
 *  committed (.gitignore keeps only packs/demo). */
export const PACK_VIEW = resolve(HERE, '..', 'packs', 'oss-view');
/** The profile the demo constants below belong to (BRAND_LOGO_ASSET, BRAND_ACCENT
 *  are Lolly Demo catalog values). LOLLY_PROFILE overrides it. */
const DEMO_PROFILE = 'lolly-demo';

/** The slice of the OSS resolver (packages/node-shell/src/content-roots.ts) the
 *  view needs. Typed here because the module is imported by path at run time:
 *  the demo's one dependency on the OSS repo's internals, beside the shell dist
 *  it already mounts. */
export interface ContentRootsModule {
  contentRoots(opts?: { profile?: string; root?: string }): ContentRootsLike;
  toolDirs(r: ContentRootsLike): Map<string, { dir: string; base?: string }>;
  readToolManifestText(id: string, r: ContentRootsLike): string;
  listToolFiles(id: string, r: ContentRootsLike): string[];
  toolFile(id: string, rel: string, r: ContentRootsLike): string | null;
}
export interface ContentRootsLike {
  profile: string;
  catalogRoot: string;
}

export interface PackVerdict {
  dir: string;
  /** env: LOLLY_PACK_DIR named it. root: the OSS checkout still carries tools/
   *  + catalog/ itself. view: rebuilt under packs/oss-view from the resolver. */
  how: 'env' | 'root' | 'view';
  profile?: string;
  tools?: number;
  note?: string;
}

/** Remove a tree WITHOUT following links. Unlinking a hard-linked file
 *  leaves the checkout's own copy, and a symlink left by an older view is
 *  removed as a link, never followed into the checkout (a private submodule
 *  among them). */
function removeView(p: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(p);
    return;
  }
  for (const name of readdirSync(p)) removeView(join(p, name));
  rmdirSync(p);
}

/** Hard-link one file into the view, copying when the two paths are on
 *  different volumes (or the filesystem refuses hard links). */
function linkFile(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') throw err;
    copyFileSync(from, to);
  }
}

/** Mirror a directory as real directories and hard-linked files. The server's
 *  publication check refuses a pack whose catalog or tools are symlinks out of
 *  the pack root (catalog/publication.ts), so the view holds no symlinks. A
 *  hard link costs no disk, and removing the view never touches the checkout. */
function mirrorDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    let st: ReturnType<typeof statSync>;
    try { st = statSync(src); } catch { continue; } // a dangling link in the checkout
    if (st.isDirectory()) mirrorDir(src, join(to, name));
    else if (st.isFile()) linkFile(src, join(to, name));
  }
}

/** Write the view into `dest`: `tools/<id>` mirrors each tool's directory (a
 *  brand overlay of a community tool gets its merged manifest written and every
 *  other file linked from whichever side carries it), and `catalog` mirrors the
 *  profile's catalog. Directories are real and files are hard links, never
 *  symlinks. A source stamp beside them says what was mounted. Returns the
 *  tool count. */
export function buildPackView(dest: string, mod: ContentRootsModule, roots: ContentRootsLike): number {
  const toolsOut = join(dest, 'tools');
  removeView(toolsOut);
  removeView(join(dest, 'catalog'));
  mkdirSync(toolsOut, { recursive: true });
  const plan = mod.toolDirs(roots);
  for (const [id, { dir, base }] of plan) {
    const out = join(toolsOut, id);
    if (!base) {
      mirrorDir(dir, out);
      continue;
    }
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'tool.json'), mod.readToolManifestText(id, roots));
    for (const rel of mod.listToolFiles(id, roots)) {
      if (rel === 'tool.json') continue;
      const from = mod.toolFile(id, rel, roots);
      if (!from) continue;
      const to = join(out, ...rel.split('/'));
      mkdirSync(dirname(to), { recursive: true });
      linkFile(from, to);
    }
  }
  mirrorDir(roots.catalogRoot, join(dest, 'catalog'));
  const stamp = { profile: roots.profile, catalog: roots.catalogRoot, tools: plan.size, generatedAt: new Date().toISOString() };
  writeFileSync(join(dest, '.lolly-pack-source.json'), `${JSON.stringify(stamp, null, 2)}\n`);
  return plan.size;
}

/** Decide what the server mounts as its pack. LOLLY_PACK_DIR wins; a checkout
 *  that still carries tools/ + catalog/ is mounted as it is; otherwise the view
 *  is rebuilt from the OSS resolver. */
export async function resolvePack(oss = OSS_DIR): Promise<PackVerdict> {
  const env = process.env.LOLLY_PACK_DIR;
  if (env) return { dir: resolve(env), how: 'env' };
  if (existsSync(join(oss, 'tools')) && existsSync(join(oss, 'catalog'))) return { dir: oss, how: 'root' };
  const modPath = join(oss, 'packages', 'node-shell', 'src', 'content-roots.ts');
  if (!existsSync(modPath)) {
    return {
      dir: oss,
      how: 'root',
      note: `no tools/ + catalog/ under ${oss} and no resolver at ${modPath}: the server will read an empty pack`,
    };
  }
  const mod = (await import(pathToFileURL(modPath).href)) as ContentRootsModule;
  const wanted = process.env.LOLLY_PROFILE?.trim() || DEMO_PROFILE;
  let roots: ContentRootsLike;
  let note: string | undefined;
  try {
    roots = mod.contentRoots({ root: oss, profile: wanted });
  } catch (err) {
    // A checkout without this profile: take the resolver's own choice and say
    // that the demo's locked values name assets that profile will not have.
    roots = mod.contentRoots({ root: oss });
    const why = (err instanceof Error ? err.message : String(err)).split('\n')[0];
    note = `profile "${wanted}" is not on disk (${why}); mounted "${roots.profile}" instead. The locked logo and colour values name Lolly Demo assets and will not resolve there.`;
  }
  const tools = buildPackView(PACK_VIEW, mod, roots);
  return { dir: PACK_VIEW, how: 'view', profile: roots.profile, tools, note };
}

/** One line for the boot banner: what the mounted pack is. */
export function describePack(pack: PackVerdict): string {
  switch (pack.how) {
    case 'env':
      return 'named by LOLLY_PACK_DIR.';
    case 'root':
      return 'the OSS checkout carries tools/ + catalog/ itself.';
    case 'view':
      return `a tools/ + catalog/ view of ${OSS_DIR} (profile "${pack.profile}", ${pack.tools} tools), rebuilt at every boot.`;
  }
}


/** Real logo asset id in the Lolly Demo catalog - the value a locked logo
 *  input bakes to. */
const BRAND_LOGO_ASSET = 'lolly/logo/horizontal';
/** Lolly Demo's Spearmint - the value the locked qr-code module colour bakes to. */
const BRAND_ACCENT = '#033633';

/** Dev personas - the four sign-in identities the demo hands out. Groups drive
 *  role (roleFromGroups) and every policy/eligibility decision. */
export const PERSONAS: Array<{
  email: string;
  groups: string[];
  firstname: string;
  lastname: string;
  title: string;
}> = [
  { email: 'admin@lolly.example', groups: ['admin'], firstname: 'Ada', lastname: 'Ops', title: 'Platform Admin' },
  { email: 'brand@lolly.example', groups: ['brand-team', 'approver'], firstname: 'Bruno', lastname: 'Marques', title: 'Brand Lead' },
  { email: 'marketer@lolly.example', groups: ['marketing'], firstname: 'Mia', lastname: 'Fields', title: 'Field Marketing Manager' },
  { email: 'contractor@lolly.example', groups: ['contractors'], firstname: 'Cleo', lastname: 'Vidal', title: 'Contract Designer' },
];

// ── seed shapes ──────────────────────────────────────────────────────────────

/** RBAC grants - the deny rules that turn ordinary members into
 *  request-approval / no-delete members (plans/03). */
export function demoGrants(): Grant[] {
  return [
    // Marketing may create but not directly download exports → "Request approval".
    { principal: 'group:marketing', action: 'export.download', resource: '*', effect: 'deny' },
    // Contractors are the tightest tier: no direct download AND no deleting sessions.
    { principal: 'group:contractors', action: 'export.download', resource: '*', effect: 'deny' },
    { principal: 'group:contractors', action: 'session.delete', resource: '*', effect: 'deny' },
  ];
}

/** Tool policy overlays on REAL tools with REAL input ids. */
export function demoOverlays(): ToolOverlay[] {
  return [
    // qr-code: brand-team edits freely; everyone else gets the module colour
    // LOCKED (baked to Lolly Demo's Spearmint) and the background input HIDDEN entirely.
    {
      toolId: 'qr-code',
      version: 1,
      inputAccess: {
        color: [
          { groups: ['brand-team'], level: 'editable' },
          { groups: ['*'], level: 'locked', value: BRAND_ACCENT },
        ],
        background: [
          { groups: ['brand-team'], level: 'editable' },
          { groups: ['*'], level: 'hidden' },
        ],
      },
    },
    // certificate: the LOGO input is locked to the brand logo for everyone
    // but brand-team, AND the tool's outputs escalate through the brand-review
    // chain, with a preview watermark until an approval clears.
    {
      toolId: 'certificate',
      version: 1,
      inputAccess: {
        brandLogo: [
          { groups: ['brand-team'], level: 'editable' },
          { groups: ['*'], level: 'locked', value: BRAND_LOGO_ASSET },
        ],
      },
      enforce: { escalation: 'brand-review', watermark: 'until-approved' },
    },
    // countdown-timer is hook-less, so the render plane can produce it in-process - 
    // watermark:'always' makes the preview watermark visible on its server render.
    {
      toolId: 'countdown-timer',
      version: 1,
      enforce: { watermark: 'always' },
    },
    // deck-studio is hidden from anyone outside brand/marketing/admin - demoing
    // per-caller catalog filtering (a contractor never learns it exists).
    {
      toolId: 'deck-studio',
      version: 1,
      visibility: { groups: ['brand-team', 'marketing', 'admin'] },
    },
  ];
}

/** The brand-review approval chain: brand sign-off, then legal sign-off. Two
 *  steps so an approval can be pending at step 0 (brand's inbox) OR step 1
 *  (admin/legal's inbox) - both inboxes populate. */
export function demoChains(): Chain[] {
  return [
    {
      id: 'brand-review',
      name: 'Brand review',
      version: 1,
      steps: [
        { name: 'Brand sign-off', approvers: { groups: ['brand-team', 'approver'] }, rule: 'any' },
        { name: 'Legal sign-off', approvers: { groups: ['admin'] }, rule: 'any' },
      ],
      onReject: 'return-to-submitter',
    },
  ];
}

/** Catalog lifecycle rows on REAL assets: an upcoming warn, an expired-but-warned
 *  (still served), an expired-hidden (410), and a scheduled one (410). */
export function demoLifecycle(now = Date.now()): LifecycleRow[] {
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const DAY = 86_400_000;
  return [
    // Upcoming expiry - still live, console shows the date + warn policy.
    { assetId: 'lolly/logo/horizontal', validUntil: iso(2 * DAY), onExpiry: 'warn' },
    // Expired but warned - kept in the feed (flagged expired) and blob still 200s.
    { assetId: 'lolly/logo/horizontal-reverse', validUntil: iso(-2 * DAY), onExpiry: 'warn' },
    // Expired + hide - dropped from the feed and the blob 410s.
    { assetId: 'lolly/logo/mono', validUntil: iso(-2 * DAY), onExpiry: 'hide' },
    // Scheduled (not yet valid) - dropped from the feed and the blob 410s.
    { assetId: 'lolly/logo/primary', validFrom: iso(7 * DAY), onExpiry: 'hide' },
  ];
}

/** Bridge messages: a broad announcement + an upgrade nudge scoped to old Tauri. */
export function demoMessages(): Message[] {
  return [
    {
      id: `msg_${randomId(6)}`,
      kind: 'announcement',
      severity: 'info',
      audience: {},
      title: 'Brand pack v2026.3 is live',
      body: 'Embeds refresh automatically, so there is nothing to re-download.',
      dismissible: true,
    },
    {
      id: `msg_${randomId(6)}`,
      kind: 'upgrade',
      severity: 'action',
      audience: { shells: ['tauri'], maxEngine: '1.52.99' },
      title: 'Tauri desktop: please update',
      body: 'Engine 1.52 and older miss the new provenance signing. Update to 1.61+.',
      cta: { label: 'How to update', url: '/admin#/fleet' },
      dismissible: true,
    },
  ];
}

// These directory entries give the usage charts a team behind them. Only
// PERSONAS become sign-in choices, even in a local evaluation deployment.
const CONTRIBUTORS = [
  'Noor Saeed', 'Sam Lin', 'Emi Clarke', 'Ari Foster', 'Kai Evans',
  'Nina Silva', 'Milan Novak', 'Anika Shah', 'Leon Ng', 'Jules Petit',
  'Ivy Bell', 'Alex Reed', 'Nia Park', 'Jo Chen', 'Theo Lane',
  'Sophie Moss', 'Eli Hart', 'Min Wong', 'Remy Janssen', 'Lena Diaz',
];
const PROGRAMME = [
  ['Brisbane', 'Form live', 'form-bne', '#75ea98'],
  ['Amsterdam', 'Studio sessions', 'form-ams', '#ff956c'],
  ['San Francisco', 'Partner showcase', 'form-sfo', '#739aff'],
  ['Noosa', 'Community print fair', 'print-noo', '#f1d26b'],
  ['Guangzhou', 'Motion workshops', 'motion-can', '#fb93bf'],
  ['Dubai', 'Partner forum', 'forum-dxb', '#b9ec5b'],
  ['Prague', 'Open design week', 'open-prg', '#bd9aff'],
  ['Brisbane', 'Form radio', 'radio-bne', '#62e5e9'],
] as const;
const DAY_MS = 86_400_000;

export interface SeedResult {
  users: Record<string, UserRecord>; // by email
  projectIds: { summit: string; drafts: string };
  sessionIds: string[];
  /** Seeded sessions keyed by their generated id - lets demoRooms() anchor a mock
   *  live room to a REAL session (so the console's Rooms panel resolves its label
   *  and tool) without depending on seed order. */
  sessions: Array<{ id: string; toolId: string; label: string; projectId: string }>;
}

/**
 * Seed everything that does NOT need a running server: users (so their ids
 * exist for projects/sessions/approvals), overlays, chains, projects +
 * sessions, catalog lifecycle, and messages. (Grants are seeded into the store
 * at construction - see bootStore - because the Store has no putGrant.)
 */
export async function seedStore(store: Store, now = Date.now()): Promise<SeedResult> {
  // 1. Users - pre-created so their ids anchor ownership. Dev sign-in later
  //    upserts the SAME sub (`dev:<email>`) and keeps the id.
  const users: Record<string, UserRecord> = {};
  for (const p of PERSONAS) {
    users[p.email] = await store.upsertUserBySub({
      sub: `dev:${p.email}`,
      email: p.email,
      firstname: p.firstname,
      lastname: p.lastname,
      title: p.title,
      groups: p.groups,
      role: roleFromGroups(p.groups),
    });
  }

  for (const [i, name] of CONTRIBUTORS.entries()) {
    const [firstname, lastname] = name.split(' ');
    const email = name.toLowerCase().replace(' ', '.') + '@lolly.example';
    const groups = [i % 3 === 0 ? 'brand-team' : 'marketing'];
    users[email] = await store.upsertUserBySub({
      sub: 'sample:' + email, email, firstname: firstname!, lastname: lastname!,
      groups, role: 'member', title: ['Designer', 'Producer', 'Campaign manager'][i % 3]!,
    });
  }

  // 2. Overlays + chains.
  for (const o of demoOverlays()) await store.putOverlay(o);
  for (const c of demoChains()) await store.putChain(c);

  // 2b. Feature-flag governance (This Deploy → Feature flags). Three shapes to
  // demo: an opt-in flag forced on org-wide, a hidden-but-on flag standing in
  // for a staged seasonal surprise (default still applies; the profile toggle is
  // suppressed, replaced by a padlock in the shell), and a pilot: print
  // preflight on and shown for the brand team only, dark for everyone else.
  const flagAt = new Date().toISOString();
  await store.putFlagGovernance({ id: 'strip-upload-metadata', default: 'on', updatedAt: flagAt });
  await store.putFlagGovernance({ id: 'jelly-effects', default: 'on', visibility: 'hide', updatedAt: flagAt });
  await store.putFlagGovernance({ id: 'export-preflight', default: 'off', visibility: 'hide',
    groups: [{ group: 'brand-team', default: 'on', visibility: 'show' }], updatedAt: flagAt });

  // Injectables (plans/19) - the rail that pushes capability into the governed
  // shell. Seed one of each kind so the console panel demonstrates the taxonomy.
  const injAt = new Date().toISOString();
  const inj = (id: string, kind: string, title: string, groups: string[], payload: Record<string, unknown>) =>
    store.putInjectable({ id, kind: kind as 'flag' | 'resource' | 'tool' | 'chrome', title, groups, payload, state: 'live', version: 1, createdBy: 'system', createdAt: injAt, updatedAt: injAt });
  await inj('maintenance-note', 'chrome', 'Maintenance banner', ['*'], { slot: 'banner', tone: 'warn', text: 'Planned maintenance this Sunday 02:00–03:00 UTC.', link: { label: 'Deployment docs', href: '/info/operate/work-deployment-options.html' } });
  await inj('brand-rates', 'resource', 'Printer rate card', ['design', 'marketing'], { resourceType: 'ratecard', assetId: 'acme/rates-2026' });
  await inj('qr-tool', 'tool', 'QR code tool', ['*'], { toolId: 'qr-code', source: 'catalog' });
  // A url-source tool: the same tool preconfigured via a Lolly tool URL - the shell
  // opens it with those inputs already applied (#/tool/<id>?<query>).
  await inj('welcome-qr', 'tool', 'Welcome QR', ['*'], { toolId: 'org-welcome', source: 'url', ref: 'https://demo.lolly.example/#/tool/org-welcome?url=https%3A%2F%2Flolly.tools' });
  await inj('seasonal-jelly', 'flag', 'Seasonal jelly effects', ['*'], { flagId: 'jelly-effects', default: 'on', visibility: 'show' });

  // 3. Projects + sessions (real tool ids + plausible inputs + labels).
  const iso = (ms = 0) => new Date(now + ms).toISOString();
  const brand = users['brand@lolly.example']!;
  const marketer = users['marketer@lolly.example']!;

  const summit = `prj_${randomId(6)}`;
  await store.putProject({
    id: summit,
    name: 'Summit 2026',
    visibility: { groups: ['marketing', 'brand-team'] },
    ownerId: brand.id,
    createdAt: iso(-9 * 86_400_000),
  });
  const drafts = `prj_${randomId(6)}`;
  await store.putProject({
    id: drafts,
    name: 'Mia’s drafts',
    visibility: 'private',
    ownerId: marketer.id,
    createdAt: iso(-4 * 86_400_000),
  });

  const sessionSeeds: Array<{
    project: string; by: UserRecord; toolId: string; toolVersion: string;
    inputs: Record<string, unknown>; label: string; ageDays: number;
  }> = [
    { project: summit, by: brand, toolId: 'certificate', toolVersion: '1.2.2',
      inputs: { certKind: 'appreciation', firstname: 'Ada', lastname: 'Lovelace', awardtopic: 'Keynote, Lolly Summit 2026', presenterTitle: 'Keynote Speaker' },
      label: 'Keynote certificate: Ada', ageDays: 3 },
    { project: summit, by: marketer, toolId: 'certificate', toolVersion: '1.2.2',
      inputs: { certKind: 'appreciation', firstname: 'Grace', lastname: 'Hopper', awardtopic: 'Track host, Lolly Summit 2026', presenterTitle: 'Track Host' },
      label: 'Certificate: Grace', ageDays: 2 },
    { project: summit, by: marketer, toolId: 'qr-code', toolVersion: '2.0.0',
      inputs: { url: 'https://summit.lolly.example/register', color: BRAND_ACCENT },
      label: 'Registration QR', ageDays: 2 },
    { project: summit, by: brand, toolId: 'deck-studio', toolVersion: '1.2.4',
      inputs: { size: 'wide', pageNumbers: true },
      label: 'Opening keynote deck', ageDays: 1 },
    { project: drafts, by: marketer, toolId: 'countdown-timer', toolVersion: '1.0.0',
      inputs: {}, label: 'Booth countdown', ageDays: 1 },
  ];
  // Each stop has a named project, four editable pieces and a real campaign
  // brief. Calendar dates are planning milestones only. No jobs are queued.
  for (const [i, [city, title, slug, accent]] of PROGRAMME.entries()) {
    const project = `prj_${randomId(6)}`;
    const name = `${title} / ${city}`;
    const partner = slug === 'form-sfo' || slug === 'forum-dxb';
    const createdAt = iso(-(34 + i) * DAY_MS);
    const target = (i * 4 - 6) * DAY_MS;
    const url = `https://form.lolly.example/${slug}`;
    await store.putProject({
      id: project, name, ownerId: marketer.id, createdAt,
      visibility: { groups: partner ? ['marketing', 'brand-team', 'contractors'] : ['marketing', 'brand-team'] },
    });
    const inputs = { color1: BRAND_ACCENT, color2: accent, count: 2 };
    sessionSeeds.push(
      { project, by: brand, toolId: 'mesh-gradient', toolVersion: '1.0.0', inputs,
        label: `${title} backdrop`, ageDays: 12 + i },
      { project, by: brand, toolId: 'mesh-gradient', toolVersion: '1.0.0',
        inputs: { ...inputs, color1: '#f9f7ef' }, label: `${city} print edition`, ageDays: 4 + i },
      ...['register', 'programme'].map((page, j) => ({
        project, by: marketer, toolId: 'qr-code', toolVersion: '2.0.0',
        inputs: { url: url + '/' + page, color: BRAND_ACCENT },
        label: title + (j ? ' programme QR' : ' registration QR'), ageDays: i + (j ? 0.25 : 1),
      })),
    );
    await store.putCampaign({
      id: `cmp_${randomId(12)}`, name, slug, principal: 'user:' + marketer.id,
      createdBy: marketer.id, createdAt, updatedAt: iso(-(i + 1) * DAY_MS),
      calendarRev: 1, latestEdition: 0, targetAt: iso(target),
      spec: {
        schema: 'lolly/campaign-v1', toolId: 'mesh-gradient', format: 'png', inputs,
        milestones: [
          { id: 'review', title: 'Artwork review', at: iso(target - 5 * DAY_MS) },
          { id: 'proof', title: 'Print proof', at: iso(target - 2 * DAY_MS) },
        ],
      },
    });
  }
  const sessionIds: string[] = [];
  const sessions: SeedResult['sessions'] = [];
  for (const s of sessionSeeds) {
    const id = `ses_${randomId(6)}`;
    sessionIds.push(id);
    sessions.push({ id, toolId: s.toolId, label: s.label, projectId: s.project });
    await store.putSession({
      id,
      projectId: s.project,
      toolId: s.toolId,
      toolVersion: s.toolVersion,
      inputs: s.inputs,
      meta: { label: s.label },
      createdBy: s.by.id,
      updatedBy: s.by.id,
      rev: 1,
      updatedAt: iso(-s.ageDays * 86_400_000),
    });
  }

  // 4. Catalog lifecycle.
  for (const row of demoLifecycle(now)) await store.putLifecycle(row);

  // 4b. A federated catalog provider (plans/17) - the mock driver stands in
  // for a live DAM, so the console's Providers view and the ext/* federation
  // path demo without network or credentials. Enabled at seed so its assets
  // appear in the feed immediately; the kill switch works from the console.
  const nowIso = new Date(now).toISOString();
  await store.putProvider({
    id: 'demo-dam', kind: 'mock', label: 'Demo Brand DAM', managedBy: 'db', enabled: true,
    options: {
      assets: [
        {
          remoteId: 'summit-keynote-bg', name: 'Summit Keynote Background', nativeType: 'file',
          sections: ['Backgrounds'], tags: ['summit'], approved: true, updatedAt: nowIso,
          formats: [{ format: 'png', remoteRef: 'bg1', size: 2048 }], hasThumbnail: true,
        },
        {
          remoteId: 'partner-badge', name: 'Partner Program Badge', nativeType: 'file',
          sections: ['Logos'], tags: ['partner'], approved: true, updatedAt: nowIso,
          formats: [{ format: 'svg', remoteRef: 'badge1', size: 512 }],
        },
      ],
    },
    mapping: { defaultType: 'image' },
    exposure: { requireApproved: true, tier: 'reference' },
    sync: { ttlSeconds: 300 },
    createdAt: nowIso, updatedAt: nowIso, state: { assetCount: 0 },
  });

  // A browseable library, generated on demand. Set LW_DEMO_MOCK_ASSETS
  // to zero for the small fixture or a larger count for scale checks.
  const largeDam = Math.min(200_000, Math.max(0, Math.floor(Number(process.env.LW_DEMO_MOCK_ASSETS ?? 320) || 0)));
  if (largeDam) {
    await store.putProvider({
      id: 'demo-dam-large', kind: 'mock', label: 'Form asset library', managedBy: 'db', enabled: true,
      options: { generate: { count: largeDam, svgEvery: 2 } },
      mapping: { defaultType: 'image' },
      // On-demand, as a real DAM is: a member can place one of these assets in a
      // tool, and the bytes load when picked.
      exposure: { tier: 'on-demand' },
      sync: { ttlSeconds: 3600 },
      createdAt: nowIso, updatedAt: nowIso, state: { assetCount: 0 },
    });
  }

  // 5. Messages.
  for (const m of demoMessages()) await store.putMessage(m);

  return { users, projectIds: { summit, drafts }, sessionIds, sessions };
}

// ── activity seeding (no server needed) ──────────────────────────────────────
// seedStore above lays down CONFIG-shaped state (overlays, chains, projects, …).
// But the dashboards a signed-in visitor first lands on - the usage charts, the
// attributed activity timeline, the fleet, the approvals inbox, shared links - 
// are fed by RUNTIME activity. The local `pnpm run demo` produces that by firing
// real HTTP self-calls once its server is up (seedViaHttp). Serverless (the
// Vercel function) has no server to call during a cold-start boot, so the SAME
// activity is written DIRECTLY to the store here by seedActivity(). Both paths
// range over the shared vocabulary below, so the two demos stay in step.

/** Tools/formats the seeded usage telemetry ranges over - shared with seedViaHttp
 *  so the leaderboards read the same names whichever path seeded them. */
const ACTIVITY_TOOLS = ['deck-studio', 'qr-code', 'certificate', 'd3', 'chart-creator', 'street-map', 'countdown-timer', 'mesh-gradient'];
const ACTIVITY_FORMATS = ['png', 'pdf', 'svg', 'pptx', 'webm'];
/** Catalog assets the usage telemetry attributes to (the Top assets panel) - 
 *  real ids from the Lolly Demo catalog + the demo DAM seeded above. */
const ACTIVITY_ASSETS = ['lolly/logo/horizontal', 'lolly/logo/horizontal-reverse', 'summit-keynote-bg', 'partner-badge', 'lolly/tokens/demo'];
/** A believable mixed fleet: web/tauri/cli across a couple of engine versions
 *  and platforms (one lagging tauri on the old 1.52 engine - the upgrade nudge). */
const FLEET_CLIENT_HEADERS = [
  'web engine/1.61.0',
  'web/2.4.0 engine/1.61.0 platform/macos',
  'web engine/1.60.0',
  'tauri engine/1.61.0 platform/windows',
  'tauri engine/1.52.0 platform/linux',
  'cli engine/1.61.0',
];

/** A tiny deterministic PRNG (mulberry32). The seeded activity must be STABLE
 *  across cold starts - every serverless instance should show the same shaped
 *  dashboards - and reproducible in tests; Math.random would make both flaky. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function demoAttribution(seeded: SeedResult): string[] {
  return Object.values(seeded.users)
    .filter((u) => u.sub.startsWith('sample:') || u.email === 'marketer@lolly.example' || u.email === 'admin@lolly.example')
    .map((u) => u.id);
}

/**
 * Sixty days of usage telemetry with a weekday rhythm: a `tool.open` each iteration
 * plus a fraction of `render.export` / `catalog.asset-use` / `session.tool`, and
 * one `session.shell` a day. ~60% attributes to a consenting sample contributor,
 * so the active-users count, the attribution timeline and the
 * leaderboards populate; the rest stays aggregate (a stand-in for unconsented
 * seats). Deterministic given `now`.
 */
export function demoTelemetryEvents(seeded: SeedResult, now = Date.now()): StoredEvent[] {
  const rnd = mulberry32(0x5eed);
  const attributed = demoAttribution(seeded);
  const pick = <T>(arr: T[], skew = 1): T => arr[Math.floor(rnd() ** skew * arr.length)]!;
  const attribution = (): { userId?: string } => (rnd() < 0.6 ? { userId: attributed[Math.floor(rnd() * attributed.length)]! } : {});
  const DAY = 86_400_000;
  const events: StoredEvent[] = [];
  for (let d = 59; d >= 0; d--) {
    const date = new Date(now - d * DAY);
    const weekday = ![0, 6].includes(date.getDay());
    const launch = d % 14 < 3 ? 1.55 : 1;
    const n = Math.floor((weekday ? 80 + rnd() * 48 : 14 + rnd() * 14) * launch);
    for (let i = 0; i < n; i++) {
      const toolId = pick(ACTIVITY_TOOLS, 1.6);
      const at = new Date(date.getTime() - i * 137_000).toISOString(); // minus: never future-dated
      const who = attribution(); // one actor per burst - a person's related actions share attribution
      events.push({ event: 'tool.open', at, attrs: { toolId }, ...who });
      if (rnd() < 0.55) {
        events.push({ event: 'render.export', at, attrs: { toolId, format: pick(ACTIVITY_FORMATS, 1.4), destination: rnd() < 0.72 ? 'download' : 'server-render' }, ...who });
      }
      if (rnd() < 0.4) {
        events.push({ event: 'catalog.asset-use', at, attrs: { assetId: pick(ACTIVITY_ASSETS, 1.3) }, ...who });
      }
      if (rnd() < 0.5) {
        events.push({ event: 'session.tool', at, attrs: { toolId, seconds: String(60 + Math.floor(rnd() * 1200)) }, ...who });
      }
    }
    events.push({ event: 'session.shell', at: new Date(date.getTime() - 1_800_000).toISOString(), attrs: { shell: 'web', seconds: String(600 + Math.floor(rnd() * 5400)) }, ...attribution() });
  }
  return events;
}

/**
 * Sixty days of back-dated audit history - what makes every console view's
 * activity header (plans/23 §3.D-adjacent, the per-view 30-day charts) tell a
 * story instead of flatlining: the charts fold audit actions by day, and until
 * this seed the demo's audit log began at first visit. Sixty days, not thirty,
 * so the "vs prior 30 days" delta tiles have a prior window to compare against;
 * a gentle growth ramp keeps those deltas pointing up. Weekday rhythm mirrors
 * demoTelemetryEvents. Counts and ids only - a seeded audit row never carries
 * input values, exactly like the real emitters.
 */
export function demoAuditHistory(seeded: SeedResult, now = Date.now()): Array<{
  at: string; actor: string; action: string; subject: string; payload?: Record<string, unknown>;
}> {
  const rnd = mulberry32(0xa0d17);
  const DAY = 86_400_000;
  const people = ['admin@lolly.example', 'brand@lolly.example', 'marketer@lolly.example', 'contractor@lolly.example']
    .map((e) => seeded.users[e]).filter((u): u is UserRecord => !!u);
  const actor = (skew = 1): string => `user:${people[Math.floor(rnd() ** skew * people.length)]!.id}`;
  const session = (): SeedResult['sessions'][number] => seeded.sessions[Math.floor(rnd() * seeded.sessions.length)]!;
  const events: Array<{ at: string; actor: string; action: string; subject: string; payload?: Record<string, unknown> }> = [];
  // Oldest first, business-hours-ish stamps, so the hash chain reads naturally.
  for (let d = 59; d >= 0; d--) {
    const date = new Date(now - d * DAY);
    const weekday = ![0, 6].includes(date.getDay());
    const growth = 1 + (59 - d) / 90;             // ~1.0 → ~1.65 across the window
    const level = (weekday ? 1 : 0.25) * growth;
    let tick = 0;
    const at = (): string => new Date(date.getTime() - DAY / 3 + tick++ * 411_000).toISOString();
    const n = (base: number): number => Math.round(base * level * (0.6 + rnd() * 0.8));
    for (let i = n(4); i > 0; i--) events.push({ at: at(), actor: actor(1.4), action: 'auth.login', subject: 'auth:dev' });
    for (let i = n(1.6); i > 0; i--) {
      const link = `link:${Math.floor(rnd() * 1e8).toString(36)}`;
      events.push({ at: at(), actor: actor(), action: 'link.create', subject: link, payload: { kind: rnd() < 0.25 ? 'guest-edit' : 'share' } });
      if (rnd() < 0.18) events.push({ at: at(), actor: actor(1.6), action: 'link.revoke', subject: link });
    }
    for (let i = n(0.9); i > 0; i--) {
      const s = session();
      events.push({ at: at(), actor: actor(), action: 'approval.submit', subject: `approval:${Math.floor(rnd() * 1e6)}`, payload: { toolId: s.toolId } });
      if (rnd() < 0.8) events.push({ at: at(), actor: 'user:' + people[0]!.id, action: rnd() < 0.85 ? 'approval.approve' : 'approval.reject', subject: `approval:${Math.floor(rnd() * 1e6)}` });
      else if (rnd() < 0.3) events.push({ at: at(), actor: actor(), action: 'approval.withdraw', subject: `approval:${Math.floor(rnd() * 1e6)}` });
    }
    for (let i = n(5); i > 0; i--) {
      const s = session();
      events.push({ at: at(), actor: actor(), action: 'session.update', subject: `session:${s.id}`, payload: { rev: 2 + Math.floor(rnd() * 30), projectId: s.projectId, toolId: s.toolId } });
    }
    if (rnd() < 0.5) events.push({ at: at(), actor: actor(), action: 'session.create', subject: `session:${session().id}` });
    // Conflicts skew recent - the collab-gate instrument trending is the story.
    if (rnd() < (d < 14 ? 0.45 : 0.15)) {
      const s = session();
      events.push({ at: at(), actor: actor(), action: 'session.conflict', subject: `session:${s.id}`, payload: { rev: 3 + Math.floor(rnd() * 20), sentRev: 2, toolId: s.toolId } });
    }
    if (rnd() < 0.12) events.push({ at: at(), actor: 'user:' + people[0]!.id, action: 'sessions.bulk', subject: 'sessions:all', payload: { matched: 3 + Math.floor(rnd() * 9), applied: 3 + Math.floor(rnd() * 9), keys: ['date'] } });
    for (let i = n(2.2); i > 0; i--) events.push({ at: at(), actor: actor(1.8), action: 'collab.join', subject: `session:${session().id}` });
    for (let i = n(1.4); i > 0; i--) events.push({ at: at(), actor: actor(1.8), action: 'collab.quiesce', subject: `session:${session().id}`, payload: { ops: 40 + Math.floor(rnd() * 400) } });
    if (rnd() < 0.4) events.push({ at: at(), actor: actor(), action: 'collab.invite', subject: `session:${session().id}` });
    for (let i = n(0.8); i > 0; i--) events.push({ at: at(), actor: `guest:${Math.floor(rnd() * 1e6).toString(36)}`, action: 'guest.admit', subject: `tool:${session().toolId}` });
    if (rnd() < 0.85) events.push({ at: at(), actor: 'system', action: 'catalog.provider.sync', subject: 'provider:brand-dam', payload: { assets: 120 + Math.floor(rnd() * 40) } });
    if (weekday && rnd() < 0.3) events.push({ at: at(), actor: 'user:' + people[1]!.id, action: 'policy.overlay.edit', subject: `tool:${session().toolId}` });
    if (weekday && rnd() < 0.15) events.push({ at: at(), actor: 'user:' + people[0]!.id, action: 'policy.flag.edit', subject: 'flag:net-radio' });
    if (weekday && rnd() < 0.18) events.push({ at: at(), actor: 'user:' + people[0]!.id, action: rnd() < 0.6 ? 'grant.create' : 'grant.delete', subject: 'grant:group:marketing' });
    if (weekday && rnd() < 0.12) events.push({ at: at(), actor: 'user:' + people[0]!.id, action: 'config.apply', subject: 'config:governance', payload: { dryRun: false } });
    if (weekday && rnd() < 0.28) events.push({ at: at(), actor: 'user:' + people[0]!.id, action: 'message.send', subject: `message:${Math.floor(rnd() * 1e6)}` });
    if (weekday && rnd() < 0.1) events.push({ at: at(), actor: 'user:' + people[1]!.id, action: rnd() < 0.7 ? 'catalog.injectable.publish' : 'catalog.injectable.revoke', subject: 'injectable:campaign-banner' });
  }
  return events;
}

/** The fleet rows to record (each recorded `count` times so the summary bucket
 *  counts add up to something believable). Deterministic per-bucket counts. */
export function demoFleetClients(): Array<{ info: ClientInfo; count: number }> {
  const rnd = mulberry32(0xf1ee7);
  return FLEET_CLIENT_HEADERS.map((h) => ({ info: parseClientHeader(h)!, count: 6 + Math.floor(rnd() * 20) }));
}

/** Four shared links spanning every kind, one of them revoked (index 3). The
 *  guest-edit link carries a real scrypt password hash ('summit'), so it is
 *  genuinely gated - not merely flagged protected in the console. */
export async function demoLinks(adminId: string, now = Date.now()): Promise<{ records: LinkRecord[]; revokeIndex: number }> {
  const expSec = (hours: number) => Math.floor(now / 1000) + hours * 3600;
  const createdAt = new Date(now).toISOString();
  const mk = (kind: LinkRecord['kind'], target: LinkRecord['target'], hours: number, extra: Partial<LinkRecord> = {}): LinkRecord => ({
    id: `lnk_${randomId(6)}`, kind, target, exp: expSec(hours), createdBy: adminId, createdAt, ...extra,
  });
  const records: LinkRecord[] = [
    mk('embed', { toolId: 'qr-code', params: { url: 'https://lolly.tools' } }, 2160),
    mk('guest-edit', { toolId: 'certificate' }, 72, { pwHash: await hashPassword('summit') }),
    mk('download', { toolId: 'countdown-timer' }, 24),
    mk('share', { toolId: 'street-map' }, 168),
  ];
  return { records, revokeIndex: 3 };
}

/**
 * Four approvals spanning every inbox state, built with the REAL approval engine
 * (createApproval/applyAction) so their stepIndex/state are exactly what the
 * routes would have produced. Marketer submits; brand/admin act - never the
 * submitter (separation of duties). Mirrors seedViaHttp's four.
 */
export function demoApprovals(seeded: SeedResult, now = Date.now()): Approval[] {
  const chain = demoChains()[0]!;
  const marketer = seeded.users['marketer@lolly.example']!;
  const brand = seeded.users['brand@lolly.example']!;
  const admin = seeded.users['admin@lolly.example']!;
  const brandActor = { id: brand.id, groups: brand.groups };
  const adminActor = { id: admin.id, groups: admin.groups };
  const DAY = 86_400_000;
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const raise = (title: string, subjectRef: string, ageDays: number): Approval =>
    createApproval({ id: `apr_${randomId(6)}`, subjectType: 'asset', subjectRef, title, chain, nominees: [], createdBy: marketer.id, now: iso(-ageDays * DAY) });

  // A: pending at Brand sign-off (brand's inbox).
  const a = raise('Summit keynote certificate: brand check', 'certificate/summit-keynote', 2);
  // B: fully approved (brand clears step 0, admin clears step 1).
  let b = raise('Booth QR: approved run', 'qr-code/booth', 3);
  b = applyAction(b, brandActor, 'approve', undefined, iso(-3 * DAY + 3_600_000));
  b = applyAction(b, adminActor, 'approve', 'Looks good, ship it.', iso(-2 * DAY));
  // C: rejected at Brand sign-off, with a comment.
  let c = raise('Sponsor logo lockup', 'certificate/sponsor', 4);
  c = applyAction(c, brandActor, 'reject', 'Logo clear space is too tight. Please redo.', iso(-4 * DAY + 7_200_000));
  // D: pending at Legal sign-off (admin's inbox) - brand cleared step 0.
  let d = raise('Registration deck: legal review', 'deck-studio/registration', 1);
  d = applyAction(d, brandActor, 'approve', undefined, iso(-1 * DAY + 3_600_000));
  const reviews = PROGRAMME.map(([city, title, slug], i) => {
    const day = -(i + 2) * DAY;
    const request = raise(`${city} / ${title} backdrop`, 'mesh-gradient/' + slug, i + 2);
    if (i < 2) return request;
    if (i === 4) return applyAction(request, brandActor, 'reject', 'Increase the contrast for the printed edition.', iso(day + DAY / 4));
    const signed = applyAction(request, brandActor, 'approve', undefined, iso(day + DAY / 4));
    return i < 4 ? signed : applyAction(signed, adminActor, 'approve', undefined, iso(day + DAY / 2));
  });
  return [a, b, c, d, ...reviews];
}

/**
 * Seed all RUNTIME activity directly into the store - the serverless equivalent
 * of seedViaHttp, minus the server. Marks the attributed sample users consented
 * (the instance runs opt-in attribution) so their usage attributes, writes the
 * usage telemetry, records the fleet, mints the shared links (revoking one), and
 * lands the review queue. Idempotency is the caller's: a fresh store per boot.
 */
export async function seedActivity(
  store: Store,
  seeded: SeedResult,
  now = Date.now(),
): Promise<{ telemetryEvents: number; fleetClients: number; links: number; approvals: number; auditRows: number }> {
  const admin = seeded.users['admin@lolly.example']!;
  for (const id of demoAttribution(seeded)) await store.setTelemetryConsent(id, true);

  const events = demoTelemetryEvents(seeded, now);
  await store.putEvents(events);

  const clients = demoFleetClients();
  for (const { info, count } of clients) {
    for (let i = 0; i < count; i++) await store.recordClient(info);
  }

  const { records, revokeIndex } = await demoLinks(admin.id, now);
  for (const link of records) await store.putLink(link);
  await store.revokeLink(records[revokeIndex]!.id, new Date(now).toISOString());

  const approvals = demoApprovals(seeded, now);
  for (const approval of approvals) await store.putApproval(approval);

  // Sixty days of audit history, appended oldest-first so the hash chain is
  // ordinary - this is what puts a curve on every console view's activity
  // header instead of a first-visit flatline.
  const auditRows = demoAuditHistory(seeded, now);
  for (const row of auditRows) await store.appendAudit(row);

  return { telemetryEvents: events.length, fleetClients: clients.length, links: records.length, approvals: approvals.length, auditRows: auditRows.length };
}

// ── mock live collaboration rooms ────────────────────────────────────────────
// The console's Rooms panel reads the collab gateway's OWN registry via the
// `listCollabRooms` callback injected into buildApp (server/src/api/app.ts). A
// live room is in-memory in the ws gateway process, and the serverless deploy
// never runs that gateway (plans/14 §6 "Vercel WS spike") - so the callback is
// absent and the panel is empty. demoRooms() fabricates a plausible registry so
// a signed-in visitor sees live collaboration too: bootstrap injects
// `listCollabRooms: () => demoRooms(seeded)`, computing timestamps fresh each
// call so the rooms always read as freshly-started and currently-live. Each room
// anchors to a REAL seeded session so the panel resolves its label + tool.

type RoomMemberSpec = { role: MemberRole; joinedMinAgo: number } & ({ email: string } | { guest: string });

/** Three rooms across three tools: a busy multi-writer deck, a quick QR with a
 *  guest observer, and a badge under a brand writer + a contractor watching. */
const ROOM_SPECS: Array<{ sessionLabel: string; startedMinAgo: number; opsApplied: number; members: RoomMemberSpec[] }> = [
  {
    sessionLabel: 'Opening keynote deck', startedMinAgo: 12, opsApplied: 428,
    members: [
      { email: 'brand@lolly.example', role: 'writer', joinedMinAgo: 12 },
      { email: 'marketer@lolly.example', role: 'writer', joinedMinAgo: 9 },
      { email: 'admin@lolly.example', role: 'observer', joinedMinAgo: 4 },
    ],
  },
  {
    sessionLabel: 'Registration QR', startedMinAgo: 4, opsApplied: 73,
    members: [
      { email: 'marketer@lolly.example', role: 'writer', joinedMinAgo: 4 },
      { guest: 'Guest · booth-ipad', role: 'observer', joinedMinAgo: 2 },
    ],
  },
  {
    sessionLabel: 'Keynote certificate: Ada', startedMinAgo: 26, opsApplied: 216,
    members: [
      { email: 'brand@lolly.example', role: 'writer', joinedMinAgo: 26 },
      { email: 'contractor@lolly.example', role: 'observer', joinedMinAgo: 21 },
    ],
  },
];

/** A synthetic live-room registry for the console Rooms panel - the serverless
 *  stand-in for the ws gateway's `RoomRegistry.list()`. Timestamps are computed
 *  from `now` on every call, so the rooms never age out of "live". A spec whose
 *  session isn't in the seed is skipped (never a dangling room). */
export function demoRooms(seeded: SeedResult, now = Date.now()): RoomSnapshot[] {
  const MIN = 60_000;
  const sessionByLabel = new Map(seeded.sessions.map((s) => [s.label, s]));
  const nameOf = (email: string): string => {
    const u = seeded.users[email];
    const full = u ? `${u.firstname ?? ''} ${u.lastname ?? ''}`.trim() : '';
    return full || email;
  };
  const rooms: RoomSnapshot[] = [];
  for (const spec of ROOM_SPECS) {
    const session = sessionByLabel.get(spec.sessionLabel);
    if (!session) continue;
    const members: RoomMemberSnapshot[] = spec.members.map((m) => ({
      name: 'email' in m ? nameOf(m.email) : m.guest,
      role: m.role,
      joinedAt: now - m.joinedMinAgo * MIN,
    }));
    const writerCount = members.filter((m) => m.role === 'writer').length;
    rooms.push({
      sessionId: session.id,
      toolId: session.toolId,
      memberCount: members.length,
      writerCount,
      observerCount: members.length - writerCount,
      members,
      opsApplied: spec.opsApplied,
      startedAt: now - spec.startedMinAgo * MIN,
    });
  }
  return rooms;
}

// ── dist freshness detection ─────────────────────────────────────────────────
export interface DistVerdict {
  present: boolean;   // the shell dist directory + index.html exist
  fresh: boolean;     // the built bundle carries the org/ governance marker
  jsCount: number;    // how many built scripts were scanned
  reason: string;     // human-readable verdict
}

/**
 * A dist is "fresh" (carries the org/ governance module) when any built
 * script references the org-config endpoint. Current Lolly builds write their
 * scripts to `_app/`, older ones to `assets/`, so both are scanned. A stale
 * bundle predates the governance UX; an absent one means the shell was never built.
 */
export function detectDist(distDir = SHELL_DIR): DistVerdict {
  const indexPresent = existsSync(join(distDir, 'index.html'));
  if (!indexPresent) {
    return { present: false, fresh: false, jsCount: 0, reason: 'no shell dist found (index.html missing)' };
  }
  let jsCount = 0;
  let fresh = false;
  for (const dir of ['_app', 'assets']) {
    const scriptsDir = join(distDir, dir);
    try {
      for (const name of readdirSync(scriptsDir)) {
        if (!name.endsWith('.js')) continue;
        jsCount++;
        if (fresh) continue;
        try {
          const src = readFileSync(join(scriptsDir, name), 'utf8');
          if (src.includes('/api/v1/org-config') || src.includes('org-config')) fresh = true;
        } catch { /* unreadable chunk: skip */ }
      }
    } catch { /* this layout is not used by the build */ }
  }
  return {
    present: true,
    fresh,
    jsCount,
    reason: fresh
      ? `shell dist carries the org governance module (scanned ${jsCount} JS chunks)`
      : `shell dist predates the org governance module (no org-config marker in ${jsCount} JS chunks)`,
  };
}

// ── config ───────────────────────────────────────────────────────────────────
export function buildDemoConfig(opts: { baseUrl: string; accessMode: 'open' | 'gated'; pack: string; shellDir?: string }): InstanceConfig {
  return parseConfig(JSON.stringify({
    instance: {
      name: 'Lolly Content Automation',
      baseUrl: opts.baseUrl,
      pack: opts.pack,
      ...(opts.shellDir ? { shellDir: opts.shellDir } : {}),
    },
    policy: {
      defaultAccessMode: opts.accessMode,
      telemetry: 'standard',
      telemetryAttribution: 'opt-in',
      guestLinks: { enabled: true, maxTtlHours: 168, defaultTtlHours: 72 },
    },
    render: { allowHooksInFastPath: false },
    dev: {
      enabled: true,
      // No `name` here: the pre-seeded firstname/lastname/title survive dev
      // sign-in's upsert (which would otherwise overwrite firstname with `name`).
      users: PERSONAS.map((p) => ({ email: p.email, groups: p.groups })),
    },
  }));
}

// ── HTTP self-seeding (needs the server up) ──────────────────────────────────
type Cookie = string;

async function loginCookie(base: string, email: string): Promise<Cookie> {
  const res = await fetch(`${base}/api/auth/dev?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('lw_session='));
  if (!cookie) throw new Error(`dev sign-in for ${email} returned no session cookie (status ${res.status})`);
  return cookie.split(';')[0]!;
}

const jpost = (base: string, path: string, body: unknown, cookie: Cookie) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/**
 * The burst that needs a live server: telemetry (14 days, weekday rhythm, split
 * across consented + unconsented personas), fleet traffic, links, and four
 * approvals spanning every state. Mirrors scratch/seed-lolly-work.mjs.
 */
export async function seedViaHttp(base: string): Promise<{ telemetryEvents: number; approvals: number; links: number }> {
  const cookies: Record<string, Cookie> = {};
  for (const p of PERSONAS) cookies[p.email] = await loginCookie(base, p.email);
  const admin = cookies['admin@lolly.example']!;
  const brand = cookies['brand@lolly.example']!;
  const marketer = cookies['marketer@lolly.example']!;
  const contractor = cookies['contractor@lolly.example']!;

  // Consent for two people so leaderboards attribute (opt-in policy).
  await jpost(base, '/api/v1/telemetry/consent', { consent: true }, marketer);
  await jpost(base, '/api/v1/telemetry/consent', { consent: true }, admin);

  // 14 days of tool.open / render.export with a believable weekly rhythm.
  // Same vocabulary the serverless path (seedActivity) uses, so the two demos
  // surface the same tool/format names.
  const TOOLS = ACTIVITY_TOOLS;
  const FORMATS = ACTIVITY_FORMATS;
  type Ev = { event: string; at: string; attrs: Record<string, unknown> };
  const byPersona: Record<string, Ev[]> = { marketer: [], admin: [], contractor: [] };
  const pickPersona = (): keyof typeof byPersona => {
    const r = Math.random();
    return r < 0.55 ? 'marketer' : r < 0.8 ? 'admin' : 'contractor';
  };
  let total = 0;
  for (let d = 13; d >= 0; d--) {
    const date = new Date(Date.now() - d * 86_400_000);
    const weekday = ![0, 6].includes(date.getDay());
    const n = (weekday ? 14 : 4) + Math.floor(Math.random() * (weekday ? 18 : 6));
    for (let i = 0; i < n; i++) {
      const toolId = TOOLS[Math.floor(Math.random() ** 1.6 * TOOLS.length)]!;
      const at = new Date(date.getTime() + i * 60_000).toISOString();
      const who = pickPersona();
      byPersona[who]!.push({ event: 'tool.open', at, attrs: { toolId } });
      total++;
      if (Math.random() < 0.55) {
        byPersona[who]!.push({
          event: 'render.export', at,
          attrs: { toolId, format: FORMATS[Math.floor(Math.random() ** 1.4 * FORMATS.length)]!, destination: 'download' },
        });
        total++;
      }
    }
  }
  const cookieOf = { marketer, admin, contractor };
  for (const [who, evs] of Object.entries(byPersona)) {
    for (let i = 0; i < evs.length; i += 400) {
      await jpost(base, '/api/v1/telemetry', { events: evs.slice(i, i + 400) }, cookieOf[who as keyof typeof cookieOf]);
    }
  }

  // Fleet: a mixed fleet of shells + engine versions (healthz needs no auth).
  const CLIENTS = FLEET_CLIENT_HEADERS;
  for (const c of CLIENTS) {
    for (let i = 0; i < 4 + Math.floor(Math.random() * 18); i++) {
      await fetch(`${base}/healthz`, { headers: { 'x-lolly-client': c } });
    }
  }

  // Links of each kind (+ one revoked). download→countdown-timer is hook-less,
  // so it actually resolves to bytes (used by the verify step).
  const mint = (body: unknown) => jpost(base, '/api/v1/links', body, admin).then((r) => r.json() as Promise<{ id: string; url: string }>);
  await mint({ kind: 'embed', target: { toolId: 'qr-code', params: { url: 'https://lolly.tools' } }, ttlHours: 2160 });
  await mint({ kind: 'guest-edit', target: { toolId: 'certificate' }, password: 'summit', ttlHours: 72 });
  await mint({ kind: 'download', target: { toolId: 'countdown-timer' }, ttlHours: 24 });
  const dead = await mint({ kind: 'share', target: { toolId: 'street-map' } });
  await jpost(base, `/api/v1/links/${dead.id}/revoke`, {}, admin);
  let links = 4;

  // Approvals spanning every state. Marketer raises; brand-team/admin act
  // (never the submitter - separation of duties).
  const submit = (title: string, subjectRef: string, nominees: string[] = []) =>
    jpost(base, '/api/v1/approvals', { subjectType: 'asset', subjectRef, title, chainId: 'brand-review', nominees }, marketer)
      .then((r) => r.json() as Promise<{ id: string }>);
  const act = (id: string, cookie: Cookie, action: 'approve' | 'reject', comment?: string) =>
    jpost(base, `/api/v1/approvals/${id}/act`, { action, ...(comment ? { comment } : {}) }, cookie);

  // A: pending at Brand sign-off (brand's inbox). Nominate brand for the ping.
  await submit('Summit keynote certificate: brand check', 'certificate/summit-keynote');
  // B: fully approved (brand clears step 0, admin clears step 1 → approved).
  const b = await submit('Booth QR: approved run', 'qr-code/booth');
  await act(b.id, brand, 'approve');
  await act(b.id, admin, 'approve', 'Looks good, ship it.');
  // C: rejected with a comment at Brand sign-off.
  const c = await submit('Sponsor logo lockup', 'certificate/sponsor');
  await act(c.id, brand, 'reject', 'Logo clear space is too tight. Please redo.');
  // D: pending at Legal sign-off (admin's inbox) - brand cleared step 0.
  const dApr = await submit('Registration deck: legal review', 'deck-studio/registration');
  await act(dApr.id, brand, 'approve');
  const approvals = 4;

  return { telemetryEvents: total, approvals, links };
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? 'localhost';
  const baseUrl = `http://${host}:${port}`;

  const dist = detectDist(SHELL_DIR);
  const accessMode: 'open' | 'gated' = dist.fresh ? 'gated' : 'open';
  const shellDir = dist.present ? SHELL_DIR : undefined;
  const pack = await resolvePack();

  const config = buildDemoConfig({ baseUrl, accessMode, pack: pack.dir, shellDir });
  const secrets = loadSecrets(process.env, config);
  const store = createMemoryStore({ grants: demoGrants() });
  const seeded = await seedStore(store);
  // Sixty days of audit history, direct to the store - the serverless path gets
  // this via seedActivity(); the local demo seeds runtime activity over HTTP
  // (seedViaHttp) which can only ever write "today", so the per-view activity
  // headers would flatline without it. Same generator, same curves, both demos.
  for (const row of demoAuditHistory(seeded)) await store.appendAudit(row);

  // Mock live collab rooms for the console's Rooms panel. The local demo boots
  // buildApp directly (no ws gateway, same as serverless), so without this the
  // panel is empty; demoRooms() stands in for the gateway's live-room registry.
  let demoRenderRunner: RenderRunner | undefined;
  const app = buildApp({ config, store, secrets, listCollabRooms: () => demoRooms(seeded),
    onRenderRunner: runner => { demoRenderRunner = runner; runner.start(); } });
  const stopDemo = () => { void demoRenderRunner?.stop().finally(() => process.exit(0)); };
  process.once('SIGINT', stopDemo); process.once('SIGTERM', stopDemo);
  const server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`\n  Port ${port} is already in use (another demo or dev server?).\n  Pick another port:  PORT=${port + 1} pnpm run demo\n`);
        process.exit(1);
      }
      reject(err);
    });
    server.listen(port, () => resolve());
  });

  const http = await seedViaHttp(baseUrl);

  const line = '─'.repeat(64);
  const devUrl = (email: string, to = '/') => `${baseUrl}/api/auth/dev?email=${email}&returnTo=${encodeURIComponent(to)}`;
  console.log(`
${line}
  Lolly Content Automation — lolly-work demo
${line}
  ▸ OPEN   ${baseUrl}
  ▸ Console  ${baseUrl}/admin      ▸ Health  ${baseUrl}/healthz

  Access mode: ${accessMode.toUpperCase()}
  Pack:        ${pack.dir}
    ${describePack(pack)}${pack.note ? `\n    ${pack.note}` : ''}
    Tool files and the catalog are served from here; the shell dist supplies only the app.
  Shell dist:  ${dist.present ? SHELL_DIR : '(none — console + API only)'}
    ${dist.reason}
    ${!dist.present
      ? 'NO SHELL → console + API only. Clone the OSS repo beside this one'
      : dist.fresh
        ? 'FRESH → gated: the shell shows the sign-in gate + governance UX.'
        : 'STALE → open: the shipped shell loads catalog + renders; rebuild the'}
    ${!dist.present
      ? '(git clone --recurse-submodules https://github.com/lolly-tools/lolly.git ../lolly; pnpm install && pnpm run build:web) to get the web shell at /.'
      : dist.fresh ? '' : 'shell (pnpm run build:web in ../lolly) to demo the employee governance UX.'}

  Sign in (dev provider — click a link, no password):
    admin       ${devUrl('admin@lolly.example', '/admin')}
    brand       ${devUrl('brand@lolly.example')}
    marketer    ${devUrl('marketer@lolly.example')}
    contractor  ${devUrl('contractor@lolly.example')}

  Seeded: ${Object.keys(seeded.users).length} people · 4 overlays · 1 chain ·
    ${2 + PROGRAMME.length} projects / ${seeded.sessionIds.length} sessions · 4 lifecycle rows · 2 messages ·
    ${http.telemetryEvents} telemetry events · 6 fleet clients · ${http.links} links ·
    ${http.approvals} approvals · ${demoRooms(seeded).length} live collab rooms
${line}
  Ctrl-C to stop. In-memory only — nothing is written to disk.
${line}
`);
}

// Run only when invoked directly (not when imported by the seed test).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('[demo] failed to boot:', err);
    process.exit(1);
  });
}
