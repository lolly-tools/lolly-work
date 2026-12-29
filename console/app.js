/**
 * lolly-work admin console — no-build ES module (served by the server itself,
 * zero external assets). Every API call is auth-enforced server-side; this
 * shell renders honestly whatever the caller is entitled to.
 *
 * Charts follow the dataviz method: validated categorical slots (series-1..3),
 * 2px lines, ≤16px bars with 4px rounded data-ends, hairline grid, text in
 * text tokens (never series colors), hover tooltips, and a table view under
 * every chart (the contrast-relief obligation for light-mode aqua).
 */

import { renderHomeTasksView } from './home-tasks.js';
import { mountPartnerContainment } from './partner-containment.js';
import { defaultActionRegistry, resolveActionHref } from './action-directory.js';
import { registerOperatorConfidence, renderReadinessSetupPanel } from './operator-confidence.js';
import { setupView, tokensView } from './setup.js';
import { createChainEditor } from './chains.js';
import { renderFirstExperienceView } from './first-experience.js';
import { renderSupportDeskView } from './support-desk.js';
import { renderWork } from './work-rendering.js';
import { registerBrandedServices } from './branded-services.js';
import { SPOTLIGHT_DOC_ENTRIES } from './docs-links.js';
import { installSpatialFocusNav, mountConsoleSpotlight } from './spotlight.js';
import { $app, CHANNEL_NAMES, announce, api, applyDocsBase, channelAverages, channelName, el, flashCopied, fmt, keyWords, resolveDocHref, resultsLine, roleLabel, scrollIntoViewMotionSafe, svgIcon, toast, when } from './app/page.js';
import { dataTable, field, headingWithTip, loadingCard } from './app/table.js';
import { tile } from './app/charts.js';
import { actProjectObj, actSessionObj, actToolObj, viewActivity, viewOverview } from './app/overview.js';
import { endPartnershipCard, tokenLimits } from './app/agent-tokens.js';
import { activeAccountInspector, activeToolPolicyEditor, renderedRouteHash, setActiveToolPolicyEditor, setRenderedRouteHash, viewTools } from './app/tools.js';
import { LEGACY_INSTANCE_VIEWS, SETTINGS_ROUTES, SETTINGS_SECTIONS, consoleRoute, strictAccessContext, taskHomeEnabled, viewAgents, viewDesignSystem, viewInstance, viewLimits } from './app/agents.js';
import { viewBrandPages, viewProviders } from './app/brand-pages.js';
import { viewFeatureFlags, viewFleet, viewInjectables, viewLinks, viewPlacements, viewRooms } from './app/content.js';
import { releaseSubmissionFiles, viewCatalog } from './app/catalog.js';
import { viewApprovals, viewAudit, viewMessages } from './app/approvals.js';
import { renderProjectDetail, viewContractors, viewProjects } from './app/projects.js';
import { viewUsers } from './app/users.js';
import { viewProgrammes } from './app/programmes.js';
import { viewGrants, viewPreview } from './app/grants.js';
import { applyBrandChrome, applyPackTheme, brandLogos, setIdpDisplayName } from './app/theme-tokens.js';

// ── docs & provenance glyph ──────────────────────────────────────────────────
const IMPRINT_GLYPH = () => el('svg:svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', width: 13, height: 13 },
  el('path:svg', { d: 'M12 3l7 4v5c0 4-3 6.5-7 8-4-1.5-7-4-7-8V7z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linejoin': 'round' }),
  el('path:svg', { d: 'M9 12l2 2 4-4', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));

async function viewDocs(_main, params) {
  location.replace(resolveDocHref(params?.get?.('doc') || '', params?.get?.('anchor') || ''));
}

// ── shell & routing ─────────────────────────────────────────────────────────
// Inline lucide-style nav glyphs (24×24, stroke=currentColor) — no external
// assets, per the air-gap rule; each is the `d`/shapes of one lucide icon.
const NAV_ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/><path d="M9 20v-6h6v6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  agents: '<rect x="5" y="6" width="14" height="14" rx="4"/><path d="M12 2v4M2 12h3M19 12h3M9 15h6"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/>',
  export: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  overview: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  instance: '<path d="M13 2 3 14h7l-1 8 10-12h-7l1-8z"/>',
  design: '<rect x="3" y="3" width="8" height="8" rx="1.2"/><rect x="13" y="3" width="8" height="8" rx="1.2"/><rect x="3" y="13" width="8" height="8" rx="1.2"/><circle cx="17" cy="17" r="4"/>',
  fleet: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
  rooms: '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1"/>',
  placements: '<path d="M12 21s-6-5.6-6-10a6 6 0 0 1 12 0c0 4.4-6 10-6 10z"/><circle cx="12" cy="11" r="2"/>',
  links: '<path d="M9 15l6-6"/><path d="M11 6l1-1a4 4 0 0 1 6 6l-1 1"/><path d="M13 18l-1 1a4 4 0 0 1-6-6l1-1"/>',
  catalog: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  providers: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/>',
  tools: '<line x1="21" y1="4" x2="14" y2="4"/><line x1="10" y1="4" x2="3" y2="4"/><line x1="21" y1="12" x2="12" y2="12"/><line x1="8" y1="12" x2="3" y2="12"/><line x1="21" y1="20" x2="16" y2="20"/><line x1="12" y1="20" x2="3" y2="20"/><line x1="14" y1="2" x2="14" y2="6"/><line x1="8" y1="10" x2="8" y2="14"/><line x1="16" y1="18" x2="16" y2="22"/>',
  projects: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/>',
  campaigns: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01"/>',
  approvals: '<path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76z"/><path d="m9 12 2 2 4-4"/>',
  messages: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
  support: '<circle cx="12" cy="12" r="9"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  audit: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  contractors: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/>',
  programmes: '<path d="M11 17l-1.5 1.5a2.12 2.12 0 0 1-3-3L12 10"/><path d="M13 7l1.5-1.5a2.12 2.12 0 0 1 3 3L12 14"/><path d="M8 12l4 4"/><path d="M3 21l3-3"/><path d="M21 3l-3 3"/>',
  grants: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  preview: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  flags: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/>',
  'first-use': '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>',
  brandPages: '<path d="M4 4h16v16H4z"/><path d="M4 9h16"/><path d="M9 14h6"/><path d="M9 17h3"/>',
  injectables: '<path d="M12 2v20"/><path d="M2 12h20"/><path d="M12 2l3 3-3 3-3-3z"/><circle cx="12" cy="12" r="2.5"/>',
  limits: '<path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
  docs: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M8 7h8"/><path d="M8 11h6"/>',
};
export function navIcon(id) {
  return svgIcon(NAV_ICONS[{ 'work-rendering': 'campaigns', setup: 'instance', tokens: 'grants', chains: 'approvals', 'brand-pages': 'brandPages', recovery: 'audit', health: 'activity', diagnostics: 'audit' }[id] ?? id] ?? '');
}

// ── verify (client-side C2PA) ─────────────────────────────────────────────────
// The reader checks a credential HERE, in their own browser, against the exact
// bytes — the deployment never marks its own homework. The verifier is the
// vendored engine's pure-TS C2PA stack, bundled to /admin/verify.js (no WASM, no
// network, no external assets) and loaded on demand so the console's main path
// stays no-build. Reached from a shot's "Check it yourself" (#/verify?src=…) or
// by dropping any signed file.
let verifyLibP = null;
function loadVerifyLib() {
  if (globalThis.__lollyVerify) return Promise.resolve(globalThis.__lollyVerify);
  if (!verifyLibP) {
    verifyLibP = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = '/admin/verify.js';
      s.onload = () => res(globalThis.__lollyVerify);
      s.onerror = () => rej(new Error('could not load the verifier'));
      document.head.appendChild(s);
    });
  }
  return verifyLibP;
}

const CHECK_COPY = {
  'claimSignature.validated': 'Signature verified against the signing key',
  'claimSignature.insideValidity': 'Signed within the certificate’s validity window',
  'assertion.dataHash.match': 'File bytes match the credential, so nothing changed after signing',
  'assertion.hashedURI.match': 'Every assertion matches its recorded hash',
  'signingCredential.untrusted': 'Signer is self-signed, so it is not in your trust list',
  'signingCredential.trusted': 'Signer chains to a trusted root',
  'signingCredential.expired': 'Signing certificate has expired',
};
const humanCheck = (code) => CHECK_COPY[code] ?? code.replace(/\./g, ' · ');

