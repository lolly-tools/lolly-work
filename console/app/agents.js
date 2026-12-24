/** Agents, instance settings, the design system and limits. */
import { agentConnectGuideCard } from '../setup.js';
import { isTaskHomeEnabled, renderHomeTasksView } from '../home-tasks.js';
import { releaseCard } from '../update-notice.js';
import { resolveCssColor } from '../brand-theme.js';
import { brandSourcesCard } from '../brand-admin.js';
import { brandRulesCard } from '../brand-rules.js';
import { brandEditsCard } from '../brand-edits.js';
import { api, el, fmt, fmtBytes, resolveDocHref, sectionTabs, toast, when } from './page.js';
import { actUserObj, activityLine, activityThumb, agentClientCell, releaseUpdates, updateDeps } from './overview.js';
import { VIEWS, canAction, canView, lollyHref, lollySessionHref, navIcon, route, session, setDisposeAgentView } from '../app.js';
import { armConfirmButton, dataTable, field, headingWithTip } from './table.js';
import { tile } from './charts.js';
import { applyPackTheme, loadBrandTokenMaps, loadSourceTokenSets } from './theme-tokens.js';
import { relTime } from './approvals.js';

// ── agents — delegated identity, outcomes and room presence ─────────────────
const AGENT_STATUS = { active: 'Active invitation', expired: 'Expired', revoked: 'Revoked', unavailable: 'Unavailable' };
function agentActivityRow(item, names) {
  const outcome = item.payload?.outcome;
  return el('li', { class: 'act-row' }, activityThumb(item), el('div', { class: 'act-body' },
    el('div', { class: 'act-line' }, ...activityLine(item, names).flat(Infinity)),
    el('div', { class: 'act-meta' }, el('time', { datetime: item.at }, when(item.at)),
      ...(outcome ? [el('span', { class: `agent-outcome agent-outcome--${['rejected', 'partial', 'succeeded'].includes(outcome) ? outcome : 'unknown'}` }, outcome === 'succeeded' ? 'Succeeded' : outcome === 'partial' ? 'Partially accepted' : outcome === 'rejected' ? 'Rejected' : 'Outcome unreported')] : []),
      ...(item.payload?.acceptedOps !== undefined ? [el('span', {}, `${fmt(item.payload.acceptedOps)} operations accepted · ${fmt(item.payload.rejectedOps || 0)} rejected`)] : []))));
}
function renderAgentConnectGuide() {
  const canManage = canAction('token.manage');
  const showTokens = canView('tokens');
  if (typeof agentConnectGuideCard === 'function') {
    return agentConnectGuideCard({ el, canManageTokens: canManage, docHref: resolveDocHref, showTokensLink: showTokens });
  }
  const origin = document.location?.origin ?? '';
  const wsEndpoint = `${origin}/api/workspace/mcp`;
  const orgEndpoint = `${origin}/api/v1/mcp`;
  const lane = (title, where, endpoint, note, link) => el('div', { class: 'agent-guide-lane' },
    el('h3', { class: 'detail-h' }, title),
    el('p', { class: 'flush' }, where),
    el('p', { class: 'sub flush' }, 'Endpoint: ', el('code', {}, endpoint)),
    el('p', { class: 'sub flush' }, note),
    link);
  return el('section', { class: 'card stack agent-guide-card' },
    el('h2', {}, 'Choose how the agent connects'),
    el('div', { class: 'agent-guide-grid' },
      lane('1. One document', 'Open the design in Lolly and choose Share, then Invite an agent.', wsEndpoint,
        'Uses an lwa_... invitation scoped to that document only (Can edit or Can read).',
        el('p', { class: 'flush' }, el('a', { href: resolveDocHref('document-agents') }, 'Document & project invitations'))),
      lane('2. A team project or your account', 'Open Projects or Account, then Agents in Lolly.', wsEndpoint,
        'Uses an lwa_... invitation bounded by your project role and expiry.', null),
      lane('3. Unattended pipeline or organisation MCP', showTokens ? 'Issue a scoped service token in Access tokens.' : 'Issue a scoped service token in Access tokens.',
        orgEndpoint,
        canManage
          ? 'Uses an lwt_... service token for /api/v1/mcp and /api/v1/render.'
          : 'Only an instance owner (or a group granted token.manage in Permissions) can mint service tokens.',
        el('p', { class: 'flush' },
          showTokens ? el('a', { class: 'btn btn-sm', href: '#/tokens' }, 'Open Access tokens') : null,
          showTokens ? ' ' : null,
          el('a', { href: resolveDocHref('automation-api') }, 'Automation API guide')))));
}

