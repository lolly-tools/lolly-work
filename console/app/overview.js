/** Overview and Activity. */
import { shouldShowBanner, updateNotice } from '../update-notice.js';
import { announce, api, el, fmt, fmtDuration, toast, when } from './page.js';
import { canAction, canView, lollyHref, lollySessionHref, navIcon, noteWaitingCount } from '../app.js';
import { searchSelect, workspaceName } from './people.js';
import { field, headingWithTip, helpTip } from './table.js';
import { relTime } from './approvals.js';
import { copyButton } from './users.js';
import { SERIES, activityHeader, hbarChart, lineChart, tile } from './charts.js';
import { fleetChartRows, shellColorOf } from './theme-tokens.js';

// ── activity feed (plans/09/11) ─────────────────────────────────────────────
// A linear, human-readable timeline over the audit log + attributed usage
// telemetry. Every noun is a link: a person → People focused on them; a tool or
// session → deep into that tool in Lolly (with the session's settings); a
// project → its Lolly folder; a governance object → its console view. Clicking a
// date or a type filters the feed. Deep-link targets:
//   app (Lolly, served at /): tool → /t/<id> · saved session → /#/team/<id>
//                              project → /#/p/<id>
//   console (hash routes):     person → #/users?focus=<id> · link → #/links · etc.
// Reader-facing names for the audit categories. The keys below are code
// identifiers; the filter and the row tags print these instead.
const ACT_CAT_LABEL = {
  link: 'Share links', render: 'Renders', session: 'Sessions', project: 'Projects',
  catalog: 'Catalog', provider: 'Providers', grant: 'Grants', group: 'Groups',
  user: 'People', approval: 'Approvals', chain: 'Approval chains', message: 'Messages',
  auth: 'Sign-ins', telemetry: 'Telemetry', guest: 'Guests', collab: 'Collab',
  invite: 'Invitations', access: 'Access requests', agent: 'Agents', placement: 'Placements',
};
const ACT_CAT_ICON = {
  link: 'links', render: 'tools', session: 'projects', project: 'projects',
  catalog: 'catalog', provider: 'providers', grant: 'grants', group: 'users',
  user: 'users', approval: 'approvals', chain: 'approvals', message: 'messages',
  auth: 'users', telemetry: 'overview', guest: 'users', collab: 'projects',
  invite: 'users', access: 'users', agent: 'agents', placement: 'placements',
};
const CONSOLE_VIEW_OF = {
  link: 'links', placement: 'placements', session: 'projects', project: 'projects', tool: 'tools',
  provider: 'providers', grant: 'grants', group: 'users', user: 'users',
  approval: 'approvals', chain: 'approvals', asset: 'catalog', message: 'messages',
  invitation: 'users', request: 'users',
};
// Why a sign-in was refused (auth.denied `reason`), in words.
const DENIED_REASON = {
  'not-invited': 'not invited',
  'not-admitted': 'not admitted',
  'email-unverified': 'email address not verified',
  disabled: 'account turned off',
  'hosted-domain': 'outside the allowed organisation',
  tenant: 'outside the allowed organisation',
  'owner-link-required': 'an owner needs a sign-in link from another owner',
};
function actShort(id) { return id && id.length > 16 ? `${id.slice(0, 13)}…` : (id || ''); }
function actSubjRef(subject) {
  if (!subject) return null;
  const i = subject.indexOf(':');
  return i < 0 ? { type: subject, id: '' } : { type: subject.slice(0, i), id: subject.slice(i + 1) };
}
function actAnchor(href, label, title) { return el('a', { class: 'act-obj', href, title: title || String(label) }, label); }
// Deep links into the Lolly app (real navigation away from the console).
export function actToolObj(id) { return actAnchor(lollyHref(`/t/${encodeURIComponent(id)}`), id, `Open ${id} in Lolly`); }
export function actSessionObj(id, toolId) {
  return actAnchor(lollySessionHref(id), actShort(id), 'Open this session in Lolly');
}
export function actProjectObj(id) { return actAnchor(lollyHref(`/#/p?team=${encodeURIComponent(id)}`), actShort(id), 'Open this project in Lolly'); }
// Console deep links (hash → routed in-place).
function actConsoleObj(type, id, label) { return actAnchor(`#/${CONSOLE_VIEW_OF[type] ?? 'overview'}`, label ?? actShort(id), id); }
export function actUserObj(id, names) { return actAnchor(`#/users?focus=${encodeURIComponent(id)}`, (names && names[id]) || actShort(id), 'Open in People'); }
// Fixed local marks: client-provided URLs and icons are never loaded.
const AGENT_CLIENTS = {
  claude: ['Claude', 'CL'], codex: ['Codex', 'CX'], gemini: ['Gemini', 'GM'], qwen: ['Qwen', 'QW'], glm: ['GLM', 'GL'], deepseek: ['DeepSeek', 'DS'], openai: ['OpenAI', 'AI'],
  jev: ['Jev', 'JV'], laya: ['Laya', 'LY'], kolibri: ['Kolibri', 'KB'], mistral: ['Mistral', 'MI'], cursor: ['Cursor', 'CU'], copilot: ['GitHub Copilot', 'CP'],
  opencode: ['OpenCode', 'OC'], cline: ['Cline', 'CN'], roo: ['Roo Code', 'RC'], windsurf: ['Windsurf', 'WS'], openclaw: ['OpenClaw', 'CW'], goose: ['Goose', 'GS'],
  continue: ['Continue', 'CT'], aider: ['Aider', 'AD'], 'amazon-q': ['Amazon Q', 'AQ'], droid: ['Factory Droid', 'FD'], kimi: ['Kimi', 'KM'], grok: ['Grok', 'GK'], llama: ['Llama', 'LM'], vscode: ['VS Code', 'VS'], other: ['Other client', 'AG'],
};
function agentClientMark(client, extraClass = '') {
  const family = Object.hasOwn(AGENT_CLIENTS, client?.family) ? client.family : 'other';
  const [label, mark] = AGENT_CLIENTS[family];
  return el('span', { class: `agent-client-mark agent-client-mark--${family} ${extraClass}`, 'aria-hidden': 'true', title: `${label} · reported by client` }, mark);
}
function agentClientLabel(client) {
  if (!client) return 'Not reported';
  const family = Object.hasOwn(AGENT_CLIENTS, client.family) ? client.family : 'other';
  return family === 'other' ? client.title || client.name || 'Client not reported' : AGENT_CLIENTS[family][0];
}
function agentModelLabel(client) {
  if (!client?.model) return '';
  const label = Object.hasOwn(AGENT_CLIENTS, client.modelFamily) && client.modelFamily !== 'other' ? AGENT_CLIENTS[client.modelFamily][0] : '';
  return label && client.model.toLowerCase() !== label.toLowerCase() ? `${label} · ${client.model}` : client.model;
}
export function agentClientCell(client, reportedAt) {
  if (!client) return el('span', { class: 'muted' }, 'Not reported');
  const name = client.name || client.title;
  return el('div', { class: 'agent-client' }, agentClientMark(client), el('div', {},
    el('strong', {}, agentClientLabel(client)),
    ...(name ? [el('span', { class: 'muted' }, name, client.version ? ` · v${client.version}` : '')] : []),
    ...(client.model ? [el('span', { class: 'agent-model' }, `Model: ${agentModelLabel(client)}`, client.provider ? ` (${client.provider})` : '')] : []),
    el('span', { class: 'muted', title: reportedAt ? `Last reported ${new Date(reportedAt).toLocaleString()}` : null }, 'Client-reported')));
}
function actActorObj(actor, names) {
  const name = (actor.id && names && names[actor.id]) || actor.name;
  return actor.kind === 'user' && actor.id
    ? actAnchor(`#/users?focus=${encodeURIComponent(actor.id)}`, name, 'Open in People')
    : el('span', { class: 'act-actor' }, name);
}
function actPrincipalObj(pr, names) {
  if (!pr || pr === '*') return 'everyone';
  const i = pr.indexOf(':'); const kind = pr.slice(0, i); const id = pr.slice(i + 1);
  if (kind === 'user') return actUserObj(id, names);
  if (kind === 'group') return actConsoleObj('group', id, id);
  return pr;
}
// An address or name in bold, "Someone" when the row has none.
const bold = (text) => el('b', {}, text || 'Someone');
// Nodes joined as "a, b and c".
function listNodes(nodes) {
  return nodes.flatMap((n, i) => (i === 0 ? [n] : [i === nodes.length - 1 ? ' and ' : ', ', n]));
}
// Build the linear sentence for one item as a flat array of text + link nodes.
export function activityLine(item, names) {
  const p = item.payload || {};
  const email = typeof p.email === 'string' && (p.email.startsWith('email:') || p.email === '[email omitted]') ? null : p.email;
  const s = actSubjRef(item.subject);
  const out = [actActorObj(item.actor, names)];
  if (item.actor.kind === 'agent' && item.actor.client) out.push(' ', el('span', { class: 'agent-client-tag', title: 'Reported on this request; not verified by Lolly.' }, agentClientLabel(item.actor.client), ...(item.actor.client.model ? [` · ${agentModelLabel(item.actor.client)}`] : [])));
  if (item.actor.kind === 'agent' && item.actor.invitedBy) out.push(' (invited by ', actUserObj(item.actor.invitedBy.id, names), ')');
  out.push(' ');
  const push = (...xs) => out.push(...xs);
  switch (item.action) {
    case 'auth.login': push('signed in', p.provider ? ` via ${p.provider}` : ''); break;
    case 'auth.password.link.issue': push('issued a ', p.purpose === 'reset' ? 'password' : 'sign-in', ' link for ', el('b', {}, email || 'someone')); break;
    case 'auth.password.set': push('set the password for ', el('b', {}, email || 'an account')); break;
    case 'link.create': push('created a ', el('b', {}, `${p.kind || 'share'} link`), p.toolId ? [' for ', actToolObj(p.toolId)] : '', s ? [': ', actConsoleObj('link', s.id, 'link')] : ''); break;
    case 'link.revoke': push('revoked ', actConsoleObj('link', s?.id, 'a link')); break;
    case 'session.create': push('created a session', p.toolId ? [' of ', actToolObj(p.toolId)] : '', s ? [': ', actSessionObj(s.id, p.toolId)] : '', p.projectId ? [' in ', actProjectObj(p.projectId)] : ''); break;
    case 'session.update': push('edited ', s ? actSessionObj(s.id, p.toolId) : 'a session', p.toolId ? [' of ', actToolObj(p.toolId)] : ''); break;
    case 'session.delete': push('deleted a session', p.toolId ? [' of ', actToolObj(p.toolId)] : ''); break;
    case 'sessions.bulk': push('bulk-edited sessions'); break;
    case 'project.create': push('created project ', s ? actProjectObj(s.id) : ''); break;
    case 'project.update': push('updated project ', s ? actProjectObj(s.id) : ''); break;
    case 'render.export': push(p.destination === 'download' ? 'downloaded ' : 'exported ', el('b', {}, p.format || 'a file'), p.toolId ? [' from ', actToolObj(p.toolId)] : ''); break;
    case 'tool.open': push('opened ', p.toolId ? actToolObj(p.toolId) : 'a tool'); break;
    case 'catalog.asset-use': push('used asset ', s ? actConsoleObj('asset', s.id, actShort(s.id)) : (p.assetId || '')); break;
    case 'catalog.provider.create': push('connected provider ', s ? actConsoleObj('provider', s.id) : '', p.kind ? ` (${p.kind})` : ''); break;
    case 'catalog.provider.update': push('updated provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.sync': push('synced provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.enable': push('enabled provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.disable': push('disabled provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.delete': push('removed provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.provider.credential': push('set credentials on provider ', s ? actConsoleObj('provider', s.id) : ''); break;
    case 'catalog.expire': push('set expiry on asset ', s ? actConsoleObj('asset', s.id, actShort(s.id)) : ''); break;
    case 'catalog.revoke': push('revoked asset ', s ? actConsoleObj('asset', s.id, actShort(s.id)) : ''); break;
    case 'grant.create': push('granted ', el('b', {}, p.action || 'access'), p.resource && p.resource !== '*' ? [' on ', el('span', { class: 'mono' }, p.resource)] : '', p.principal ? [' to ', actPrincipalObj(p.principal, names)] : ''); break;
    case 'grant.delete': push('removed a grant of ', el('b', {}, p.action || 'access'), p.principal ? [' from ', actPrincipalObj(p.principal, names)] : ''); break;
    case 'group.create': push('created local group ', s ? actConsoleObj('group', s.id, s.id) : ''); break;
    case 'group.delete': push('deleted local group ', s ? s.id : ''); break;
    case 'user.local-groups': push('changed group membership for ', s ? actUserObj(s.id, names) : 'a user'); break;
    case 'user.disable': push('locked out ', s ? actUserObj(s.id, names) : 'a user'); break;
    case 'user.enable': push('restored ', s ? actUserObj(s.id, names) : 'a user'); break;
    case 'approval.submit': push('requested ', actConsoleObj('approval', s?.id, 'an approval')); break;
    case 'approval.approve': push('approved ', actConsoleObj('approval', s?.id, 'a request')); break;
    case 'approval.reject': push('rejected ', actConsoleObj('approval', s?.id, 'a request')); break;
    case 'approval.withdraw': push('withdrew ', actConsoleObj('approval', s?.id, 'an approval')); break;
    case 'message.send': push('sent ', actConsoleObj('message', s?.id, `a ${p.kind || ''} message`.replace(/\s+/g, ' ')), p.severity ? ` (${p.severity})` : ''); break;
    case 'policy.overlay.edit': push('edited tool policy for ', s ? actToolObj(s.id) : 'a tool'); break;
    case 'chain.edit': push('edited approval chain ', s ? actConsoleObj('chain', s.id, s.id) : ''); break;
    case 'telemetry.consent': push('updated their telemetry consent'); break;
    case 'guest.admit': push('joined via ', actConsoleObj('link', s?.id, 'a guest link'), p.name ? ` as ${p.name}` : ''); break;
    case 'render.denied': push('was blocked from ', p.toolId ? actToolObj(p.toolId) : 'a render', p.code ? ` (${p.code})` : ''); break;
    case 'agent.invite':
    case 'agent.project-invite': push('invited ', bold(p.agentLabel || 'an agent'), ' to ', s?.type === 'session' ? actSessionObj(s.id) : s ? actProjectObj(s.id) : 'a project'); break;
    case 'agent.account-invite': push('invited ', bold(p.agentLabel || 'an agent'), ' to act across their whole account'); break;
    case 'agent.revoke':
    case 'agent.account-revoke':
    case 'agent.project-revoke': push('revoked ', bold(p.agentLabel || 'an agent'), '’s invitation'); break;
    case 'agent.connect': push('connected to ', s?.type === 'session' ? actSessionObj(s.id, 'design') : s ? actProjectObj(s.id) : 'the workspace'); break;
    case 'agent.disconnect': push('disconnected from ', s?.type === 'session' ? actSessionObj(s.id, 'design') : s ? actProjectObj(s.id) : 'the workspace'); break;
    case 'agent.tool-call': push(p.outcome === 'rejected' ? 'was refused ' : p.outcome === 'partial' ? 'partially completed ' : 'used ', bold(p.tool), p.code ? ` (${p.code})` : ''); break;
    case 'agent.project-write': push('ran ', bold(p.tool), ' in ', s ? actProjectObj(s.id) : 'a project'); break;
    case 'mcp.connect': push('connected over MCP'); break;
    case 'mcp.tool-call': push(p.outcome === 'rejected' ? 'was refused ' : 'used ', bold(p.tool), ' over MCP', p.code ? ` (${p.code})` : ''); break;
    case 'collab.invite': push('invited ', p.invitee ? actUserObj(p.invitee, names) : 'a teammate', ' to co-edit ', s ? actSessionObj(s.id, p.toolId) : 'a session'); break;
    // Invitations and access requests (plans/74 invite spec 4.4). A step
    // taken before anyone is admitted is audited as `anonymous`, which the
    // feed names "the system", so those sentences lead with the address.
    case 'invite.create': push('invited ', bold(email), p.projects?.length ? [' to ', ...listNodes(p.projects.map((x) => actProjectObj(x.projectId)))] : ''); break;
    case 'invite.extend': push('added ', p.project?.projectId ? actProjectObj(p.project.projectId) : 'a project', ' to the invitation for ', bold(email)); break;
    case 'invite.accept': push('accepted the invitation for ', bold(email)); break;
    case 'invite.revoke': push('revoked the invitation for ', bold(email)); break;
    case 'invite.link': push('made a new invite link for ', bold(email)); break;
    case 'invite.open': out[0] = 'Someone'; push('opened ', email ? ['the invitation for ', bold(email)] : 'an invitation'); break;
    case 'invite.wrong-account': out[0] = bold(email); push('opened an invitation with another account'); break;
    case 'invite-link.create': push(p.toolId ? 'made an invite link to a tool' : 'made an invite link', p.maxPeople ? ` for up to ${p.maxPeople} people` : ''); break;
    case 'invite-link.update': push('changed an invite link'); break;
    case 'invite-link.revoke': push('turned off an invite link'); break;
    case 'invite-link.join': out[0] = bold(email); push('joined with an invite link'); break;
    case 'auth.denied': out[0] = bold(email); push('could not sign in', p.reason ? ` (${DENIED_REASON[p.reason] ?? p.reason.replace(/-/g, ' ')})` : ''); break;
    case 'access.request':
      if (p.kind === 'project') push(p.role === 'editor' ? 'asked to edit ' : 'asked to view ', p.projectId ? actProjectObj(p.projectId) : 'a project');
      else {
        if (item.actor?.kind !== 'user') out[0] = bold(email);
        push(p.kind === 'join' ? `asked to join ${workspaceName()}` : 'asked to use their own account for an invitation');
      }
      break;
    case 'access.request.held': out[0] = bold(email); push('asked again, and the request limit held it'); break;
    case 'access.approve': push('approved a request from ', bold(email)); break;
    case 'access.decline': push('declined a request from ', bold(email)); break;
    case 'access.withdraw': if (item.actor?.kind !== 'user') out[0] = 'Someone'; push('withdrew a request'); break;
    case 'access.supersede': push('closed a request, because the person got access another way'); break;
    default: push(item.action.replace(/\./g, ' '), s ? [' ', actConsoleObj(s.type, s.id)] : '');
  }
  return out;
}
// A small square marker per row: the pack's tool/asset preview when one exists
// (in-instance /catalog/ path only), else a category-icon badge. Air-gap-safe.
export function activityThumb(item) {
  if (item.actor?.kind === 'agent' && item.actor.client) return agentClientMark(item.actor.client, 'act-thumb');
  const iconId = ACT_CAT_ICON[item.category] || 'overview';
  const badge = el('span', { class: 'act-thumb act-thumb--badge' }, navIcon(iconId));
  const p = item.payload || {};
  const s = actSubjRef(item.subject);
  const thumbId = p.toolId || (s && s.type === 'tool' && s.id) || (s && s.type === 'asset' && s.id) || p.assetId;
  if (thumbId) {
    const img = el('img', { class: 'act-thumb act-thumb--img', loading: 'lazy', alt: '', src: `/catalog/previews/${encodeURIComponent(thumbId)}.svg` });
    img.addEventListener('error', () => img.replaceWith(badge));
    return img;
  }
  return badge;
}

async function renderActivityFeed(host, params = new URLSearchParams()) {
  const state = { category: params.get('category') || '', actor: params.get('actor') || '', group: params.get('group') || '', day: params.get('day') || '', q: params.get('q') || '', nextBefore: null };
  let names = {};
  const list = el('ul', { class: 'act-list' });
  const moreWrap = el('div', { class: 'act-more' });

  function query(before) {
    const p = new URLSearchParams();
    for (const [k, v] of [['category', state.category], ['actor', state.actor], ['group', state.group], ['day', state.day], ['q', state.q]]) if (v) p.set(k, v);
    if (before) p.set('before', before);
    p.set('limit', '40');
    return p.toString();
  }
  const fetchPage = (reset) => api(`/api/v1/activity?${query(reset ? null : state.nextBefore)}`);

  // Controls need the facets (types, people) + the group list, so fetch the
  // first page and the groups before building the filter bar.
  let first, groups;
  try {
    [first, groups] = await Promise.all([
      fetchPage(true),
      api('/api/v1/groups').then((r) => r.groups ?? []).catch(() => []),
    ]);
  } catch (e) {
    host.replaceChildren(el('p', { class: 'sub' }, e.status === 403
      ? 'Activity access follows the deployment policy and audit permissions.'
      : `Activity did not load: ${e.message}`));
    return;
  }
  names = { ...names, ...(first.names || {}) };
  state.nextBefore = first.nextBefore;

  const search = el('input', { type: 'search', placeholder: 'Search activity…', 'aria-label': 'Search activity' });
  search.value = state.q;
  let deb; search.oninput = () => { clearTimeout(deb); deb = setTimeout(() => { state.q = search.value.trim(); reload(); }, 250); };
  const catSel = el('select', { 'aria-label': 'Filter by type' },
    el('option', { value: '' }, 'All types'),
    ...(state.category && !first.categories.some(c => c.key === state.category) ? [el('option', { value: state.category }, ACT_CAT_LABEL[state.category] || state.category)] : []),
    ...first.categories.map((c) => el('option', { value: c.key }, `${ACT_CAT_LABEL[c.key] ?? c.key} (${c.count})`)));
  catSel.value = state.category;
  catSel.onchange = () => { state.category = catSel.value; reload(); };
  // People and groups can be long lists → searchable comboboxes.
  const personBox = searchSelect(first.actors.map((a) => ({ value: a.id, label: a.name })),
    { placeholder: 'Anyone', strict: true, onchange: (v) => { state.actor = v; reload(); } });
  const groupBox = searchSelect(groups.map((g) => ({ value: g.name, label: g.name })),
    { placeholder: 'Any group', onchange: (v) => { state.group = v; reload(); } });
  personBox.set(state.actor); groupBox.set(state.group);
  const dayInput = el('input', { type: 'date', 'aria-label': 'Filter by day' });
  dayInput.value = state.day;
  dayInput.onchange = () => { state.day = dayInput.value; reload(); };
  const clearBtn = el('button', { class: 'link-btn', onclick: () => {
    state.category = state.actor = state.group = state.day = state.q = '';
    search.value = ''; catSel.value = ''; personBox.set(''); groupBox.set(''); dayInput.value = '';
    reload();
  } }, 'Clear');
  const bar = el('div', { class: 'act-bar' },
    field('Search', search), field('Type', catSel), field('Person or agent', personBox.node),
    field('Group', groupBox.node), field('Day', dayInput),
    el('div', { class: 'act-bar-clear' }, clearBtn));

  function activityRow(item) {
    const time = el('button', { class: 'act-time', title: 'Filter to this day',
      'aria-label': `Filter to ${item.at.slice(0, 10)}`,
      onclick: () => { state.day = item.at.slice(0, 10); dayInput.value = state.day; reload(); } }, when(item.at));
    const tag = el('button', { class: 'act-tag', title: `Filter to ${item.category}`,
      'aria-label': `Filter to ${item.category}`,
      onclick: () => { state.category = item.category; catSel.value = item.category; reload(); } }, item.category);
    return el('li', { class: 'act-row' },
      activityThumb(item),
      el('div', { class: 'act-body' },
        el('div', { class: 'act-line' }, ...activityLine(item, names).flat(Infinity).filter((x) => x !== '' && x != null)),
        el('div', { class: 'act-meta' }, time, tag)));
  }

  function render(data, reset) {
    names = { ...names, ...(data.names || {}) };
    state.nextBefore = data.nextBefore;
    if (reset) list.replaceChildren();
    for (const item of data.items) list.append(activityRow(item));
    if (reset && !list.children.length) list.append(el('li', { class: 'act-empty' }, 'No activity matches these filters.'));
    if (reset) announce(list.children.length && !list.querySelector('.act-empty') ? `${list.children.length} activity items` : 'No activity matches these filters');
    moreWrap.replaceChildren(state.nextBefore ? el('button', { onclick: loadMore }, 'Load more') : null);
  }
  const retry = (fn) => el('p', { class: 'sub flush' }, el('button', { onclick: fn }, 'Try again'));
  async function reload() {
    moreWrap.replaceChildren(el('span', { class: 'sub flush' }, 'Loading…'));
    try { render(await fetchPage(true), true); }
    catch { list.replaceChildren(el('li', { class: 'act-empty' }, 'Couldn’t load activity.')); moreWrap.replaceChildren(retry(reload)); }
  }
  async function loadMore() {
    try { render(await fetchPage(false), false); }
    catch { moreWrap.replaceChildren(retry(loadMore)); }
  }

  host.replaceChildren(bar, list, moreWrap);
  render(first, true);
}

// The release notice's helpers (update-notice.js), from this file's own toolkit.
export const updateDeps = () => ({ el, api, toast, announce, relTime, copy: copyButton });
// Owners and admins (fleet.view) only: the server refuses anyone else, and the
// console does not ask on their behalf. Reads memory on the server, never the network.
export const releaseUpdates = () => (canAction('fleet.view') ? api('/api/v1/admin/updates').catch(() => null) : Promise.resolve(null));

export async function viewOverview(main) {
  const [summary, fleet, stats, appr, auditHead, asks, agentUse, updates] = await Promise.all([
    api('/api/v1/telemetry/summary'),
    canView('fleet') ? api('/api/v1/fleet').catch(() => null) : null,
    api('/api/v1/stats/overview').catch(() => null),
    api('/api/v1/approvals').catch(() => null),
    canView('audit') ? api('/api/v1/audit?limit=1').catch(() => null) : null,
    canView('users') ? api('/api/v1/access-requests?status=open').catch(() => null) : null,
    canView('agents') ? api('/api/v1/agents/activity?days=14').catch(() => null) : null,
    releaseUpdates(),
  ]);
  const d14 = summary.days;
  const events14 = d14.reduce((a, d) => a + d.events, 0);
  const exports14 = d14.reduce((a, d) => a + d.exports, 0);
  const linkSummary = canView('links') ? (stats?.links ?? null) : null;
  const liveLinks = linkSummary?.live ?? 0;
  const clients = (fleet?.clients ?? []).reduce((a, c) => a + c.count, 0);

  main.append(
    el('h1', {}, 'Overview'),
  );
  // A newer Lolly Work release, until dismissed for that version (update-notice.js).
  if (updates && shouldShowBanner(updates)) main.append(updateNotice(updates, updateDeps(), { banner: true }));

  // ── what needs me — the role-aware lead. Charts describe the instance; this
  // strip is the task list, so it renders FIRST and only when something is
  // genuinely waiting (a quiet instance stays quiet). Every source above is
  // fetch-tolerant: a viewer without approvals/audit permission just sees fewer
  // rows, never a broken overview.
  // Each row: the destination view's own nav icon + a pill link tinted by
  // severity (critical / review / warning — the validated status palette, so
  // urgency is never brand-themed). Icon and tint travel together on the pill.
  const needs = [];
  if (auditHead?.chain && auditHead.chain.ok === false) {
    needs.push({ level: 'critical', icon: 'audit', href: '#/audit', text: `Audit chain broken at #${auditHead.chain.badSeq}` });
  }
  const inboxCount = appr?.approvals ? appr.approvals.filter((a) => a.relation === 'inbox').length : 0;
  noteWaitingCount(appr?.approvals);
  if (inboxCount) {
    needs.push({ level: 'review', icon: 'approvals', href: '#/approvals', text: `${fmt(inboxCount)} approval${inboxCount === 1 ? '' : 's'} waiting on you` });
  }
  // Access requests the viewer may answer (plans/74 invite spec 4.4).
  const asking = asks?.requests?.length ?? 0;
  if (asking) {
    needs.push({ level: 'review', icon: 'users', href: '#/users?tab=requests', text: `${fmt(asking)} access request${asking === 1 ? '' : 's'} waiting` });
  }
  const expiring = linkSummary?.expiring7d ?? 0;
  if (expiring) {
    needs.push({ level: 'warning', icon: 'links', href: '#/links', text: `${fmt(expiring)} live link${expiring === 1 ? '' : 's'} expire${expiring === 1 ? 's' : ''} within 7 days` });
  }
  if (needs.length) {
    main.append(el('div', { class: 'card needs-card' },
      el('h2', {}, 'Needs attention'),
      el('ul', { class: 'needs-list' }, ...needs.map((n) =>
        el('li', {},
          el('a', { class: `needs-link needs-${n.level}`, href: n.href },
            navIcon(n.icon), n.text))))));
  }
  const actions = [
    ...(canView('users') && canAction('user.invite') ? [['users?tab=invitations', 'Invite people', 'users']] : []),
    ...(canView('approvals') ? [['approvals', 'Review approvals', 'approvals']] : []),
    ...(canView('catalog') ? [['catalog', 'Manage assets', 'catalog']] : []),
    ...(canView('design') ? [['design', 'Review design system', 'design']] : []),
  ];
  if (actions.length) main.append(el('section', { class: 'overview-actions', 'aria-label': 'Quick actions' },
    el('h2', {}, 'Quick actions'), el('div', { class: 'quick-actions' }, ...actions.map(([path, label, icon]) =>
      el('a', { class: 'btn', href: `#/${path}` }, navIcon(icon), label)))));
  if (events14 === 0 && clients === 0 && liveLinks === 0 && fleet && linkSummary) {
    main.append(el('p', { class: 'card zero-banner' }, 'Activity appears here as people use Lolly. Start by reviewing the design system and inviting your team.'));
  }
  if ((canView('fleet') && !fleet) || (canView('links') && !linkSummary)) {
    main.append(el('p', { class: 'sub', role: 'status' }, 'Some connection or share-link data is unavailable. Refresh the page to try again.'));
  }
  main.append(
    el('div', { class: 'grid tiles overview-figures' },
      tile('Exports (14 days)', fmt(exports14)),
      tile('Active people (14 days)', fmt(summary.totals.activeUsers)),
      ...(canView('links') ? [tile('Live share links now', linkSummary ? fmt(liveLinks) : 'Unavailable')] : []),
    ),
    el('details', { class: 'ov-section overview-detail', open: '' },
      el('summary', {}, el('h2', { class: 'section-h' }, 'Usage and exports'), el('span', { class: 'muted' }, 'Last 14 days')),
      el('div', { class: 'grid two' },
      el('div', { class: 'card' }, el('h3', {}, 'Activity per day'),
        lineChart(d14, [{ key: 'events', label: 'Events' }, { key: 'exports', label: 'Exports' }, { key: 'users', label: 'Users' }])),
      el('div', { class: 'card' }, el('h3', {}, 'Top tools'),
        hbarChart(summary.topTools.map((t) => ({ label: t.toolId, value: t.count })), { empty: 'No tool usage in the last 14 days.' })),
      el('div', { class: 'card' }, el('h3', {}, 'Exports by format'),
        hbarChart(summary.formats.map((f) => ({ label: f.format, value: f.count })), { color: SERIES[1], empty: 'No exports yet. They appear once an app renders one.' })),
      ...(fleet ? [el('div', { class: 'card' }, el('h3', {}, 'Requests by app'),
        hbarChart(fleetChartRows(fleet.clients), { colorOf: shellColorOf, empty: 'No apps have connected yet.' }))] : []),
    )),
  );

  if (agentUse) main.append(el('details', { class: 'ov-section overview-detail agent-overview' },
    el('summary', {}, el('h2', { class: 'section-h' }, 'Agent activity'), el('span', { class: 'muted' }, 'Last 14 days')),
    el('div', { class: 'agent-heading' },
      headingWithTip('h3', [navIcon('agents'), 'Agents'], 'Delegated work across the last 14 days. Each agent acts under the access of the person who invited it.'),
      el('a', { class: 'btn', href: '#/agents' }, 'View agent activity')),
    el('div', { class: 'grid tiles' }, tile('Agents used', fmt(agentUse.summary.agentsUsed)), tile('Tool calls', fmt(agentUse.summary.toolCalls)),
      tile('Rejected calls', fmt(agentUse.summary.rejected)), tile('In document rooms now', agentUse.summary.connected === null ? 'Unavailable' : fmt(agentUse.summary.connected))),
    ...(agentUse.truncated || agentUse.inventoryTruncated ? [el('p', { class: 'sub' }, 'This summary is limited to the most recent recorded activity. Open Agents for coverage details.')] : [])));

  // ── seat / session utility (internal instance — utilisation shown in full) ──
  // Extended telemetry summary carries per-kind session durations; tolerate an
  // older server that predates it so the whole overview never breaks.
  const emptyUtil = { count: 0, totalSeconds: 0, avgSeconds: 0, perDay: [] };
  const sess = summary.sessions ?? { tool: emptyUtil, shell: emptyUtil };
  const totalSecs = sess.tool.totalSeconds + sess.shell.totalSeconds;
  const totalCount = sess.tool.count + sess.shell.count;
  const activeUsers = summary.totals.activeUsers;
  const avgSecs = totalCount ? totalSecs / totalCount : 0;
  const perUser = activeUsers ? totalCount / activeUsers : 0;

  // Secondary analytics live behind a disclosure so the landing view leads with
  // the headline activity numbers instead of an undifferentiated wall of charts.
  main.append(
    el('details', { class: 'ov-section overview-detail' },
      el('summary', {}, el('h2', { class: 'section-h' }, 'Session time'),
        helpTip('Time spent in tools and the app over the last 14 days. These figures cover the tool editor and the web app. CLI sessions are not counted.', 'Session time')),
      el('div', { class: 'grid tiles' },
        tile('Total session time', fmtDuration(totalSecs)),
        tile('Avg session length', fmtDuration(avgSecs)),
        tile('Sessions per person', perUser ? perUser.toFixed(1) : '—'),
        tile('Tool sessions', fmt(sess.tool.count)),
        tile('Shell sessions', fmt(sess.shell.count)),
      ),
      el('div', { class: 'grid two' },
        el('div', { class: 'card' }, el('h2', {}, 'Tool session time'),
          sess.tool.perDay.length
            ? lineChart(sess.tool.perDay, [{ key: 'seconds', label: 'Seconds' }])
            : el('p', { class: 'empty' }, 'No tool sessions recorded yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Web shell session time'),
          sess.shell.perDay.length
            ? lineChart(sess.shell.perDay, [{ key: 'seconds', label: 'Seconds' }])
            : el('p', { class: 'empty' }, 'No web shell sessions recorded yet.')),
      ),
    ),
  );

  // ── catalog & content (inventory from the store, popularity from telemetry) ─
  const topAssets = summary.topAssets ?? [];
  const topDownloads = summary.topDownloads ?? [];
  const destinations = summary.destinations ?? [];
  const cat = stats?.catalog ?? { total: 0, byState: { live: 0, scheduled: 0, expired: 0, revoked: 0 } };
  const proj = stats?.projects ?? { total: 0, active: 0, top: [] };
  const byState = cat.byState ?? { live: 0, scheduled: 0, expired: 0, revoked: 0 };

  main.append(
    el('details', { class: 'ov-section overview-detail' },
      el('summary', {}, el('h2', { class: 'section-h' }, 'Assets and projects'),
        helpTip('Popularity and exports cover the last 14 days. Inventory is current. Crops and other edits count as tool activity above. Per-item download figures need the apps to report those events.', 'Assets and projects')),
      el('div', { class: 'grid tiles' },
        tile('Catalog items', fmt(cat.total)),
        tile('Live', fmt(byState.live)),
        tile('Scheduled', fmt(byState.scheduled)),
        tile('Expired', fmt(byState.expired)),
        tile('Revoked', fmt(byState.revoked)),
        tile('Projects', fmt(proj.total)),
        tile('Sessions', fmt(stats?.sessions?.total ?? 0)),
        // Refused CAS writes + bulk skips (plans/23 §3.D) — sustained volume here
        // is the measured demand signal for live co-editing (plans/14 §9).
        tile('Sync conflicts (30 days)', fmt(stats?.sessions?.conflicts30d ?? 0)),
      ),
      el('div', { class: 'grid two' },
        el('div', { class: 'card' }, el('h2', {}, 'Most-used catalog items'),
          topAssets.length
            ? hbarChart(topAssets.map((a) => ({ label: a.assetId, value: a.count })))
            : el('p', { class: 'empty' }, 'No catalog-asset use recorded yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Most-downloaded catalog items'),
          topDownloads.length
            ? hbarChart(topDownloads.map((a) => ({ label: a.assetId, value: a.count })), { color: SERIES[2] })
            : el('p', { class: 'empty' }, 'No catalog downloads recorded yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Projects by item count'),
          (proj.top ?? []).length
            ? hbarChart(proj.top.map((p) => ({ label: p.archived ? `${p.name} (archived)` : p.name, value: p.items })), { color: SERIES[2] })
            : el('p', { class: 'empty' }, 'No projects yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Exports by destination'),
          destinations.length
            ? hbarChart(destinations.map((d) => ({ label: d.destination, value: d.count })), { color: SERIES[1] })
            : el('p', { class: 'empty' }, 'No exports recorded yet.')),
        el('div', { class: 'card' }, el('h2', {}, 'Assets by state'),
          cat.total
            ? hbarChart([
                { label: 'live', value: byState.live },
                { label: 'scheduled', value: byState.scheduled },
                { label: 'expired', value: byState.expired },
                { label: 'revoked', value: byState.revoked },
              ], { color: SERIES[2] })
            : el('p', { class: 'empty' }, 'No catalog items in this deployment.')),
      ),
    ),
  );
}

// ── activity view (its own section, listed under Overview) ──────────────────
export async function viewActivity(main, params) {
  const actHost = el('div', { class: 'act-host' });
  const hdr = await activityHeader('All audited events per day.', [
    { key: 'a', label: 'Events', match: ['*'] },
  ]);
  main.replaceChildren(
    headingWithTip('h1', 'Activity', 'What people are doing, newest first. Names, tools, sessions and dates are links.'),
    ...(hdr ? [hdr] : []),
    actHost,
  );
  await renderActivityFeed(actHost, params).catch(() => { actHost.replaceChildren(el('p', { class: 'sub' }, 'Activity is unavailable right now.')); });
}
