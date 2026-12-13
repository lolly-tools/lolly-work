// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  DEFAULT_FIRST_EXPERIENCE,
  firstExperienceExport,
  hasFirstExperienceOpinion,
  normalizeFirstExperience,
} from '../server/src/policy/first-experience.ts';
import { assembleOrgConfig } from '../server/src/policy/org-config.ts';
import {
  buildConfigDocument,
  canonicalHash,
  commitConfigApply,
  diffConfigDocument,
  requiredActions,
  validateConfigDocument,
} from '../server/src/policy/config-doc.ts';
import { createMemoryStore } from '../server/src/store/memory.ts';
import { renderFirstExperienceView } from '../console/first-experience.js';
import type { InstanceConfig } from '../server/src/config/instance.ts';
import type { UserRecord } from '../server/src/store/types.ts';
import type { ToolOverlay } from '../server/src/policy/overlay.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const CONFIG = {
  instance: { name: 'Acme Studio' },
  policy: { telemetry: 'standard', telemetryAttribution: 'opt-in' },
} as unknown as InstanceConfig;

function member(groups: string[] = [], role: UserRecord['role'] = 'member'): UserRecord {
  const now = '2026-12-05T19:00:00.000Z';
  return {
    id: 'u-1', sub: 'dev:u@acme.test', email: 'u@acme.test',
    idpGroups: groups, localGroups: [], groups, role,
    sessionEpoch: 0, createdAt: now, lastSeenAt: now,
  };
}

test('normalizeFirstExperience validates theme, starting view, featured shelves and safe welcome copy', () => {
  const clean = normalizeFirstExperience({});
  assert.equal(clean.ok, true);
  if (!clean.ok) return;
  assert.deepEqual(clean.policy, DEFAULT_FIRST_EXPERIENCE);
  assert.equal(hasFirstExperienceOpinion(clean.policy), false);
  assert.equal(firstExperienceExport(clean.policy), undefined);

  const custom = normalizeFirstExperience({
    theme: { mode: 'locked', value: 'brand' },
    defaultView: { mode: 'default', value: 'projects' },
    featuredTools: { mode: 'custom', items: ['qr', 'design', 'qr'] },
    featuredUtilities: { mode: 'custom', items: ['view:verify', 'jump', 'view:pdf-extract'] },
    welcome: {
      mode: 'custom',
      title: 'Welcome to Acme Brand Studio',
      body: 'Start from an approved template or choose a featured tool below.',
      ctaLabel: 'Open brand guide',
      ctaHref: '/info/start/quickstart.html',
    },
  });
  assert.equal(custom.ok, true);
  if (!custom.ok) return;
  assert.deepEqual(custom.policy.featuredTools.items, ['qr', 'design'], 'deduplicates while preserving admin order');
  assert.equal(hasFirstExperienceOpinion(custom.policy), true);

  // Reject markup in welcome text and active URI schemes in CTA links
  assert.equal(normalizeFirstExperience({ welcome: { mode: 'custom', title: '<b>Hello</b>' } }).ok, false);
  assert.equal(normalizeFirstExperience({
    welcome: { mode: 'custom', title: 'Hello', ctaLabel: 'Click', ctaHref: 'javascript:alert(1)' },
  }).ok, false);
  assert.equal(normalizeFirstExperience({ featuredTools: { mode: 'custom', items: [] } }).ok, false);
  assert.equal(normalizeFirstExperience({ theme: { mode: 'default' } }).ok, false);

  // firstPiece validation and stripping on non-custom modes
  const pieceOff = normalizeFirstExperience({ firstPiece: { mode: 'off', toolId: 'design', templateId: 'hero_1' } });
  assert.equal(pieceOff.ok, true);
  if (pieceOff.ok) {
    assert.deepEqual(pieceOff.policy.firstPiece, { mode: 'off' });
    assert.equal(hasFirstExperienceOpinion(pieceOff.policy), true);
    assert.deepEqual(firstExperienceExport(pieceOff.policy), { firstPiece: { mode: 'off' } });
  }
  const pieceDefault = normalizeFirstExperience({ firstPiece: { mode: 'default', toolId: 'design' } });
  assert.equal(pieceDefault.ok, true);
  if (pieceDefault.ok) {
    assert.deepEqual(pieceDefault.policy.firstPiece, { mode: 'default' });
    assert.equal(hasFirstExperienceOpinion(pieceDefault.policy), false);
    assert.equal(firstExperienceExport(pieceDefault.policy), undefined);
  }
  const pieceCustom = normalizeFirstExperience({ firstPiece: { mode: 'custom', toolId: 'design', templateId: 'social_card-1' } });
  assert.equal(pieceCustom.ok, true);
  if (pieceCustom.ok) {
    assert.deepEqual(pieceCustom.policy.firstPiece, { mode: 'custom', toolId: 'design', templateId: 'social_card-1' });
  }
  assert.equal(normalizeFirstExperience({ firstPiece: { mode: 'always' } }).ok, false);
  assert.equal(normalizeFirstExperience({ firstPiece: { mode: 'custom' } }).ok, false);
  assert.equal(normalizeFirstExperience({ firstPiece: { mode: 'custom', toolId: 'Bad_Slug' } }).ok, false);
  assert.equal(normalizeFirstExperience({ firstPiece: { mode: 'custom', toolId: 'a'.repeat(65) } }).ok, false);
  assert.equal(normalizeFirstExperience({ firstPiece: { mode: 'custom', toolId: 'design', templateId: 'BAD TEMPLATE' } }).ok, false);
  assert.equal(normalizeFirstExperience({ firstPiece: { mode: 'custom', toolId: 'design', templateId: 't'.repeat(65) } }).ok, false);
});