export async function viewAgents(main) {
  let disposed = false, timer, inFlight = false, days = '30';
  const period = el('select', { 'aria-label': 'Agent activity period' }, ...[7, 30, 90].map(n => el('option', { value: n, selected: n === 30 ? 'selected' : null }, `Last ${n} days`)));
  const updated = el('p', { class: 'sub flush', role: 'status' });
  const metrics = el('div'), detail = el('div'), errors = el('div', { role: 'status' });
  const refresh = el('button', { type: 'button', onclick: () => void load(true) }, navIcon('activity'), 'Refresh');
  const connectDisclosure = el('details', { class: 'card compose-section project-disclosure' },
    el('summary', {}, el('span', { class: 'section-h' }, 'Connect an agent')),
    renderAgentConnectGuide());
  main.append(
    headingWithTip('h1', 'Agents', 'See who invited each agent, where it works, and whether its tool calls succeeded. Credentials and document contents stay private.'),
    el('div', { class: 'agent-toolbar' }, field('Activity period', period), refresh, updated),
    connectDisclosure,
    errors, metrics, detail);
  const dispose = () => { disposed = true; clearTimeout(timer); };
  setDisposeAgentView(dispose);
  function render(data, replaceDetail) {
    const s = data.summary;
    metrics.replaceChildren(el('div', { class: 'grid tiles' },
      tile('Agents used', fmt(s.agentsUsed)), tile('Tool calls', fmt(s.toolCalls)), tile('Succeeded', fmt(s.succeeded)), tile('Partially accepted', fmt(s.partial)), tile('Rejected', fmt(s.rejected)),
      tile('In document rooms now', s.connected === null ? 'Unavailable' : fmt(s.connected))),
      ...(s.invited || s.revoked || s.acceptedOps || s.rejectedOps
        ? [el('p', { class: 'sub' }, `${fmt(s.invited)} invitations created · ${fmt(s.revoked)} revoked · ${fmt(s.acceptedOps)} document edits accepted · ${fmt(s.rejectedOps)} rejected`)] : []),
      ...(data.truncated || data.inventoryTruncated ? [el('p', { class: 'agent-coverage' }, `Coverage limited: newest ${fmt(data.limits.events)} agent events and ${fmt(data.limits.agents)} agents. Counts may be lower than the full period. Choose a shorter period or use the audit log for complete history.`)] : []));
    updated.textContent = `Updated ${new Date(data.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · refreshes every 15 seconds`;
    if (!replaceDetail) return;
    const rows = data.agents.map(a => el('tr', {},
      el('td', {}, el('div', { class: 'agent-identity' }, navIcon('agents'), el('div', {}, el('strong', {}, a.label), el('span', { class: 'muted' }, a.lastTool || 'No tool calls yet')))),
      el('td', {}, agentClientCell(a.client, a.clientReportedAt)),
      el('td', {}, a.invitedBy ? actUserObj(a.invitedBy.id, { [a.invitedBy.id]: a.invitedBy.name }) : 'Former member'),
      el('td', {}, ...(a.project ? [el('a', { href: lollyHref(`/#/p?team=${encodeURIComponent(a.project.id)}`) }, a.project.name)] : ['Unavailable project']),
        ...(a.session ? [el('div', { class: 'muted' }, el('a', { href: lollySessionHref(a.session.id) }, a.session.name))] : [])),
      el('td', {}, a.role ? `${a.role === 'editor' ? 'Editor' : 'Viewer'} · ${a.scope === 'document' ? 'document' : a.scope === 'account' ? 'whole account' : 'project'}` : 'Unknown'),
      el('td', {}, el('span', { class: 'agent-state', title: 'Current access is checked again on every tool call.' }, AGENT_STATUS[a.status] || a.status),
        el('div', { class: 'muted' }, a.connected === null ? 'Room presence unavailable' : a.connected ? 'In a document room' : 'Not in a document room'),
        ...(a.expiresAt ? [el('div', { class: 'muted' }, `Expires ${new Date(a.expiresAt).toLocaleString()}`)] : [])),
      el('td', { 'data-sort': a.calls }, el('strong', {}, fmt(a.calls)), ...(a.rejected || a.partial ? [el('div', { class: 'muted' }, `${fmt(a.rejected)} rejected · ${fmt(a.partial)} partial`)] : [])),
      el('td', { 'data-sort': a.lastActivity }, el('time', { datetime: a.lastActivity, title: new Date(a.lastActivity).toLocaleString() }, when(a.lastActivity))),
      el('td', {}, el('a', { class: 'btn', href: `#/activity?category=agent&actor=${encodeURIComponent(a.id)}`, title: `Activity for ${a.label}` }, 'Activity'))));
    const inventory = el('div', { class: 'card' },
      headingWithTip('h2', 'Agents seen in this period',
        'Client identity is the last report in this period. Names and models are supplied by the client, not verified by Lolly. A client name alone does not identify its model. Access belongs to the inviter. An active invitation can still be refused when project permissions, locks or account access change.'),
      ...(rows.length ? [dataTable(['Agent', 'Client / model', 'Invited by', 'Workspace', 'Access', 'Invitation & presence', 'Tool calls', 'Last activity', { label: 'Actions', sort: false }], rows,
        { filter: true, paginate: true, pageSize: 25, csv: true, csvName: 'agent-activity.csv' })] : [el('p', { class: 'empty' }, 'No agents have been invited or used in this period. Invite an agent from a shared project or design session to begin.')]));
    const timeline = el('div', { class: 'card' },
      el('div', { class: 'agent-heading' },
        headingWithTip('h2', 'Recent agent activity', 'Newest 100 events in this period. Tool outcomes include rejected and partially accepted edits.'),
        el('a', { class: 'btn', href: '#/activity?category=agent' }, 'Full timeline')),
      el('ul', { class: 'act-list' }, ...(data.timeline.length ? data.timeline.map(item => agentActivityRow(item, data.names)) : [el('li', { class: 'act-empty' }, 'Agent activity will appear here when an invitation is used.')])));
    const selected = detail.querySelector('[role=tab][aria-selected=true]')?.getAttribute('aria-controls')?.replace('agent-details-', '') || 'agents';
    detail.replaceChildren(sectionTabs('Agent details', [{ id: 'agents', label: 'Agents', count: data.agents.length, content: inventory }, { id: 'activity', label: 'Activity', count: data.timeline.length, content: timeline }], selected).element);
  }
  async function load(manual = false) {
    if (disposed || inFlight || !main.isConnected) return;
    inFlight = true; refresh.disabled = true;
    const requestedDays = days;
    try {
      const data = await api(`/api/v1/agents/activity?days=${requestedDays}`);
      if (disposed || days !== requestedDays) return;
      errors.replaceChildren();
      // Keep table search, sorting and keyboard focus while someone is using it.
      const editing = detail.contains(document.activeElement) || !!detail.querySelector('input[type=search]')?.value;
      render(data, manual || !editing);
    } catch (error) {
      if (!disposed) errors.replaceChildren(el('p', { class: 'sub' }, error.status === 403 ? 'Agent activity needs permission to read the audit log.' : error.status === 401 ? 'Sign in again to see agent activity.' : 'Agent activity could not refresh. Showing the last successful snapshot.', ...(error.status === 401 || error.status === 403 ? [] : [el('button', { type: 'button', onclick: () => void load(true) }, 'Try again')])));
      if (error.status === 401 || error.status === 403) { metrics.replaceChildren(); detail.replaceChildren(); dispose(); }
    } finally {
      inFlight = false; refresh.disabled = false; clearTimeout(timer);
      if (!disposed) {
        if (days !== requestedDays) void load(true); else scheduleRefresh();
      }
    }
  }
  function scheduleRefresh() { timer = setTimeout(() => { if (disposed) return; if (document.visibilityState === 'visible') void load(); else scheduleRefresh(); }, 15_000); }
  period.onchange = () => { days = period.value; void load(true); };
  await load(true);
}