function verifyCard(report, verdict, name) {
  const tone = verdict?.tone ?? (report.state === 'valid' ? 'good' : report.state === 'invalid' ? 'bad' : 'warn');
  const hero = report.state === 'none' ? 'No Content Credential in this file'
    : report.state === 'invalid' ? 'Not valid. The file changed after it was signed'
    : report.trusted ? 'Valid, and signed by someone you trust' : 'Valid. Nothing has changed since it was signed';
  const signer = report.signer?.organization || report.signer?.commonName;
  const whenIso = report.environment?.date || report.history?.[0]?.when;
  const gi = report.claim?.generatorInfo;
  const gen = gi?.name ? `${gi.name} ${gi.version ?? ''}`.trim() : report.claim?.claimGenerator;
  const rows = [];
  if (signer) rows.push(['Signed by', signer + (report.trusted ? '' : ' (self-signed, so not in your trust list)')]);
  if (whenIso) rows.push(['Signed', when(whenIso)]);
  if (gen) rows.push(['Made with', gen]);
  if (report.environment?.tool) rows.push(['Captured', `${report.environment.tool}${report.environment.surface ? ` · ${report.environment.surface}` : ''}`]);
  if (report.environment?.dimensions) rows.push(['Dimensions', report.environment.dimensions]);
  // Collapse repeats (e.g. one hashedURI check per assertion) to one line each,
  // keeping the worst outcome so a single failure is never hidden by a passing twin.
  const seen = new Map();
  for (const c of report.checks ?? []) {
    const prev = seen.get(c.code);
    if (!prev || (prev.ok && !c.ok)) seen.set(c.code, c);
  }
  const checks = [...seen.values()].map((c) =>
    el('li', { class: `vchk ${c.ok ? 'ok' : (String(c.code).includes('untrusted') ? 'note' : 'bad')}` },
      el('span', { class: 'vchk-dot', 'aria-hidden': 'true' }), humanCheck(c.code)));
  return el('div', { class: 'card verify-card' },
    el('div', { class: `verify-hero tone-${tone}` }, IMPRINT_GLYPH(), el('strong', {}, hero), name ? el('span', { class: 'muted' }, name) : null),
    rows.length ? el('dl', { class: 'verify-facts' }, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])) : null,
    checks.length ? el('div', {}, el('h3', {}, 'What was checked'), el('ul', { class: 'verify-checks' }, ...checks)) : null,
    el('p', { class: 'muted', style: 'margin-top:10px;font-size:12px' },
      'Checked on your device. The file never left this browser.'));
}

async function viewVerify(main, params) {
  main.replaceChildren(
    headingWithTip('h1', 'Verify a Content Credential', 'Your browser checks the file’s own bytes. Drop a signed SVG, PNG, JPG or PDF below.'));
  const host = el('div', {});
  const input = el('input', { type: 'file', accept: '.svg,.png,.jpg,.jpeg,.pdf', style: 'display:none',
    onchange: (e) => { const f = e.target.files?.[0]; if (f) verifyFile(f); } });
  const drop = el('label', { class: 'verify-drop', tabindex: '0' }, IMPRINT_GLYPH(),
    el('span', {}, 'Drop a signed file here, or click to choose'), input);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('is-drag'); const f = e.dataTransfer?.files?.[0]; if (f) verifyFile(f); });
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  main.append(drop, host);

  async function verifyFile(file) { await verifyBytes(new Uint8Array(await file.arrayBuffer()), file.name); }
  async function verifyBytes(bytes, name) {
    host.replaceChildren(el('p', { class: 'muted flush' }, 'Verifying on your device…'));
    try {
      const lib = await loadVerifyLib();
      const report = await lib.verifyC2pa(bytes, { trustAnchors: lib.c2paTrustAnchors() });
      const verdict = lib.resolveVerdict ? lib.resolveVerdict(report) : null;
      host.replaceChildren(verifyCard(report, verdict, name));
    } catch (e) {
      host.replaceChildren(el('p', { class: 'empty' }, `Couldn’t verify: ${e.message}`));
    }
  }
  const src = params?.get?.('src');
  if (src) {
    try {
      const r = await fetch(src, { credentials: 'same-origin' });
      if (r.ok) await verifyBytes(new Uint8Array(await r.arrayBuffer()), src.split('/').pop());
      else host.replaceChildren(el('p', { class: 'empty' }, 'That file could not be fetched to verify.'));
    } catch { /* leave the dropzone */ }
  }
}