test('assembleOrgConfig omits firstExperience at defaults, filters hidden tools, and bumps policyVersion on change', () => {
  const baseline = assembleOrgConfig({
    config: CONFIG,
    user: member(),
    overlays: new Map(),
    inboxUnread: 0,
  });
  assert.equal(baseline.firstExperience, undefined);

  const parsed = normalizeFirstExperience({
    theme: { mode: 'default', value: 'dark' },
    defaultView: { mode: 'default', value: 'assets' },
    featuredTools: { mode: 'custom', items: ['secret-tool', 'design', 'card'] },
    featuredUtilities: { mode: 'custom', items: ['view:verify', 'secret-util', 'jump'] },
    welcome: { mode: 'custom', title: 'Welcome aboard' },
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const overlays = new Map<string, ToolOverlay>([
    ['secret-tool', { toolId: 'secret-tool', version: 1, visibility: { groups: ['exec'] } }],
    ['secret-util', { toolId: 'secret-util', version: 1, visibility: { groups: ['exec'] } }],
  ]);
  const baselineWithOverlays = assembleOrgConfig({
    config: CONFIG,
    user: member(),
    overlays,
    inboxUnread: 0,
  });
  const projected = assembleOrgConfig({
    config: CONFIG,
    user: member(),
    overlays,
    firstExperience: parsed.policy,
    inboxUnread: 0,
  });

  assert.notEqual(projected.policyVersion, baselineWithOverlays.policyVersion, 'saving firstExperience busts ETag');
  assert.deepEqual(projected.firstExperience, {
    theme: { mode: 'default', value: 'dark' },
    defaultView: { mode: 'default', value: 'assets' },
    featuredTools: { mode: 'custom', items: ['design', 'card'] },
    featuredUtilities: { mode: 'custom', items: ['view:verify', 'jump'] },
    welcome: { mode: 'custom', title: 'Welcome aboard' },
  });

  // Partner-programme callers keep their published home shelf; only theme applies.
  const partnerCfg = assembleOrgConfig({
    config: CONFIG,
    user: member(['partner', 'programme-resellers']),
    overlays,
    firstExperience: parsed.policy,
    inboxUnread: 0,
  });
  assert.deepEqual(partnerCfg.firstExperience, {
    theme: { mode: 'default', value: 'dark' },
  });

  // firstPiece projection: visible custom tool projects, hidden custom tool falls back to omitting firstPiece, programmeScoped omits firstPiece
  const visiblePiece = normalizeFirstExperience({ firstPiece: { mode: 'custom', toolId: 'design', templateId: 'welcome_1' } });
  assert.equal(visiblePiece.ok, true);
  if (visiblePiece.ok) {
    assert.deepEqual(
      assembleOrgConfig({ config: CONFIG, user: member(), overlays, firstExperience: visiblePiece.policy, inboxUnread: 0 }).firstExperience,
      { firstPiece: { mode: 'custom', toolId: 'design', templateId: 'welcome_1' } },
    );
    assert.equal(
      assembleOrgConfig({ config: CONFIG, user: member(['partner', 'programme-resellers']), overlays, firstExperience: visiblePiece.policy, inboxUnread: 0 }).firstExperience,
      undefined,
    );
  }
  const hiddenPiece = normalizeFirstExperience({ firstPiece: { mode: 'custom', toolId: 'secret-tool', templateId: 'secret_tpl' } });
  assert.equal(hiddenPiece.ok, true);
  if (hiddenPiece.ok) {
    assert.equal(
      assembleOrgConfig({ config: CONFIG, user: member(), overlays, firstExperience: hiddenPiece.policy, inboxUnread: 0 }).firstExperience,
      undefined,
      'hidden custom tool falls back to default rather than exposing a hidden tool ID',
    );
  }
  const offPiece = normalizeFirstExperience({ firstPiece: { mode: 'off' } });
  assert.equal(offPiece.ok, true);
  if (offPiece.ok) {
    assert.deepEqual(
      assembleOrgConfig({ config: CONFIG, user: member(), overlays, firstExperience: offPiece.policy, inboxUnread: 0 }).firstExperience,
      { firstPiece: { mode: 'off' } },
    );
  }
});

test('ConfigDocument exports, validates, diffs, applies and prunes firstExperience without altering default hashes', async () => {
  const emptyStore = createMemoryStore();
  const emptyDoc = await buildConfigDocument(emptyStore);
  assert.equal('firstExperience' in emptyDoc, false);
  const emptyHash = canonicalHash(emptyDoc);

  const rawWithFe = {
    ...emptyDoc,
    firstExperience: {
      theme: { mode: 'locked', value: 'brand' },
      featuredTools: { mode: 'none' },
      welcome: { mode: 'none' },
      firstPiece: { mode: 'custom', toolId: 'design', templateId: 'starter_card' },
    },
  };
  const validated = validateConfigDocument(rawWithFe);
  assert.equal('doc' in validated, true);
  if (!('doc' in validated)) return;

  const diffCreate = diffConfigDocument(emptyDoc, validated.doc, { prune: false }, new Set());
  assert.deepEqual(requiredActions(diffCreate), { actions: ['policy.edit'], ownerOnly: false });
  await commitConfigApply(emptyStore, diffCreate, 'admin-1');

  const stored = await emptyStore.getFirstExperience();
  assert.equal(stored?.theme.mode, 'locked');
  assert.equal(stored?.theme.value, 'brand');
  assert.equal(stored?.featuredTools.mode, 'none');
  assert.equal(stored?.welcome.mode, 'none');
  assert.deepEqual(stored?.firstPiece, { mode: 'custom', toolId: 'design', templateId: 'starter_card' });

  // Prune back to empty document restores exact original canonical hash
  const exportedAfter = await buildConfigDocument(emptyStore);
  const diffPrune = diffConfigDocument(exportedAfter, emptyDoc, { prune: true }, new Set());
  await commitConfigApply(emptyStore, diffPrune, 'admin-1');
  assert.equal(await emptyStore.getFirstExperience(), null);
  assert.equal(canonicalHash(await buildConfigDocument(emptyStore)), emptyHash);
});

test('Console First-use experience view edits and saves theme, welcome notice and ordered shelves', async () => {
  const dom = new JSDOM('<!doctype html><html><body><main id="app"></main></body></html>', { url: 'https://work.test/admin#/first-use' });
  const doc = dom.window.document;
  const main = doc.getElementById('app')!;

  function el(tag: string, attrs: Record<string, unknown> = {}, ...kids: unknown[]) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined) continue;
      if (k.startsWith('on') && typeof v === 'function') (node as unknown as Record<string, unknown>)[k] = v;
      else node.setAttribute(k, String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(typeof kid === 'object' ? kid : doc.createTextNode(String(kid)));
    }
    return node;
  }

  let savedBody: Record<string, unknown> | null = null;
  let toasted = '';
  const api = async (path: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
    assert.equal(path, '/api/v1/policy/first-experience');
    if (opts?.method === 'PUT') {
      savedBody = opts.body ?? null;
      const norm = normalizeFirstExperience(savedBody);
      assert.equal(norm.ok, true);
      return { policy: norm.ok ? norm.policy : DEFAULT_FIRST_EXPERIENCE, catalogTools: [], utilityItems: [] };
    }
    return {
      policy: DEFAULT_FIRST_EXPERIENCE,
      catalogTools: [
        { id: 'design', name: 'Design', category: 'everyone', description: 'Free canvas', packFeaturedOrder: 1 },
        { id: 'qr', name: 'QR Code', category: 'everyone', description: 'QR generator', packFeaturedOrder: 2 },
        { id: 'card', name: 'Card', category: 'everyone', description: 'Cards' },
      ],
      utilityItems: [
        { id: 'view:verify', name: 'Verify & Inspect', kind: 'view', description: 'Verify' },
        { id: 'jump', name: 'Jump', kind: 'tool', description: 'Short links' },
      ],
      instanceHomeView: null,
    };
  };

  try {
    await renderFirstExperienceView(main, { el, api, toast: (m: string) => { toasted = m; }, canEdit: true });

    type Ctl = { value: string; disabled: boolean; dispatchEvent(ev: unknown): void; click(): void; onclick?: () => Promise<void> };
    // Lock theme to Brand
    const themePolicy = doc.querySelector('select[aria-label="Theme policy"]') as Ctl;
    themePolicy.value = 'locked';
    themePolicy.dispatchEvent(new dom.window.Event('change'));
    const themeVal = doc.querySelector('select[aria-label="Chosen theme"]') as Ctl;
    themeVal.value = 'brand';
    themeVal.dispatchEvent(new dom.window.Event('change'));

    // Set Custom welcome notice
    const welcomeMode = doc.querySelector('select[aria-label="Welcome notice mode"]') as Ctl;
    welcomeMode.value = 'custom';
    welcomeMode.dispatchEvent(new dom.window.Event('change'));
    const headingIn = doc.querySelector('input[placeholder="Welcome to Acme Brand Studio"]') as Ctl;
    headingIn.value = 'Welcome to SUSE Studio';
    headingIn.dispatchEvent(new dom.window.Event('input'));

    // Custom featured tools (auto-seeds ['design', 'qr'] from packFeaturedOrder, then move QR up to #1)
    const toolsMode = doc.querySelector('select[aria-label="Featured tools mode"]') as Ctl;
    toolsMode.value = 'custom';
    toolsMode.dispatchEvent(new dom.window.Event('change'));
    const moveQrUp = doc.querySelector('button[aria-label="Move QR Code up"]') as Ctl;
    moveQrUp.click();

    // Save
    const saveBtn = [...doc.querySelectorAll('button')].find((b: { textContent: string }) => b.textContent === 'Save changes') as Ctl;
    assert.equal(saveBtn.disabled, false);
    await saveBtn.onclick!();

    assert.equal(toasted, 'Saved first-use experience');
    assert.deepEqual(savedBody, {
      theme: { mode: 'locked', value: 'brand' },
      defaultView: { mode: 'user' },
      featuredTools: { mode: 'custom', items: ['qr', 'design'] },
      featuredUtilities: { mode: 'default' },
      welcome: { mode: 'custom', title: 'Welcome to SUSE Studio' },
      firstPiece: { mode: 'default' },
    });

    // Configure First-minute starter tile to Custom tool & template and save
    const firstPieceMode = doc.querySelector('select[aria-label="First-minute starter tile"]') as Ctl;
    firstPieceMode.value = 'custom';
    firstPieceMode.dispatchEvent(new dom.window.Event('change'));
    const starterTool = doc.querySelector('input[aria-label="Starter tool slug"]') as Ctl;
    starterTool.value = 'design';
    starterTool.dispatchEvent(new dom.window.Event('input'));
    const starterTemplate = doc.querySelector('input[aria-label="Starter template slug"]') as Ctl;
    starterTemplate.value = 'intro_card';
    starterTemplate.dispatchEvent(new dom.window.Event('input'));
    assert.equal(saveBtn.disabled, false);
    await saveBtn.onclick!();
    assert.deepEqual((savedBody as Record<string, unknown> | null)?.firstPiece, { mode: 'custom', toolId: 'design', templateId: 'intro_card' });
  } finally {
    dom.window.close();
  }
});