// Settings link to the same routes as search and saved bookmarks.
export const LEGACY_INSTANCE_VIEWS = ['tools', 'catalog', 'providers', 'design', 'brand-pages', 'first-use', 'flags', 'injectables', 'limits'];
export const SETTINGS_SECTIONS = [
  { title: 'Brand and app', items: [
    ['design', 'Review brand colours, typography and design rules.'],
    ['first-use', 'Choose featured tools and utilities, theme defaults and the welcome notice.'],
    ['flags', 'Choose which optional features people can use.'],
    ['injectables', 'Publish banners, resources and extra tools to the app.'],
  ] },
  { title: 'Access and approvals', items: [
    ['grants', 'Allow or deny actions for people and groups.'],
    ['tokens', 'Connect provisioning services and automation.'],
    ['chains', 'Set the review steps for an approval.'],
    ['preview', 'Check what selected groups can access.'],
  ] },
  { title: 'Server', items: [
    ['setup', 'Configure sign-in, storage and server services.'],
    ['limits', 'Check usage limits and where they are set.'],
  ] },
];
export const SETTINGS_ROUTES = SETTINGS_SECTIONS.flatMap(section => section.items.map(([id]) => id)).filter(id => id !== 'design');

export function taskHomeEnabled() {
  return typeof renderHomeTasksView === 'function'
    && typeof isTaskHomeEnabled === 'function'
    && isTaskHomeEnabled(session, typeof localStorage !== 'undefined' ? localStorage : null);
}