async function viewCampaigns(main, params) {
  let selectedCampaignId = params?.get?.('campaignId') ?? '';
  let selectedChannel = params?.get?.('channel') ?? '';
  let selectedStatus = params?.get?.('status') ?? '';
  let mintedFeed = null;

  const statusToneClass = (status) => {
    if (status === 'published' || status === 'approved') return 'status live';
    if (status === 'scheduled' || status === 'in-review' || status === 'ready') return 'status review';
    if (status === 'expired' || status === 'needs-fix') return 'status expired';
    if (status === 'withdrawn') return 'status revoked';
    return 'status';
  };

  const approvalLabel = (state) => {
    if (state === 'approved') return 'Approved slice';
    if (state === 'pending') return 'Pending approval';
    if (state === 'stale') return 'Stale approval';
    if (state === 'rejected') return 'Rejected';
    if (state === 'withdrawn') return 'Withdrawn';
    return 'No slice review';
  };

  const formatDayLabel = (dayKey) => {
    if (dayKey === 'unscheduled') return 'Unscheduled slots';
    const d = new Date(`${dayKey}T00:00:00Z`);
    if (!Number.isFinite(d.getTime())) return dayKey;
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  };

  const host = el('div');
  main.append(
    headingWithTip('h1', 'Campaigns', 'Content calendar slots, slice approvals, live calendar feeds, and scheduled social publishing.'),
    host,
  );

  async function refreshCalendar() {
    const q = new URLSearchParams();
    if (selectedCampaignId) q.set('campaignId', selectedCampaignId);
    if (selectedChannel) q.set('channel', selectedChannel);
    if (selectedStatus) q.set('status', selectedStatus);
    const qs = q.toString();
    const data = await api(`/api/v1/campaigns/calendar${qs ? `?${qs}` : ''}`);
    const campaigns = Array.isArray(data?.campaigns) ? data.campaigns : [];
    const items = Array.isArray(data?.items) ? data.items : [];

    const campaignSelect = el('select', {
      'aria-label': 'Filter by campaign',
      onchange: (e) => {
        selectedCampaignId = e.target.value;
        mintedFeed = null;
        void refreshCalendar();
      },
    },
      el('option', { value: '' }, 'All campaigns'),
      ...campaigns.map((c) => el('option', { value: c.id, selected: c.id === selectedCampaignId ? 'selected' : null }, c.name)));

    const channelOptions = Object.keys(CHANNEL_NAMES);
    const channelSelect = el('select', {
      'aria-label': 'Filter by channel',
      onchange: (e) => {
        selectedChannel = e.target.value;
        void refreshCalendar();
      },
    },
      el('option', { value: '' }, 'All channels'),
      ...channelOptions.map((ch) => el('option', { value: ch, selected: ch === selectedChannel ? 'selected' : null }, channelName(ch))));

    const statusOptions = ['planned', 'ready', 'in-review', 'approved', 'scheduled', 'published', 'needs-fix', 'expired', 'withdrawn'];
    const statusSelect = el('select', {
      'aria-label': 'Filter by status',
      onchange: (e) => {
        selectedStatus = e.target.value;
        void refreshCalendar();
      },
    },
      el('option', { value: '' }, 'All statuses'),
      ...statusOptions.map((st) => el('option', { value: st, selected: st === selectedStatus ? 'selected' : null }, keyWords(st))));

    let dispatchBtn = null;
    if (canAction('delivery.create')) {
      dispatchBtn = el('button', {
        type: 'button',
        class: 'primary',
        onclick: async () => {
          dispatchBtn.disabled = true;
          try {
            const out = await api('/api/v1/deliveries/dispatch-due', { method: 'POST', body: {} });
            toast(`Dispatched ${out?.delivered ?? 0} of ${out?.checked ?? 0} due deliveries`);
            await refreshCalendar();
          } catch (err) {
            toast(err.message || 'Could not dispatch due deliveries');
            dispatchBtn.disabled = false;
          }
        },
      }, 'Dispatch due');
    }

    const hasActiveFilter = Boolean(selectedCampaignId || selectedChannel || selectedStatus);
    const clearFilters = () => {
      selectedCampaignId = '';
      selectedChannel = '';
      selectedStatus = '';
      mintedFeed = null;
      void refreshCalendar();
    };
    const clearFilterBtn = hasActiveFilter
      ? el('button', { type: 'button', class: 'btn', onclick: clearFilters }, 'Clear filters')
      : null;

    const toolbar = el('div', { class: 'cal-toolbar' },
      campaignSelect,
      channelSelect,
      statusSelect,
      clearFilterBtn,
      el('span', { class: 'cal-spacer' }),
      dispatchBtn);

    const readyCount = items.filter((s) => ['scheduled', 'ready', 'approved'].includes(s.scheduleStatus)).length;
    const attentionCount = items.filter((s) => ['in-review', 'needs-fix', 'expired'].includes(s.scheduleStatus) || s.approvalState === 'pending' || s.approvalState === 'stale').length;
    const publishedCount = items.filter((s) => s.scheduleStatus === 'published').length;
    const summaryTiles = campaigns.length ? el('div', { class: 'grid tiles' },
      tile('Calendar slots', fmt(items.length)),
      tile('Scheduled & ready', fmt(readyCount)),
      tile('In review / attention', fmt(attentionCount)),
      tile('Published', fmt(publishedCount)),
    ) : null;

    const feedCampaignId = selectedCampaignId || campaigns[0]?.id || '';
    const activeFeedCampaign = campaigns.find((c) => c.id === feedCampaignId) ?? null;
    let feedCard = null;
    if (activeFeedCampaign) {
      const mintToken = async (rotate) => {
        try {
          const out = await api(`/api/v1/campaigns/${encodeURIComponent(activeFeedCampaign.id)}/calendar-token`, {
            method: 'POST',
            body: { rotate },
          });
          mintedFeed = out;
          toast(rotate ? 'Calendar feed token rotated' : 'Calendar feed link ready');
          await refreshCalendar();
        } catch (err) {
          toast(err.message || 'Could not generate calendar feed link');
        }
      };

      const feedInput = mintedFeed?.url
        ? el('input', { type: 'text', readonly: 'readonly', value: mintedFeed.url, 'aria-label': 'Calendar subscription URL' })
        : null;
      const copyBtn = mintedFeed?.url
        ? el('button', {
            type: 'button',
            onclick: async () => {
              try {
                await navigator.clipboard.writeText(mintedFeed.url);
                flashCopied(copyBtn, 'Copy URL', 'Copied \u2713');
                toast('Calendar feed URL copied');
              } catch {
                feedInput?.select?.();
              }
            },
          }, 'Copy URL')
        : null;

      feedCard = el('section', { class: 'cal-feed', 'aria-label': 'Calendar feed subscription' },
        el('div', { class: 'appr-head' },
          el('div', { class: 'appr-headmain' },
            el('div', { class: 'appr-title' }, `Live .ics feed: ${activeFeedCampaign.name}`)),
          el('div', { class: 'chips' },
            el('button', { type: 'button', onclick: () => void mintToken(false) }, 'Get .ics link'),
            mintedFeed ? el('button', { type: 'button', onclick: () => void mintToken(true) }, 'Rotate token') : null)),
        mintedFeed?.url ? el('div', { class: 'cal-feed-box' }, feedInput, copyBtn) : null);
    }

    if (!items.length) {
      host.replaceChildren(...[
        summaryTiles,
        toolbar,
        feedCard,
        el('div', { class: 'card' },
          el('p', { class: 'empty' }, campaigns.length
            ? 'No calendar slots match the selected filters.'
            : 'No campaigns have been synced yet. Sync a content calendar from Lolly or create a campaign through the API.'),
          hasActiveFilter ? el('p', {}, el('button', { type: 'button', class: 'btn', onclick: clearFilters }, 'Show all slots')) : null),
      ].filter(Boolean));
      return;
    }

    const groups = new Map();
    for (const slot of items) {
      const anchor = slot.publishAt || slot.targetAt || '';
      const dayKey = anchor && anchor.length >= 10 ? anchor.slice(0, 10) : 'unscheduled';
      if (!groups.has(dayKey)) groups.set(dayKey, []);
      groups.get(dayKey).push(slot);
    }

    const daySections = [...groups.entries()].map(([dayKey, daySlots]) =>
      el('section', { class: 'cal-day-group' },
        el('h2', { class: 'cal-day-head' }, formatDayLabel(dayKey)),
        el('div', { class: 'cal-slot-list' },
          ...daySlots.map((slot) => {
            const ed = slot.editorial || {};
            const channelBadge = el('span', { class: 'chip' }, channelName(slot.channel));
            const totals = resultsLine(slot.results);
            const statusBadge = el('span', { class: statusToneClass(slot.scheduleStatus) }, keyWords(slot.scheduleStatus || 'planned'));
            const approvalBadge = el('span', { class: 'chip' }, approvalLabel(slot.approvalState));
            const copyText = ed.postCopy || '';
            const tagsText = Array.isArray(ed.hashtags) && ed.hashtags.length ? ed.hashtags.join(' ') : '';
            return el('article', { class: 'appr-card' },
              el('div', { class: 'appr-head' },
                el('div', { class: 'appr-headmain' },
                  el('div', { class: 'appr-title' }, slot.title || slot.cellKey),
                  el('div', { class: 'cal-slot-meta' },
                    el('span', {}, slot.campaignName || slot.campaignId),
                    '·',
                    el('span', { class: 'mono' }, `${slot.toolId}.${slot.format}`),
                    slot.publishAt ? el('span', {}, `· Publish ${when(slot.publishAt)}${slot.timezone ? ` (${slot.timezone})` : ''}`) : null,
                    slot.embargoUntil ? el('span', {}, `· Embargo until ${when(slot.embargoUntil)}`) : null,
                    slot.destinationId ? el('span', {}, `· Target ${slot.destinationId}`) : null,
                    slot.assignee ? el('span', {}, `· Assignee ${slot.assignee}`) : null)),
                el('div', { class: 'chips' }, channelBadge, statusBadge, approvalBadge)),
              copyText ? el('p', { class: 'cal-copy-preview' }, copyText) : null,
              tagsText ? el('p', { class: 'muted cal-hashtags' }, tagsText) : null,
              (totals || ed.utmUrl || slot.publishedUrl)
                ? el('div', { class: 'cal-slot-links' },
                    totals ? el('span', { class: 'cal-results', title: `Updated ${when(slot.results.checkedAt)}` }, totals) : null,
                    ed.utmUrl ? el('a', { href: ed.utmUrl, target: '_blank', rel: 'noopener noreferrer' }, ed.ctaLabel ? `${ed.ctaLabel} ↗` : 'Campaign link ↗') : null,
                    slot.publishedUrl ? el('a', { href: slot.publishedUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Published post ↗') : null)
                : null);
          }))));

    const averages = channelAverages(items);
    const comparison = averages.length > 1 ? el('section', { class: 'cal-compare' },
      el('h2', { class: 'cal-day-head' }, 'Average per post'),
      el('table', { class: 'cal-compare-table' },
        el('thead', {}, el('tr', {}, ...['Channel', 'Posts', 'Views', 'Interactions'].map((name) => el('th', { scope: 'col' }, name)))),
        el('tbody', {}, ...averages.map((row) => el('tr', {},
          el('th', { scope: 'row' }, channelName(row.channel)),
          el('td', {}, fmt(row.posts)),
          el('td', {}, row.views === null ? el('span', { 'aria-label': 'Not reported' }, '–') : fmt(row.views)),
          el('td', {}, fmt(row.interactions))))))) : null;

    host.replaceChildren(...[summaryTiles, toolbar, comparison, feedCard, ...daySections].filter(Boolean));
  }

  await refreshCalendar();
}

async function viewHome(main, params) {
  if (typeof renderHomeTasksView !== 'function') {
    await viewOverview(main);
    return;
  }
  await renderHomeTasksView(main, params, {
    partnerReview: (host, scope) => mountPartnerContainment(host, scope, { el, api, exitCard: endPartnershipCard }),
    el,
    api,
    session,
    canView: (id) => session?.console?.views?.[id] === true,
    canAction: (action) => Array.isArray(session?.console?.actions) && session.console.actions.includes(action),
    instanceName,
    navIcon,
    openSpotlight,
    navigate: (href) => {
      if (/^(?:https?:\/\/|\/)/.test(href)) { location.href = href; return; }
      location.hash = href;
    },
    lollyHref,
    when,
    announce,
    toast,
    registry: typeof defaultActionRegistry === 'object' ? defaultActionRegistry : undefined,
    win: window,
  });
}

export const VIEWS = {
  home: { title: 'Home', render: viewHome },
  setup: { title: 'Server setup', render: async main => {
    if (typeof renderReadinessSetupPanel === 'function') {
      const readiness = await renderReadinessSetupPanel(main, { el, api, toast });
      if (readiness.skipped && readiness.data?.reason === 'delegated-task') return;
      if (readiness.skipped) {
        const advanced = el('details', { class: 'card oc-advanced-setup' },
          el('summary', {}, el('span', { class: 'section-h' }, 'Advanced deployment configuration'), el('span', { class: 'muted' }, 'Optional')));
        const host = el('div', { class: 'stack' });
        advanced.append(host);
        main.append(advanced);
        let mounted = false;
        advanced.addEventListener('toggle', async () => {
          if (!advanced.open || mounted) return;
          mounted = true;
          const editor = await setupView(host, { el, field, api });
          if (main.isConnected) setActiveToolPolicyEditor(editor); else editor.dispose();
        });
        return;
      }
    }
    const editor = await setupView(main, { el, field, api });
    if (main.isConnected) setActiveToolPolicyEditor(editor); else editor.dispose();
  } },
  tokens: { title: 'Access tokens', render: main => tokensView(main, { el, field, api, can: action => session?.console?.actions.includes(action), refresh: route, limitsFor: tokenLimits }) },
  chains: { title: 'Approval chains', render: async main => {
    const { chains } = await api('/api/v1/chains');
    const host = el('div');
    let editEditor = null;
    const newDetails = el('details', { class: 'compose-section', open: chains.length ? null : 'true' },
      el('summary', {}, el('span', { class: 'section-h' }, 'New approval chain')));
    const createEditor = createChainEditor(null, {
      el, field, api,
      onClose: () => { newDetails.open = false; },
      onSaved: () => { newDetails.open = false; toast('Approval chain saved'); void route(); },
    });
    newDetails.append(createEditor.element);
    const edit = chain => {
      const open = () => {
        editEditor?.dispose();
        const close = () => { editEditor?.dispose(); editEditor = null; host.replaceChildren(); };
        editEditor = createChainEditor(chain, {
          el, field, api,
          onClose: close,
          onSaved: () => { close(); toast('Approval chain saved'); void route(); },
        });
        host.replaceChildren(editEditor.element); scrollIntoViewMotionSafe(host);
        host.querySelector('input')?.focus();
      };
      if (editEditor) editEditor.requestDiscard(open);
      else if (createEditor.isDirty() || createEditor.isBusy()) createEditor.requestDiscard(open);
      else open();
    };
    const compositeEditor = {
      isDirty: () => Boolean(editEditor?.isDirty() || createEditor.isDirty()),
      isBusy: () => Boolean(editEditor?.isBusy() || createEditor.isBusy()),
      requestDiscard: (proceed) => {
        if (editEditor && (editEditor.isDirty() || editEditor.isBusy())) editEditor.requestDiscard(proceed);
        else createEditor.requestDiscard(proceed);
      },
      dispose: () => { editEditor?.dispose(); editEditor = null; createEditor.dispose(); },
    };
    if (main.isConnected) setActiveToolPolicyEditor(compositeEditor);
    else compositeEditor.dispose();
    const chainRows = chains.map(chain => el('tr', {},
      el('td', {}, el('strong', {}, chain.name), el('div', { class: 'muted mono' }, chain.id)),
      el('td', {}, el('span', { class: 'status live' }, 'Active')),
      el('td', {}, `${chain.steps.length} ${chain.steps.length === 1 ? 'step' : 'steps'}`,
        chain.steps.length ? el('div', { class: 'muted' }, chain.steps.map(s => s.name).join(' -> ')) : null),
      el('td', { class: 'num' }, `v${chain.version ?? 0}`),
      el('td', {}, el('button', { type: 'button', onclick: () => edit(chain) }, 'Edit chain'))));
    const openNew = el('button', { type: 'button', class: 'primary page-action', onclick: () => {
      newDetails.open = true; scrollIntoViewMotionSafe(newDetails); createEditor.element.querySelector('input')?.focus();
    } }, navIcon('chains'), 'New chain');
    main.append(
      el('div', { class: 'page-heading' },
        headingWithTip('h1', 'Approval chains', 'Configure ordered reviewers, then preview which steps can complete.'),
        openNew),
      el('div', { class: 'card stack' },
        el('h2', { class: 'flush' }, 'Configured chains'),
        chains.length
          ? dataTable(['Chain', 'Status', 'Steps', { label: 'Version', num: true }, { label: 'Actions', w: '1%', sort: false }], chainRows)
          : el('p', { class: 'empty' }, 'No approval chains yet. Create one below to govern review steps.')),
      host,
      newDetails);
  } },
  overview: { title: 'Overview', render: viewOverview },
  activity: { title: 'Activity', render: viewActivity },
  agents: { title: 'Agents', render: viewAgents },
  instance: { title: 'Settings', render: viewInstance },
  design: { title: 'Design system', render: viewDesignSystem },
  'brand-pages': { title: 'Brand pages', render: viewBrandPages },
  'first-use': { title: 'First-use experience', render: async main => {
    const editor = await renderFirstExperienceView(main, { el, api, toast, canEdit: canAction('policy.edit') });
    if (editor && main.isConnected) setActiveToolPolicyEditor(editor); else editor?.dispose?.();
  } },
  flags: { title: 'Feature flags', render: viewFeatureFlags },
  limits: { title: 'Limits and quotas', render: viewLimits },
  fleet: { title: 'Connected apps', render: viewFleet },
  rooms: { title: 'Live rooms', render: viewRooms },
  links: { title: 'Share links', render: viewLinks },
  placements: { title: 'Placements', render: viewPlacements },
  // Navigation and saved bookmarks share the same view renderers.
  tools: { title: 'Tools', render: viewTools },
  catalog: { title: 'Assets', render: viewCatalog },
  providers: { title: 'Asset sources', render: viewProviders },
  injectables: { title: 'App additions', render: viewInjectables },
  approvals: { title: 'Approvals', render: viewApprovals },
  messages: { title: 'Messages', render: viewMessages },
  support: { title: 'Support desk', render: (main, params) => {
    if (typeof renderSupportDeskView !== 'function') return;
    return renderSupportDeskView(main, params, {
      el, api, session, instanceName, announce, toast, navigate: (href) => { location.hash = href; },
    });
  } },
  audit: { title: 'Audit', render: viewAudit },
  projects: { title: 'Projects', render: viewProjects },
  'work-rendering': { title: 'Work renders', render: (main, params) => renderWork(main, params, { api, el }) },
  campaigns: { title: 'Campaigns', render: viewCampaigns },
  users: { title: 'People', render: viewUsers },
  contractors: { title: 'Contractors', render: viewContractors },
  programmes: { title: 'Partner programmes', render: viewProgrammes },
  grants: { title: 'Permissions', render: viewGrants },
  preview: { title: 'Access preview', render: viewPreview },
  docs: { title: 'Docs', render: viewDocs },
  verify: { title: 'Verify', render: viewVerify, hidden: true },
};

// Narrow registration point so follow-on task views (85 to 90) register routes
// and directory actions cleanly without editing app.js.
if (typeof globalThis !== 'undefined') {
  globalThis.__LW_CONSOLE_HOME__ = {
    registry: typeof defaultActionRegistry === 'object' ? defaultActionRegistry : null,
    registerView(id, def) {
      if (!id || !def || typeof def.render !== 'function') throw new Error('Invalid console view registration');
      VIEWS[id] = def;
    },
    registerTask(def) {
      return typeof defaultActionRegistry?.register === 'function' ? defaultActionRegistry.register(def) : null;
    },
  };
}

if (typeof registerOperatorConfidence === 'function') {
  registerOperatorConfidence({
    registry: typeof defaultActionRegistry === 'object' ? defaultActionRegistry : null,
    registerView(id, def) {
      VIEWS[id] = {
        ...def,
        render: async (main, params) => {
          if (id === 'health' && !canView('overview') && !canView('fleet') && !canView('setup')) {
            throw Object.assign(new Error('Permission required'), { status: 403 });
          }
          if (id === 'recovery' && !canView('recovery')) {
            throw Object.assign(new Error('Permission required'), { status: 403 });
          }
          if (id === 'diagnostics' && !canView('diagnostics')) {
            throw Object.assign(new Error('Permission required'), { status: 403 });
          }
          return def.render(main, params);
        },
      };
    },
    viewDeps: () => ({ el, api, toast }),
  });
}

let brandedServicesRegistered = false;
function maybeRegisterBrandedServices(sess) {
  if (brandedServicesRegistered || !sess?.capabilities?.brandedServices) return;
  if (typeof registerBrandedServices !== 'function') return;
  brandedServicesRegistered = true;
  registerBrandedServices({
    registry: typeof defaultActionRegistry === 'object' ? defaultActionRegistry : null,
    registerView(id, def) {
      VIEWS[id] = {
        ...def,
        render: async (main, params) => {
          if (!session?.capabilities?.brandedServices || !canView('branded-services')) {
            throw Object.assign(new Error('Branded services are not enabled on this instance'), { status: 403 });
          }
          return def.render(main, params);
        },
      };
    },
    viewDeps: () => ({ el, api, toast }),
  });
}

export let session = null;
export const canView = id => session?.console?.views?.[id] ?? (id === 'agents' ? false : true);
export const canAction = action => session?.console?.actions?.includes(action) ?? true;
export let instanceName = 'Lolly Work';
// GET /api/auth/config, cached at boot (provider, providerName).
export let authConfig = null;

// Where the Lolly app lives. Same-origin ('') when the instance serves the
// shell at / (instance.shellDir); an absolute origin when instance.appUrl is
// set (dev Vite server, split deploy). Read off /healthz at boot.
let lollyAppUrl = '';
export function lollyHref(path) { return `${lollyAppUrl}${path}`; }
export function lollySessionHref(id) { return lollyHref(`/#/team/${encodeURIComponent(id)}`); }

// The real, theme-paired brand wordmark for the rail/gate, or null when the pack
// ships none (blank packs keep the generic CSS mark). Both variants render and
// CSS shows the on-theme one, so a theme flip needs no re-render. The hidden
// variant is aria-hidden with empty alt so a reader announces the mark once.
function brandLogoEl(cls) {
  if (!brandLogos.light && !brandLogos.dark) return null;
  const named = brandLogos.light ? 'light' : 'dark';
  return el('span', { class: `brand-logo ${cls}` },
    brandLogos.light
      ? el('img', { class: 'brand-logo__img brand-logo__light', src: brandLogos.light, alt: named === 'light' ? instanceName : '', 'aria-hidden': named === 'light' ? null : 'true', decoding: 'async' })
      : null,
    brandLogos.dark
      ? el('img', { class: 'brand-logo__img brand-logo__dark', src: brandLogos.dark, alt: named === 'dark' ? instanceName : '', 'aria-hidden': named === 'dark' ? null : 'true', decoding: 'async' })
      : null,
  );
}

const NAV_GROUPS = [
  { title: 'Workspace', ids: ['home', 'overview', 'projects', 'campaigns', 'work-rendering', 'users', 'approvals', 'support', 'messages'] },
  { title: 'Assets & tools', ids: ['catalog', 'placements', 'tools', 'design', 'brand-pages', 'providers'] },
  { title: 'Administration', collapsible: true, ids: ['programmes', 'contractors', 'links'] },
  { title: 'Monitoring', collapsible: true, ids: ['agents', 'activity', 'rooms', 'audit', 'fleet', 'recovery'] },
  { title: 'Settings', ids: ['instance', 'docs'] },
  { title: 'Settings sections', searchOnly: true, ids: SETTINGS_ROUTES },
];
const NAV_TERMS = {
  home: 'start tasks pinned search home',
  support: 'support helpdesk customer service why denied export disappeared cannot open',
  campaigns: 'calendar social schedule publishing bluesky mastodon linkedin discord ics',
  catalog: 'catalog library images files', placements: 'embed embeds public address website oembed', providers: 'providers integrations connectors assets',
  users: 'invite invitations accounts requests', grants: 'grants roles rights',
  tokens: 'api scim service provisioning credentials', instance: 'deployment configuration preferences',
  injectables: 'injectables banners resources', fleet: 'fleet clients versions', rooms: 'collaboration sessions',
  recovery: 'backup restore recovery diagnostics storage portability health', health: 'health status sign-in render delivery',
  design: 'brand palette colour typography logo tokens', 'first-use': 'welcome onboarding featured tools utilities theme default view favourites', flags: 'features toggles',
};

// The count after the Approvals label, drawn from the cached value.
function waitingBadge() {
  const n = waitingCount ?? 0;
  return el('span', { class: 'nav-count', hidden: n ? null : '', 'aria-label': n ? `${fmt(n)} waiting on you` : null }, n ? fmt(n) : '');
}

function consoleNavigation(current) {
  const active = SETTINGS_ROUTES.includes(current) ? 'instance' : current;
  const available = NAV_GROUPS.map(group => ({ ...group, ids: group.ids.filter(id => VIEWS[id] && !VIEWS[id].hidden && canView(id)) })).filter(group => group.ids.length);
  const picker = el('select', { class: 'mobile-section-picker', 'aria-label': 'Console section', onchange: event => {
    if (event.target.value === 'docs') { location.href = resolveDocHref(); return; }
    location.hash = `#/${event.target.value}`;
  } },
    ...available.map(group => el('optgroup', { label: group.title },
      ...group.ids.map(id => el('option', { value: id, selected: id === current ? 'selected' : null }, VIEWS[id].title)))));
  const groups = available.map(group => {
    const opened = group.ids.includes(current);
    const node = el(group.collapsible ? 'details' : 'section', {
      class: 'rail-group', 'aria-label': group.title, open: group.collapsible && opened ? '' : null,
      hidden: group.searchOnly ? '' : null, 'data-search-only': group.searchOnly ? '' : null,
    }, group.title === 'Settings' ? null : el(group.collapsible ? 'summary' : 'h2', { class: 'rail-group-title' }, group.title),
    ...group.ids.map(id => el('a', { href: id === 'docs' ? resolveDocHref() : `#/${id}`, 'aria-current': id === active && !group.searchOnly ? 'page' : null,
      title: VIEWS[id].title, 'data-search': NAV_TERMS[id] ?? '' }, navIcon(id), el('span', {}, VIEWS[id].title),
    id === 'approvals' && !group.searchOnly ? waitingBadge() : null)));
    return { node, group, beforeSearch: opened };
  });
  const empty = el('p', { class: 'nav-empty', role: 'status', hidden: 'true' }, 'No sections match. Try “people”, “assets” or “settings”.');
  const search = el('input', { type: 'search', class: 'nav-search', placeholder: 'Find a section…', 'aria-label': 'Find a console section', autocomplete: 'off' });
  let searching = false;
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    let count = 0;
    for (const entry of groups) {
      const { node, group } = entry;
      if (!searching && query) entry.beforeSearch = node.open;
      let found = 0;
      for (const link of node.querySelectorAll('a')) {
        link.hidden = !`${group.title} ${link.textContent} ${link.dataset.search}`.toLowerCase().includes(query);
        if (!link.hidden) found++;
      }
      node.hidden = !found || (group.searchOnly && !query);
      if (group.collapsible) node.open = query ? found > 0 : entry.beforeSearch;
      if (!node.hidden) count += found;
    }
    searching = !!query;
    empty.hidden = count > 0;
  });
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape') { search.value = ''; search.dispatchEvent(new Event('input')); }
    if (event.key === 'Enter') {
      const first = groups.find(({ node, group }) => !node.hidden && (!group.collapsible || node.open))?.node.querySelector('a:not([hidden])');
      if (first) { event.preventDefault(); first.click(); }
    }
  });
  const kbdHint = /Mac|iPhone|iPad/i.test(navigator?.platform ?? '') ? '\u2318K' : 'Ctrl+K';
  const spotlightHint = el('button', {
    type: 'button',
    class: 'nav-spotlight-btn',
    'aria-label': `Open command palette (${kbdHint})`,
    title: `Jump to section, setting, or doc (${kbdHint})`,
    onclick: () => openSpotlight(search.value.trim()),
  }, kbdHint);
  const searchRow = el('div', { class: 'nav-search-wrap' }, search, spotlightHint);
  return el('nav', { id: 'rail-nav', 'aria-label': 'Console sections' }, picker, searchRow, ...groups.map(({ node }) => node), empty);
}