export function strictAccessContext() {
  return {
    session,
    canView: (id) => session?.console?.views?.[id] === true,
    canAction: (action) => Array.isArray(session?.console?.actions) && session.console.actions.includes(action),
  };
}

export function consoleRoute(hash) {
  const raw = hash.replace(/^#\/?/, '');
  const qi = raw.indexOf('?');
  let id = (qi >= 0 ? raw.slice(0, qi) : raw) || (taskHomeEnabled() ? 'home' : 'overview');
  const params = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
  if (id === 'instance' && LEGACY_INSTANCE_VIEWS.includes(params.get('tab'))) {
    id = params.get('tab'); params.delete('tab');
  }
  return { id, params };
}

// Limits and quotas (plans/82 M7; Andy, 2026-11-07): every limit Work enforces, with
// its value and where it comes from. Each figure is read by the server from the
// constant or the setting its own check reads, so this page cannot drift from the code.
const LIMIT_SOURCE_WORDS = { configuration: 'Configuration', environment: 'Environment', 'built-in': 'Built-in default' };
function limitValueText(entry) {
  const v = entry.value;
  if (v === null) return 'No cap';
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  if (typeof v === 'string') return entry.unit === 'mode' && /^[a-z]+$/.test(v) ? v.charAt(0).toUpperCase() + v.slice(1) : v;
  const n = Number(v);
  // Whole figures in full: a maximum such as 1,000,000 must not read as "1000K".
  const full = (x) => Number(x).toLocaleString('en');
  switch (entry.unit) {
    case 'bytes': return fmtBytes(n);
    case 'ms': return n >= 86_400_000 && n % 86_400_000 === 0 ? `${full(n / 86_400_000)} ${n === 86_400_000 ? 'day' : 'days'}`
      : n >= 3_600_000 && n % 3_600_000 === 0 ? `${full(n / 3_600_000)} h`
      : n >= 60_000 && n % 60_000 === 0 ? `${full(n / 60_000)} min` : n >= 1000 && n % 1000 === 0 ? `${full(n / 1000)} s` : `${full(n)} ms`;
    case 'seconds': return n >= 86_400 && n % 86_400 === 0 ? `${full(n / 86_400)} ${n === 86_400 ? 'day' : 'days'}`
      : n >= 3600 && n % 3600 === 0 ? `${full(n / 3600)} h` : n >= 60 && n % 60 === 0 ? `${full(n / 60)} min` : `${full(n)} s`;
    case 'days': return n === 0 ? '0 (kept)' : `${full(n)} ${n === 1 ? 'day' : 'days'}`;
    case 'per-minute': return `${full(n)} a minute`;
    case 'per-second': return `${full(n)} a second`;
    case 'rows': return `${full(n)} ${n === 1 ? 'row' : 'rows'}`;
    default: return full(n);
  }
}
export async function viewLimits(main) {
  let data;
  try { data = await api('/api/v1/limits'); }
  catch (e) { main.append(el('h1', {}, 'Limits and quotas'), el('p', { class: 'form-err' }, e.message)); return; }
  const limits = data.limits ?? [];
  const areas = [...new Set(limits.map((l) => l.area))];
  const changed = limits.filter((l) => l.source !== 'built-in').length;
  const search = el('input', { type: 'search', placeholder: 'Find a limit', 'aria-label': 'Find a limit', autocomplete: 'off' });
  const none = el('p', { class: 'empty', role: 'status', hidden: '' }, 'No limits match.');
  // One line for each area. A search opens the areas that hold a match.
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    let shown = 0;
    for (const card of main.querySelectorAll('.limits-area')) {
      const inArea = card.querySelector('h2').textContent.toLowerCase().includes(query);
      let found = 0;
      for (const row of card.querySelectorAll('tr[data-limit]')) {
        row.hidden = !inArea && !row.textContent.toLowerCase().includes(query);
        if (!row.hidden) found++;
      }
      card.hidden = !found;
      card.open = !!query && found > 0;
      shown += found;
    }
    none.hidden = shown > 0;
  });
  main.append(
    headingWithTip('h1', 'Limits and quotas', 'Agent tokens show their own limits on each programme’s Agent tokens card.'),
    el('p', { class: 'sub' }, `${fmt(limits.length)} limits, ${fmt(changed)} set by configuration or the environment.`),
    search, none,
    ...areas.map((area) => el('details', { class: 'card limits-area' },
      el('summary', {}, el('h2', { class: 'flush' }, area),
        el('span', { class: 'muted' }, fmt(limits.filter((l) => l.area === area).length))),
      // Two columns, so a phone keeps the value and its source beside the limit.
      dataTable(['Limit', 'Value and source'], limits.filter((l) => l.area === area).map((l) => el('tr', { 'data-limit': l.id },
        el('td', {}, el('div', { class: 'cell-lines' }, el('span', {}, l.label), l.note ? el('span', { class: 'muted' }, l.note) : null, el('span', { class: 'muted mono limit-id' }, l.id))),
        el('td', {}, el('div', { class: 'cell-lines' }, el('strong', {}, limitValueText(l)),
          l.source === 'built-in' ? el('span', { class: 'muted' }, LIMIT_SOURCE_WORDS[l.source]) : el('span', { class: 'status review' }, LIMIT_SOURCE_WORDS[l.source] ?? l.source))))),
      // Every limit stays on the page: no pager hides the later rows of a long area.
      { filter: false, paginate: false }))));
}

export async function viewInstance(main, params) {
  main.append(headingWithTip('h1', 'Settings', 'Manage your organisation’s brand, access and app configuration.'));
  // The release this deployment runs, and a newer one with its upgrade steps.
  const updates = await releaseUpdates();
  if (updates) main.append(releaseCard(updates, updateDeps()));
  if (params?.get?.('tab')) {
    main.append(el('p', { class: 'empty' }, 'That settings section is not available. Choose a section below.'));
  }
  for (const section of SETTINGS_SECTIONS) {
    const items = section.items.filter(([id]) => canView(id));
    if (!items.length) continue;
    main.append(el('section', { class: 'settings-section', 'aria-label': section.title },
      el('h2', {}, section.title),
      el('div', { class: 'settings-grid' }, ...items.map(([id, description]) =>
        el('a', { class: 'settings-link', href: `#/${id}` }, navIcon(id),
          el('span', {}, el('strong', {}, VIEWS[id].title), el('span', { class: 'muted' }, description)))))));
  }
}

// Read the live value of a chrome token (resolves the pack override + theme).
function dsVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function dsSwatch(label, varName) {
  const val = dsVar(varName);
  return el('div', { class: 'ds-swatch' },
    el('span', { class: 'ds-chip', style: `background:${val || 'transparent'}` }),
    el('div', {}, el('div', { class: 'ds-name' }, label), el('div', { class: 'ds-val mono' }, val || '—')));
}
// One palette swatch for a real pack token: the resolved colour, its leaf name,
// dotted token path, and value — so the tab is a faithful reference of the pack.
function tokenSwatch({ path, value }) {
  return el('div', { class: 'ds-swatch' },
    el('span', { class: 'ds-chip', style: `background:${value}` }),
    el('div', {},
      el('div', { class: 'ds-name' }, path.split('.').pop()),
      el('div', { class: 'ds-val mono', title: path }, path),
      el('div', { class: 'ds-val mono' }, value)));
}