export function consoleReducedMotion() {
  try { return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches; }
  catch { return false; }
}

function runConsoleTransition(mutate) {
  if (typeof document !== 'undefined' && !consoleReducedMotion() && typeof document.startViewTransition === 'function') {
    document.startViewTransition(mutate);
    return;
  }
  mutate();
}

function syncRailCurrent(rail, current) {
  const active = SETTINGS_ROUTES.includes(current) ? 'instance' : current;
  const picker = rail.querySelector('.mobile-section-picker');
  if (picker) picker.value = current;
  for (const link of rail.querySelectorAll('#rail-nav a[href^="#/"]')) {
    const searchOnly = link.closest('.rail-group')?.hasAttribute('data-search-only');
    if (!searchOnly && link.getAttribute('href') === `#/${active}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    if (link.getAttribute('href') === `#/${current}`) {
      const details = link.closest('details.rail-group');
      if (details && !details.hasAttribute('data-search-only')) details.open = true;
    }
  }
  paintWaitingCount();
}

// The modal consumes an outside tap even when a decision button sits underneath.
function accountMenu() {
  const dialog = el('dialog', {
    id: 'rail-account', class: 'account-options', 'aria-label': 'Account',
    onclick: event => {
      if (event.target !== dialog) return;
      const { left, right, top, bottom } = dialog.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dialog.close();
    },
  },
    el('div', { class: 'account-heading' },
      el('div', {},
        el('div', { class: 'who' }, session?.user?.email ?? ''),
        el('div', {}, roleLabel(session?.user?.role))),
      el('button', { type: 'button', onclick: () => dialog.close() }, 'Close')),
    el('a', { href: lollyHref('/') }, 'Open Lolly →'),
    el('button', { type: 'button', onclick: async () => { await api('/api/auth/logout', { method: 'POST' }); location.reload(); } }, 'Sign out'),
    session?.providerLogoutPath === '/api/auth/logout-provider' ? el('a', { href: '/api/auth/logout-provider' }, 'Sign out of identity provider') : null);
  return el('div', { class: 'session' },
    el('button', { type: 'button', class: 'account-trigger', 'aria-haspopup': 'dialog', 'aria-controls': dialog.id, onclick: () => dialog.showModal() }, 'Account'),
    dialog);
}