// Every leaf in a flattened token map that reads as a CSS colour — explicit
// $type:color, or an untyped value the browser accepts (skips dimensions, font
// names, etc.). This is the pack's ACTUAL design system, not console chrome.
export function tokenColorRows(map) {
  const rows = [];
  for (const [path, entry] of Object.entries(map)) {
    if (entry.type && entry.type !== 'color') continue;
    const value = entry.resolved ?? entry.raw;
    if (typeof value !== 'string' || !value.trim()) continue;
    if (!resolveCssColor(value)) continue;
    rows.push({ path, value: value.trim() });
  }
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

// The design-system tab: a read-only reference of the active brand's tokens,
// read from the mounted pack (the same tokens the tools consume) so it matches
// the Lolly shell's design view. Falls back to the console's own chrome tokens
// only when no pack tokens are mounted. Owner/admin also gets the /start editor.
export async function viewDesignSystem(main) {
  const unlocked = canAction('brand.switch');
  const brand = await loadBrandTokenMaps().catch(() => null);
  // Brand profiles (plans/29): a profile-aware pack carries several brands, one
  // active via the catalog symlink. Show which is active; owner/admin can switch
  // the whole deploy — re-theming the console, sign-in and the tools at once.
  const profiles = await api('/api/v1/brand/profiles').catch(() => null);
  // Token sets federated live from connected sources (Penpot). Surfaced read-only so
  // /design inherits from the connected design system (plans/30 §5).
  const sources = await loadSourceTokenSets().catch(() => []);
  const profileCard = brandSourcesCard(profiles, { el, api, toast, changed: async () => { await applyPackTheme(); route(); } });
  const managedRulesCard = brandRulesCard(await api('/api/v1/brand/rules').catch(() => null), { el, api, toast, changed: route });
  const editsCard = canAction('brand.edit')
    ? brandEditsCard(await api('/api/v1/brand/edits').catch(() => null), { el, api, toast, changed: async () => { await applyPackTheme(); route(); }, relTime, armConfirmButton, lollyHref, chainsHref: '#/chains', fleetHref: '#/fleet', approvalsHref: '#/approvals' })
    : null;
  const sourceCard = sources.length ? el('div', { class: 'card stack' },
    headingWithTip('h2', 'Design tokens from connected sources',
      'Token sets read live from your connected design sources, such as Penpot. They are read-only here, and the active brand still comes from the mounted pack. To keep a set as a snapshot, use Search & import on the Sources tab.'),
    ...sources.map((s) => el('div', { class: 'ds-group' },
      el('div', { class: 'list-bar' },
        el('div', { class: 'detail-h' }, s.name),
        el('span', { class: 'muted mono' }, `${s.provider} · ${s.rows.length} colour token${s.rows.length === 1 ? '' : 's'}`)),
      s.rows.length
        ? el('div', { class: 'ds-grid' }, ...s.rows.slice(0, 24).map(tokenSwatch))
        : el('p', { class: 'sub flush' }, 'No colour tokens in this set.'))) ) : null;
  const lightRows = brand ? tokenColorRows(brand.maps.light) : [];
  // Dark section shows only tokens whose value actually differs from light —
  // shared base colours aren't repeated, so it reads as "what dark changes".
  const lightByPath = new Map(lightRows.map((r) => [r.path, r.value]));
  const darkRows = brand && brand.maps.dark !== brand.maps.light
    ? tokenColorRows(brand.maps.dark).filter((r) => lightByPath.get(r.path) !== r.value)
    : [];
  const branded = lightRows.length > 0;
  const fontSans = dsVar('--font-sans') || dsVar('--font-sys');
  const fontMono = dsVar('--font-mono') || dsVar('--font-mono-sys');

  const typographyCard = el('div', { class: 'card stack' }, el('h2', {}, 'Typography'),
    el('div', { class: 'ds-type', style: `font-family:${fontSans}` }, 'The quick brown fox jumps over the lazy dog — 0123456789'),
    el('div', { class: 'ds-type mono', style: `font-family:${fontMono}` }, 'const lolly = { render: "on-device" };'),
    el('p', { class: 'sub flush' }, `Sans: ${fontSans.split(',')[0].replace(/["']/g, '')} · Mono: ${fontMono.split(',')[0].replace(/["']/g, '')}`));

  const editorCard = unlocked
    ? el('div', { class: 'card stack' },
        el('div', { class: 'list-bar' },
          headingWithTip('h2', 'Brand editor', canAction('brand.edit')
            ? 'Open the design system in Lolly and choose Edit for this instance to send colours, colour roles and the brand page address here. Anything else, such as type or logos, stays in your local Lolly copy until an operator updates the mounted source, validates it and redeploys.'
            : 'Open the design system editor in Lolly to change palette, type and tokens. Edits stay in your local Lolly copy. Sending colours here needs the right to edit this instance.'),
          el('a', { class: 'btn', href: lollyHref('/#/start'), target: '_blank', rel: 'noopener' }, 'Open in Lolly ↗')))
    : el('div', { class: 'card' },
        headingWithTip('h2', 'Brand editor', 'Editing is disabled for this managed brand. An owner can change the deployment brand.'));

  if (!branded) {
    // No pack tokens mounted (blank brand / no pack / unreadable): show the
    // console's own resolved chrome tokens, labelled honestly as chrome.
    const chrome = [
      ['Accent', '--accent'], ['On accent', '--on-accent'], ['Page', '--plane'], ['Surface', '--surface'],
      ['Ink', '--ink'], ['Muted', '--muted'], ['Grid', '--grid'],
      ['Series 1', '--series-1'], ['Series 2', '--series-2'], ['Series 3', '--series-3'],
      ['Good', '--good'], ['Warning', '--warning'], ['Serious', '--serious'], ['Critical', '--critical'],
    ];
    main.replaceChildren(
      el('h1', {}, 'Design system'),
      el('p', { class: 'sub' }, 'No design tokens are readable here, so what follows is the console’s own colour and type rather than the deployment design system. A pack that carries a tokens file fills this in.'),
      ...(editsCard ? [editsCard] : []),
      ...(profileCard ? [profileCard] : []),
      ...(managedRulesCard ? [managedRulesCard] : []),
      el('div', { class: 'card' }, el('h2', {}, 'Chrome palette'),
        el('div', { class: 'ds-grid' }, ...chrome.map(([n, v]) => dsSwatch(n, v)))),
      typographyCard,
      el('div', { class: 'card stack' }, el('h2', {}, 'Shape'),
        el('div', { class: 'ds-shape' },
          ...['--radius-sm', '--radius', '--radius-lg', '--radius-pill'].map((r) =>
            el('div', { class: 'ds-shape-box', style: `border-radius:${dsVar(r)}` }, el('span', {}, dsVar(r)))))),
      ...(sourceCard ? [sourceCard] : []),
      editorCard);
    return;
  }

  // Group tokens by family (first two path segments, e.g. color.brand) so a big
  // palette reads as a structured system instead of one flat wall of swatches.
  const groupedSwatches = (rows) => {
    const buckets = new Map();
    for (const r of rows) {
      const key = r.path.split('.').slice(0, 2).join('.') || 'other';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(r);
    }
    return [...buckets.entries()].map(([name, group]) =>
      el('details', { class: 'ds-group ds-family' },
        el('summary', {}, el('span', { class: 'ds-family-name' }, name),
          el('span', { class: 'ds-strip', 'aria-hidden': 'true' }, ...group.slice(0, 16).map((r) => el('span', { style: `background:${r.value}` }))),
          el('span', { class: 'muted' }, String(group.length))),
        el('div', { class: 'ds-grid' }, ...group.map(tokenSwatch))));
  };

  const cards = [
    el('div', { class: 'card stack' },
      el('h2', {}, brand.name ? `Palette: ${brand.name}` : 'Palette'),
      el('p', { class: 'sub' }, `${lightRows.length} colour tokens, resolved exactly as the tools read them.`),
      ...groupedSwatches(lightRows)),
  ];
  if (darkRows.length) {
    cards.push(el('div', { class: 'card stack' },
      el('h2', {}, 'Palette: dark theme'),
      el('p', { class: 'sub' }, `${darkRows.length} tokens the dark theme overrides.`),
      ...groupedSwatches(darkRows)));
  }
  cards.push(typographyCard);

  main.replaceChildren(
    headingWithTip('h1', 'Design system', unlocked
      ? 'The active brand’s design tokens, the same tokens the tools consume. Edit them in the Lolly brand editor below.'
      : 'The active brand’s design tokens, the same tokens the tools consume. This deployment’s brand is centrally managed.'),
    ...(editsCard ? [editsCard] : []),
    ...(profileCard ? [profileCard] : []),
    ...(managedRulesCard ? [managedRulesCard] : []),
    ...cards,
    ...(sourceCard ? [sourceCard] : []),
    editorCard);
}

// The Feature-flags tab: the control plane's default state + toggle visibility
// for the shell's per-user feature flags (server: /api/v1/policy/flags). Each
// row is two selects; a change PUTs and re-renders from the returned catalogue.