function shell(current, content) {
  syncChromeToolsVisibility();
  const sessionKey = `${session?.user?.email ?? ''}:${session?.user?.role ?? ''}:${instanceName}:${session?.providerLogoutPath ?? ''}`;
  const existingRail = $app.querySelector(':scope > aside.rail');
  const existingMain = $app.querySelector(':scope > main');
  if (existingRail && existingMain && existingRail.getAttribute('data-session-key') === sessionKey) {
    syncRailCurrent(existingRail, current);
    runConsoleTransition(() => existingMain.replaceWith(content));
    applyRailState();
    if (typeof matchMedia === 'function' && matchMedia('(max-width: 600px)').matches) {
      document.querySelector('#rail-nav a[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
    return;
  }
  const logo = brandLogoEl('brand-logo--rail');
  $app.replaceChildren(
    el('aside', { class: 'rail', 'data-session-key': sessionKey },
      logo
        ? el('div', { class: 'brand brand--logo' }, logo, el('small', { class: 'brand-sub' }, instanceName))
        : el('div', { class: 'brand' }, el('span', { class: 'brand-name' }, instanceName), el('small', {}, 'Administration')),
      el('a', { class: 'back', href: lollyHref('/') }, 'Open Lolly →'),
      railToggleBtn(),
      consoleNavigation(current),
      accountMenu(),
    ),
    content,
  );
  applyRailState(); // keep the toggle's aria + html attribute correct after each re-render
  if (typeof matchMedia === 'function' && matchMedia('(max-width: 600px)').matches) {
    document.querySelector('#rail-nav a[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
}

function gate(inner) {
  syncChromeToolsVisibility();
  $app.replaceChildren(
    el('div', { class: 'gate' },
      el('div', { class: 'gate-card' },
        (() => {
          const logo = brandLogoEl('brand-logo--gate');
          return el('div', { class: logo ? 'gate-head gate-head--logo' : 'gate-head' },
            logo ?? el('div', { class: 'gate-mark', 'aria-hidden': 'true' }),
            el('div', {},
              el('div', { class: 'gate-name' }, instanceName),
              el('div', { class: 'gate-kicker' }, 'Administration')));
        })(),
        ...inner)));
}

// The current route id (the '#/<view>' segment, minus any '?query'), parsed the
// same way route() does — used by boot() to decide whether a session-less visitor
// landed on a public route.
function currentRouteId() {
  const raw = location.hash.replace(/^#\/?/, '');
  const qi = raw.indexOf('?');
  return (qi >= 0 ? raw.slice(0, qi) : raw) || (taskHomeEnabled() ? 'home' : 'overview');
}

// The sign-in gate — shown when there is no session and the route isn't public,
// and reachable from the public docs header's "Sign in". Uses the cached auth
// config (re-fetched if boot never got it). A .gate centres itself with flexbox,
// so it renders correctly whether #app is the admin grid or the public block flow.
async function signInGate() {
  const cfg = authConfig ?? await api('/api/auth/config').catch(() => null);
  const returnTo = encodeURIComponent('/admin');
  // Several sign-ins (or email and password alone): the button leads to the
  // server's chooser or form, so it names none of them.
  const plainSignIn = (cfg?.providers ?? []).length > 1 || cfg?.provider === 'password';
  gate([
    el('p', { class: 'gate-lede' }, 'Sign in to manage your organisation’s tools, approvals and catalog.'),
    cfg?.provider === 'oidc' || cfg?.provider === 'password'
      ? el('a', { class: 'btn primary gate-go', href: `/api/auth/login?returnTo=${returnTo}` }, plainSignIn ? 'Sign in' : `Sign in with ${cfg?.providerName || 'SSO'}`)
      : cfg?.provider === 'proxy'
        // The reverse proxy in front of the deploy already holds the session
        // (YunoHost's portal, Authelia); one click turns it into ours.
        ? el('a', { class: 'btn primary gate-go', href: `/api/auth/proxy?returnTo=${returnTo}` }, `Continue with ${cfg?.providerName || 'your sign-in'}`)
      : cfg?.provider === 'dev'
        ? el('form', { class: 'gate-form', onsubmit: (e) => { e.preventDefault(); location.href = `/api/auth/dev?email=${encodeURIComponent(new FormData(e.target).get('email'))}&returnTo=${returnTo}`; } },
            el('label', { for: 'gate-email' }, 'Work email'),
            el('input', { id: 'gate-email', name: 'email', type: 'email', autocomplete: 'email', placeholder: 'you@example.com', autofocus: 'true' }),
            el('button', { class: 'primary gate-go' }, 'Continue'),
            el('p', { class: 'gate-hint' }, 'Development sign-in, no password required.'),
            // Email and password beside the dev sign-in (restricted evaluation).
            (cfg?.providers ?? []).some((p) => p.kind === 'password')
              ? el('p', { class: 'gate-hint' }, el('a', { href: `/api/auth/login?returnTo=${returnTo}` }, 'Sign in with email and password'))
              : null)
        : el('p', { class: 'empty' }, 'No identity provider is configured on this deployment.'),
  ]);
}

// Alerts the server raises for administrators (GET /api/v1/alerts): today the
// blob offload trigger. Shown as a banner above every view for anyone who can
// read the overview; asked for at most once a minute, and never by a person
// without that permission. The same alerts reach administrators by email.
let alertCache = { at: 0, alerts: [] };
async function deploymentAlerts() {
  if (!session?.console || !canAction('telemetry.view')) return [];
  if (Date.now() - alertCache.at < 60_000) return alertCache.alerts;
  const answer = await api('/api/v1/alerts').catch(() => null);
  alertCache = { at: Date.now(), alerts: Array.isArray(answer?.alerts) ? answer.alerts : [] };
  return alertCache.alerts;
}

// Views replace their own children as they load and refresh, so the banner is
// put back whenever a view's re-render removes it.
function showAlertBanner(main, alerts) {
  if (!alerts.length || !main.isConnected) return;
  const banner = el('section', { class: 'card alert-banner', 'aria-label': 'Deployment alerts' },
    el('ul', { class: 'alert-list' }, ...alerts.map((alert) => el('li', { class: 'alert-item' },
      el('strong', {}, alert.title), ' ', alert.detail, ' ',
      alert.href ? el('a', { href: alert.href }, 'What to do next') : null))));
  main.prepend(banner);
  new MutationObserver(() => { if (!banner.isConnected && main.isConnected) main.prepend(banner); })
    .observe(main, { childList: true });
}

// Requests waiting for the signed-in person's decision, shown beside Approvals
// in the rail. One cached count: the rail renders from it at once and the badge
// updates in place when a fetch answers. null (unknown, or the fetch failed)
// shows no badge. The sequence number drops an answer that a newer one beat.
let waitingCount = null;
let waitingSeq = 0;
const countWaiting = (approvals) => approvals.filter((a) =>
  a.relation === 'inbox' && a.approvable !== false && a.state !== 'waiting_for_proof' && a.state !== 'changes_requested').length;
function paintWaitingCount() {
  const badge = document.querySelector('#rail-nav a[href="#/approvals"] .nav-count');
  if (!badge) return;
  const n = waitingCount ?? 0;
  badge.textContent = n ? fmt(n) : '';
  badge.hidden = !n;
  if (n) badge.setAttribute('aria-label', `${fmt(n)} waiting on you`);
  else badge.removeAttribute('aria-label');
}
// A view that already holds the approvals list sets the count from that list.
export function noteWaitingCount(approvals) {
  if (!Array.isArray(approvals)) return;
  waitingSeq++;
  waitingCount = countWaiting(approvals);
  paintWaitingCount();
}
async function refreshWaitingCount() {
  const seq = ++waitingSeq;
  let next = null;
  if (session?.console && canView('approvals')) {
    try { next = countWaiting((await api('/api/v1/approvals')).approvals ?? []); } catch { next = null; }
  }
  if (seq === waitingSeq) { waitingCount = next; paintWaitingCount(); }
  return waitingCount;
}

const SESSION_TTL_MS = 60_000;
let sessionCheckedAt = 0;
let sessionRefreshPromise = null;
function revalidateSessionInBackground() {
  if (sessionRefreshPromise || !session?.console) return;
  sessionRefreshPromise = api('/api/auth/session').then(
    (next) => {
      session = next;
      sessionCheckedAt = Date.now();
    },
    (failure) => {
      if (failure?.status === 401) {
        session = null;
        sessionCheckedAt = 0;
        void signInGate();
      }
    },
  ).finally(() => { sessionRefreshPromise = null; });
}

export let disposeAgentView = null;
/** Other console files change this through here: an import is read-only. */
export function setDisposeAgentView(value) { return disposeAgentView = value; }
export async function route() {
  if (activeAccountInspector) {
    const inspector = activeAccountInspector, targetHash = location.hash;
    const proceed = () => {
      inspector.close(false, true);
      history.replaceState(null, '', `${location.pathname}${location.search}${targetHash}`);
      void route();
    };
    if (inspector.isDirty() || inspector.isBusy()) {
      history.replaceState(null, '', `${location.pathname}${location.search}${renderedRouteHash}`);
      inspector.requestDiscard(proceed);
      return;
    }
    inspector.close(false, true);
  }
  if (activeToolPolicyEditor) {
    const targetHash = location.hash;
    const proceed = () => {
      activeToolPolicyEditor?.dispose(); setActiveToolPolicyEditor(null);
      history.replaceState(null, '', `${location.pathname}${location.search}${targetHash}`);
      void route();
    };
    if (activeToolPolicyEditor.isDirty() || activeToolPolicyEditor.isBusy()) {
      history.replaceState(null, '', `${location.pathname}${location.search}${renderedRouteHash}`);
      activeToolPolicyEditor.requestDiscard(proceed);
      return;
    }
    activeToolPolicyEditor.dispose(); setActiveToolPolicyEditor(null);
  }
  disposeAgentView?.(); disposeAgentView = null;
  releaseSubmissionFiles();
  setRenderedRouteHash(location.hash);
  if (session?.console && sessionCheckedAt > 0 && Date.now() - sessionCheckedAt >= SESSION_TTL_MS) {
    revalidateSessionInBackground();
  }
  // Every navigation asks again; the rail below paints the cached count first.
  const counting = refreshWaitingCount();
  // Hash is '#/<view>' with an optional '?query' (deep links: #/users?focus=<id>,
  // #/overview?day=<date>). Split the two; params reach the view as a 2nd arg.
  const { id, params } = consoleRoute(location.hash);
  if (currentRouteId() === 'instance' && id !== 'instance') {
    const query = params.toString();
    history.replaceState(null, '', `#/${id}${query ? `?${query}` : ''}`);
    setRenderedRouteHash(location.hash);
  }
  // Overview is admin-only, so an approver, author or member landing on the
  // default route gets a permission error instead of their work. Send each role
  // to the first section it can open; an explicit #/overview still renders its
  // denial. replaceState (not a hash assignment) keeps the redirect out of
  // history, so Back does not bounce through it again.
  // A person who cannot see Overview and has requests waiting for a decision
  // opens on Approvals, so the choice waits for the count.
  const LANDING = { approver: 'approvals', author: 'projects', member: 'projects' };
  const home = LANDING[session?.user?.role ?? ''];
  if (id === 'overview' && !location.hash.includes('overview') && (home || !canView('overview'))) {
    const waiting = !canView('overview') && canView('approvals') ? await counting : 0;
    const landing = waiting > 0 ? 'approvals' : [home, 'projects', 'tools', 'approvals'].find(id => id && canView(id));
    try { history.replaceState(null, '', `#/${landing}`); } catch { /* ignore */ }
    return route();
  }
  const view = VIEWS[id] ?? VIEWS.overview;
  // id + tabindex make <main> the skip-link target and focus anchor.
  const main = el('main', { id: 'main', tabindex: '-1' });
  const hasSettingsBack = SETTINGS_ROUTES.includes(id) && canView('instance');
  if (hasSettingsBack) main.append(el('p', { class: 'settings-back' }, el('a', { href: '#/instance' }, '← Settings')));
  shell(id, main);
  // Loading state: shown synchronously, swapped in the same microtask when the
  // view + alerts settle so content never shifts vertically after first paint.
  const loading = loadingCard(view.title);
  main.append(loading);
  const alertsPromise = deploymentAlerts();
  let alertList = [];
  try {
    if ((id === 'instance' || LEGACY_INSTANCE_VIEWS.includes(id)) && !canView(id)) throw Object.assign(new Error('Permission required'), { status: 403 });
    [, alertList] = await Promise.all([view.render(main, params), alertsPromise]);
  } catch (err) {
    alertList = await alertsPromise;
    loading.remove();
    if (err.status === 401) {
      session = null;
      sessionCheckedAt = 0;
      await signInGate();
      return;
    }
    if (err.status === 403) {
      const suggestions = typeof defaultActionRegistry?.emptyStateSuggestions === 'function'
        ? defaultActionRegistry.emptyStateSuggestions(strictAccessContext(), { limit: 3 })
        : [];
      const fallbackLinks = suggestions.length
        ? suggestions.map((action) => el('a', { class: 'btn', href: resolveActionHref(action, strictAccessContext()) }, action.title))
        : [
            canView('approvals') ? el('a', { class: 'btn', href: '#/approvals' }, 'Go to Approvals') : null,
            canView('projects') ? el('a', { class: 'btn', href: '#/projects' }, 'Open Projects') : null,
          ].filter(Boolean);
      main.append(el('h1', {}, view.title),
        el('p', { class: 'sub' }, 'This section needs a permission your account does not have. An administrator can grant it.'),
        el('p', { class: 'home-state-actions' },
          taskHomeEnabled() ? el('a', { class: 'btn primary', href: '#/home' }, 'Back to Home') : null,
          ...fallbackLinks));
    } else {
      main.append(
        el('h1', {}, view.title),
        el('p', { class: 'sub' }, 'Something went wrong loading this view.'),
        el('p', {}, el('button', { class: 'primary', onclick: route }, 'Try again')),
        el('p', { class: 'muted mono', style: 'margin-top:8px;font-size:12px' }, err.message || ''));
    }
  }
  loading.remove();
  showAlertBanner(main, alertList);
  if (!main.isConnected) return;
  if (hasSettingsBack && !main.querySelector(':scope > .settings-back')) {
    const backEl = el('p', { class: 'settings-back' }, el('a', { href: '#/instance' }, '← Settings'));
    const bannerEl = main.querySelector(':scope > .alert-banner');
    if (bannerEl) bannerEl.after(backEl);
    else main.prepend(backEl);
  }
  document.title = `${view.title} · ${instanceName}`;
  // Focus the view heading and announce it, so keyboard/SR users re-orient after
  // a navigation (or a mutation-triggered re-render) instead of losing focus.
  // Keep focus when the view already restored focus intentionally (e.g. Back to Home).
  const alreadyFocusedInMain = document.activeElement && main.contains(document.activeElement) && document.activeElement !== main;
  const focusHeading = main.querySelector('[data-doc-anchor]') ?? main.querySelector('h1');
  if (focusHeading && !alreadyFocusedInMain) {
    focusHeading.setAttribute('tabindex', '-1'); focusHeading.focus();
    if (focusHeading.hasAttribute('data-doc-anchor')) focusHeading.scrollIntoView({ block: 'start' });
  }
  announce(`${view.title} loaded`);
}

// The tab favicon is the fixed Lolly mark — the green-and-white swirl, matching
// the open-source /info docs — declared in index.html. It is a PRODUCT icon, not
// brand chrome, so (unlike the brand logo/wordmark) it is deliberately NOT
// re-tinted per deployment or per theme: the console tab reads as Lolly wherever
// it runs. This just self-heals the icon link so a browser that cached an older
// data-URI favicon still lands on the served swirl; a no-op on a normal load.
function updateFavicon() {
  try {
    const href = '/admin/icons/icon-192.png';
    let link = document.querySelector('link[rel="icon"][type="image/png"]');
    if (!link) { link = document.createElement('link'); link.rel = 'icon'; link.type = 'image/png'; document.head.appendChild(link); }
    if (link.getAttribute('href') !== href) link.setAttribute('href', href);
  } catch { /* keep the static favicon */ }
}

// ── theme: light / dark / brand (mirrors the web shell). A single top-right
//    button cycles them; the choice persists. With no stored choice the console
//    follows the OS for light/dark (a pre-boot script in index.html applies any
//    stored pin before first paint); 'brand' is the pack-tinted chrome. ────────
const THEMES = ['light', 'dark', 'brand'];
const THEME_META = {
  light: { label: 'Light', icon: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"/>' },
  dark: { label: 'Dark', icon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z"/>' },
  brand: { label: 'Brand', icon: '<path d="M12 2.7l5.7 5.6a8 8 0 1 1-11.4 0z"/>' },
};
const THEME_KEY = 'lw-theme';

// Collapsible sidebar — persisted, applied as a [data-rail] attribute on <html>
// so CSS (not a re-render) shrinks the rail to icons at any width. A pre-boot
// inline script in index.html sets the attribute before first paint (no flash).
const RAIL_KEY = 'lw-rail-collapsed';
function railCollapsed() {
  try { return localStorage.getItem(RAIL_KEY) === '1'; } catch { return false; }
}
function applyRailState() {
  const c = railCollapsed();
  if (c) document.documentElement.setAttribute('data-rail', 'collapsed');
  else document.documentElement.removeAttribute('data-rail');
  for (const group of document.querySelectorAll('details.rail-group')) {
    if (c && !group.hasAttribute('data-expanded-before-collapse')) {
      group.dataset.expandedBeforeCollapse = String(group.open); group.open = true;
    } else if (!c && group.hasAttribute('data-expanded-before-collapse')) {
      group.open = group.dataset.expandedBeforeCollapse === 'true'; delete group.dataset.expandedBeforeCollapse;
    }
  }
  const b = document.getElementById('rail-toggle');
  if (b) {
    b.setAttribute('aria-expanded', String(!c));
    b.setAttribute('aria-label', c ? 'Expand sidebar' : 'Collapse sidebar');
    b.setAttribute('title', c ? 'Expand sidebar' : 'Collapse sidebar');
  }
}
function toggleRail() {
  const next = !railCollapsed();
  try { localStorage.setItem(RAIL_KEY, next ? '1' : '0'); } catch { /* private mode */ }
  runConsoleTransition(() => applyRailState());
  announce(next ? 'Sidebar collapsed' : 'Sidebar expanded');
}
function railToggleBtn() {
  return el('button', { id: 'rail-toggle', class: 'rail-toggle', type: 'button', 'aria-controls': 'rail-nav', onclick: toggleRail }, svgIcon('<path d="M15 18l-6-6 6-6"/>', '', '2'));
}

const LARGE_TEXT_KEY = 'lw-large-text';
function isLargeText() {
  if (document.documentElement.getAttribute('data-a11y-text') === 'large') return true;
  try { return localStorage.getItem(LARGE_TEXT_KEY) === '1'; } catch { return false; }
}
function syncLargeTextButton(btn) {
  if (!btn) return;
  const on = isLargeText();
  btn.setAttribute('aria-pressed', String(on));
  const label = on ? 'Large text: On. Switch to standard text size.' : 'Large text: Off. Switch to large text.';
  btn.setAttribute('aria-label', label);
  btn.setAttribute('title', label);
}
function setLargeText(on) {
  if (on) document.documentElement.setAttribute('data-a11y-text', 'large');
  else document.documentElement.removeAttribute('data-a11y-text');
  try { localStorage.setItem(LARGE_TEXT_KEY, on ? '1' : '0'); } catch { /* private mode */ }
  for (const btn of document.querySelectorAll('#a11y-text-toggle, .pub-nav button')) {
    if (btn.id === 'a11y-text-toggle' || btn.textContent === 'Aa') syncLargeTextButton(btn);
  }
  for (const table of document.querySelectorAll('.tbl-scroll')) table.dispatchEvent(new Event('console-panel-visible'));
}
function toggleLargeText() {
  const next = !isLargeText();
  setLargeText(next);
  announce(next ? 'Large text on' : 'Large text off');
}

const SETTINGS_DESC_BY_ID = new Map(SETTINGS_SECTIONS.flatMap((s) => s.items));
let spotlightController = null;

function spotlightTasks() {
  if (!session?.console || typeof defaultActionRegistry?.toSpotlightItems !== 'function') return [];
  return defaultActionRegistry.toSpotlightItems(strictAccessContext(), { navIcon });
}

function spotlightSections() {
  if (!session?.console) return [];
  const cur = consoleRoute(location.hash).id;
  const seen = new Set();
  const out = [];
  for (const group of NAV_GROUPS) {
    for (const id of group.ids) {
      if (seen.has(id) || !VIEWS[id] || VIEWS[id].hidden || !canView(id)) continue;
      seen.add(id);
      const isSetting = SETTINGS_ROUTES.includes(id);
      out.push({
        id,
        title: VIEWS[id].title,
        sub: SETTINGS_DESC_BY_ID.get(id) || (isSetting ? 'Settings' : group.title),
        keywords: `${group.title} ${NAV_TERMS[id] ?? ''}`,
        href: id === 'docs' ? resolveDocHref() : `#/${id}`,
        current: id === cur,
        badge: id === cur ? 'Current' : isSetting ? 'Settings' : group.title,
        icon: () => navIcon(id),
      });
    }
  }
  return out;
}

function spotlightActions() {
  const curTheme = activeTheme();
  const nextTheme = THEMES[(THEMES.indexOf(curTheme) + 1) % THEMES.length];
  const large = isLargeText();
  const items = [
    {
      title: `Switch theme to ${THEME_META[nextTheme].label}`,
      sub: `Current theme: ${THEME_META[curTheme].label}`,
      keywords: 'theme light dark brand appearance colour mode',
      badge: 'Theme',
      keepFocus: true,
      icon: () => svgIcon(THEME_META[nextTheme].icon, ''),
      run: cycleTheme,
    },
    {
      title: large ? 'Turn off Large text' : 'Turn on Large text',
      sub: 'Scale console typography and icons by 1.2x',
      keywords: 'accessibility large text font size zoom comfort a11y',
      badge: large ? 'On' : 'Off',
      keepFocus: true,
      run: toggleLargeText,
    },
  ];
  if (session?.console) {
    const collapsed = railCollapsed();
    items.push(
      {
        title: collapsed ? 'Expand sidebar' : 'Collapse sidebar',
        sub: 'Toggle left navigation labels',
        keywords: 'sidebar rail collapse expand layout',
        keepFocus: true,
        run: toggleRail,
      },
      {
        title: 'Open Lolly app',
        sub: 'Return to the creative workspace',
        keywords: 'lolly app gallery studio home',
        run: () => { location.href = lollyHref('/'); },
      },
    );
  }
  return items;
}

async function loadSpotlightDocs() {
  if (!session?.console || !canView('docs')) return [];
  const entries = typeof SPOTLIGHT_DOC_ENTRIES !== 'undefined' ? SPOTLIGHT_DOC_ENTRIES : [];
  return entries.map((d, idx) => ({
    kind: 'doc',
    title: d.title,
    sub: d.sub,
    keywords: `${d.slug} ${d.keywords} docs guide`,
    href: resolveDocHref(d.slug),
    badge: 'Doc',
    featured: idx < 4,
  }));
}

function ensureSpotlightMounted() {
  if (spotlightController || typeof mountConsoleSpotlight !== 'function') return spotlightController;
  spotlightController = mountConsoleSpotlight({
    el,
    getTasks: spotlightTasks,
    getSections: spotlightSections,
    getActions: spotlightActions,
    loadDocs: loadSpotlightDocs,
    onNavigate: (href) => {
      if (/^(?:https?:\/\/|\/)/.test(href)) { location.href = href; return; }
      location.hash = href;
    },
    reducedMotion: consoleReducedMotion,
  });
  return spotlightController;
}

function openSpotlight(initialQuery = '') {
  if (!session?.console) return;
  ensureSpotlightMounted()?.open(initialQuery);
}

function syncChromeToolsVisibility() {
  const bar = document.getElementById('chrome-tools');
  if (bar) bar.hidden = false;
  const searchBtn = document.getElementById('spotlight-toggle');
  if (searchBtn) searchBtn.hidden = !session?.console;
}

function storedTheme() {
  try { const t = localStorage.getItem(THEME_KEY); return THEMES.includes(t) ? t : null; } catch { return null; }
}
/** The theme actually painting now: an explicit pin, else the OS light/dark. */
function activeTheme() {
  const pin = document.documentElement.getAttribute('data-theme');
  if (THEMES.includes(pin)) return pin;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
/** Re-tint the favicon + the (non-media) theme-color meta from the live plane. */
function applyThemeChrome() {
  updateFavicon();
  try {
    const plane = getComputedStyle(document.documentElement).getPropertyValue('--plane').trim();
    let m = document.querySelector('meta[name="theme-color"]:not([media])');
    if (!m) { m = document.createElement('meta'); m.setAttribute('name', 'theme-color'); document.head.appendChild(m); }
    if (plane) m.setAttribute('content', plane);
  } catch { /* meta is a nicety — never block on it */ }
}
function syncThemeButton(btn) {
  const cur = activeTheme();
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  btn.querySelector('svg').innerHTML = THEME_META[cur].icon;
  btn.setAttribute('aria-label', `Theme: ${THEME_META[cur].label}. Switch to ${THEME_META[next].label}.`);
  btn.setAttribute('title', `Theme: ${THEME_META[cur].label}. Switch to ${THEME_META[next].label}.`);
}
function setTheme(name) {
  runConsoleTransition(() => {
    document.documentElement.setAttribute('data-theme', name);
    try { localStorage.setItem(THEME_KEY, name); } catch { /* private mode - session-only */ }
    const btn = document.getElementById('theme-toggle');
    if (btn) syncThemeButton(btn);
    applyThemeChrome();
  });
  const btn = document.getElementById('theme-toggle');
  if (btn && !consoleReducedMotion()) {
    btn.querySelector('svg')?.animate?.(
      [{ transform: 'rotate(-28deg) scale(0.86)' }, { transform: 'none' }],
      { duration: 220, easing: 'cubic-bezier(.22, 1, .36, 1)' },
    );
  }
}
function cycleTheme() {
  const next = THEMES[(THEMES.indexOf(activeTheme()) + 1) % THEMES.length];
  setTheme(next);
  announce(`${THEME_META[next].label} theme`);
}
function mountThemeToggle() {
  if (document.getElementById('theme-toggle')) return;
  if (isLargeText()) document.documentElement.setAttribute('data-a11y-text', 'large');
  const kbdHint = /Mac|iPhone|iPad/i.test(navigator?.platform ?? '') ? '\u2318K' : 'Ctrl+K';
  const searchBtn = el('button', {
    id: 'spotlight-toggle',
    class: 'btn--glass chrome-tool-btn chrome-tool-search',
    type: 'button',
    hidden: '',
    'aria-label': `Jump to section or docs (${kbdHint})`,
    title: `Jump to section or docs (${kbdHint})`,
    onclick: () => openSpotlight(),
  },
    svgIcon('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
    el('span', { class: 'chrome-tool-label' }, 'Jump'),
    el('kbd', { class: 'chrome-kbd' }, kbdHint),
  );
  const textBtn = el('button', {
    id: 'a11y-text-toggle',
    class: 'btn--glass chrome-tool-btn',
    type: 'button',
    onclick: toggleLargeText,
  }, 'Aa');
  syncLargeTextButton(textBtn);
  const btn = el('button', {
    id: 'theme-toggle',
    class: 'btn--glass theme-toggle',
    type: 'button',
    onclick: cycleTheme,
  }, svgIcon(''));
  const bar = el('div', { id: 'chrome-tools', class: 'chrome-tools', role: 'toolbar', 'aria-label': 'Console display and search controls' }, searchBtn, textBtn, btn);
  document.body.insertBefore(bar, $app); // before #app: global controls should not be the last tab stop on the page
  syncThemeButton(btn);
  syncChromeToolsVisibility();
  applyThemeChrome();
  // Keep the icon honest if the OS flips while the console is unpinned.
  try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!storedTheme()) syncThemeButton(btn); }); } catch { /* older browsers */ }
  window.addEventListener('storage', (event) => {
    if (event.key === LARGE_TEXT_KEY) setLargeText(event.newValue === '1');
  });
}

async function boot() {
  if (typeof globalThis !== 'undefined' && typeof globalThis.__LW_CONSOLE_PROBE__ === 'function') {
    globalThis.__LW_CONSOLE_PROBE__({
      consoleNavigation, renderProjectDetail, actSessionObj, actToolObj, actProjectObj,
      setReleaseSession: (value) => { session = value; },
    });
    return;
  }
  const healthPromise = api('/healthz').catch(() => null);
  const brandPromise = applyBrandChrome().catch(() => {});
  const configPromise = api('/api/auth/config').catch(() => null);
  const sessionPromise = api('/api/auth/session').then(
    (data) => ({ ok: true, data }),
    (error) => ({ ok: false, error }),
  );
  const [health, , cfg, sessResult] = await Promise.all([
    healthPromise, brandPromise, configPromise, sessionPromise,
  ]);
  if (health) {
    instanceName = health.name;
    if (typeof health.appUrl === 'string' && /^https?:\/\//.test(health.appUrl)) {
      lollyAppUrl = health.appUrl.replace(/\/+$/, '');
    }
    if (typeof health.docsBase === 'string' && health.docsBase) {
      applyDocsBase(health.docsBase);
    } else if (lollyAppUrl) {
      applyDocsBase(`${lollyAppUrl}/info`);
    }
    document.title = `${health.name} · Console`;
  }
  updateFavicon();
  mountThemeToggle();
  ensureSpotlightMounted();
  if (typeof installSpatialFocusNav === 'function') installSpatialFocusNav(window);
  applyRailState();
  window.addEventListener('resize', () => {
    for (const table of document.querySelectorAll('.tbl-scroll')) table.dispatchEvent(new Event('console-panel-visible'));
  });
  if (cfg) {
    authConfig = cfg;
    if (authConfig?.providerName) setIdpDisplayName(authConfig.providerName);
  }
  if (!sessResult.ok) {
    await signInGate();
    return;
  }
  session = sessResult.data;
  maybeRegisterBrandedServices(session);
  sessionCheckedAt = Date.now();
  if (session.kind !== 'member') {
    gate([el('p', { class: 'gate-lede' }, 'You’re here on a guest link. Sign in with your work account to manage the deployment.')]);
    return;
  }
  // Signed in: start route rendering while pack theming refines in parallel.
  window.addEventListener('hashchange', route);
  await Promise.all([
    route(),
    applyPackTheme().then(() => updateFavicon()).catch(() => {}),
  ]);
}

boot();
